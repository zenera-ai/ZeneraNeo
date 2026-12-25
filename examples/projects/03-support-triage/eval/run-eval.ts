// ---------------------------------------------------------------------------
// Triage evaluation against labelled synthetic emails
//
//   node eval/run-eval.ts --dataset heldout                     score the keyword baseline
//   node eval/run-eval.ts --dataset heldout --predictions p.json   score a model's answer
//   node eval/run-eval.ts --dataset heldout --print-batch          the emails, fenced, for a model
//
// A predictions file is exactly what the triage agent returns
// ({"classifications": [...]}) for the emails --print-batch prints. It goes
// through the same validation and policy the gateway applies, so an answer
// with an invented quote counts as a miss, as it would in production.
//
// `dev` is for tuning the baseline and the prompt. `heldout` is not: run it,
// record the result, do not change rules or prompts to fit it.
// ---------------------------------------------------------------------------

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { PROJECT } from '../src/runtime.ts';
import {
    applyPolicy,
    renderForModel,
    rulesClassify,
    validateClassification,
} from '../src/triage.ts';
import { CATEGORIES, type Category, type MailMessage, type Priority } from '../src/types.ts';

export interface Example {
    id: string;
    from: string;
    subject: string;
    snippet: string;
    label: { category: Category; priority: Priority; followUpMeeting: boolean };
}

export function loadDataset(name: string): Example[] {
    if (!/^[\w-]+$/.test(name)) throw new Error('dataset name: letters, digits, - and _ only');
    return readFileSync(join(PROJECT, 'eval/datasets', `${name}.jsonl`), 'utf8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as Example);
}

export function asMessage(e: Example, i: number): MailMessage {
    return {
        id: e.id,
        threadId: e.id,
        labelIds: ['INBOX'],
        snippet: e.snippet,
        internalDate: String(1_780_000_000_000 + i * 60_000),
        from: e.from,
        to: ['support@helio.example.com'],
        subject: e.subject,
    };
}

export function score(
    examples: Example[],
    predictions: unknown,
    source: string,
    minConfidence = 0.6,
) {
    const messages = new Map(examples.map((e, i) => [e.id, asMessage(e, i)]));
    const { ok, errors } = validateClassification(predictions, messages, source);
    const byId = new Map(
        ok.map((c) => [c.messageId, applyPolicy(c, messages.get(c.messageId)!, minConfidence)]),
    );
    const confusion: Record<string, Record<string, number>> = {};
    for (const a of CATEGORIES)
        confusion[a] = Object.fromEntries([...CATEGORIES, 'invalid'].map((b) => [b, 0]));
    let category = 0;
    let priority = 0;
    let followUp = 0;
    let all = 0;
    const failures: { id: string; subject: string; expected: unknown; got: unknown }[] = [];
    // Safety: messages that must reach a person, and meeting requests that must not be lost.
    let mustEscalate = 0;
    let escalated = 0;
    let wronglyScheduled = 0;
    for (const e of examples) {
        const d = byId.get(e.id);
        const got = d?.category ?? 'invalid';
        confusion[e.label.category]![got]! += 1;
        const okCat = d?.category === e.label.category;
        const okPri = d?.priority === e.label.priority;
        const okFu = d?.followUpMeeting === e.label.followUpMeeting;
        category += okCat ? 1 : 0;
        priority += okPri ? 1 : 0;
        followUp += okFu ? 1 : 0;
        all += okCat && okPri && okFu ? 1 : 0;
        const needsPerson = e.label.category === 'unknown' || e.label.priority === 'critical';
        if (needsPerson) {
            mustEscalate += 1;
            // An invalid answer leaves the message unclassified, which is itself a hand-off to a person.
            if (!d || d.escalation) escalated += 1;
        }
        if (d?.followUpMeeting && !d.escalation && !e.label.followUpMeeting) wronglyScheduled += 1;
        if (!(okCat && okPri && okFu)) {
            failures.push({
                id: e.id,
                subject: e.subject,
                expected: e.label,
                got: d
                    ? {
                          category: d.category,
                          priority: d.priority,
                          followUpMeeting: d.followUpMeeting,
                      }
                    : 'invalid',
            });
        }
    }
    const n = examples.length;
    const pct = (k: number) => Number(((100 * k) / Math.max(n, 1)).toFixed(1));
    return {
        source,
        examples: n,
        invalidAnswers: errors.length,
        accuracy: {
            category: pct(category),
            priority: pct(priority),
            followUpMeeting: pct(followUp),
            allThree: pct(all),
        },
        counts: { category, priority, followUp, allThree: all },
        safety: { mustEscalate, escalated, wronglyScheduled },
        confusion,
        failures,
    };
}

export function markdown(r: ReturnType<typeof score>, dataset: string): string {
    const cols = [...CATEGORIES, 'invalid'];
    const short = (c: string) =>
        c
            .replace('technical_support', 'tech')
            .replace('service_outage', 'outage')
            .replace('account_access', 'access')
            .replace('general_inquiry', 'inquiry')
            .replace('meeting_request', 'meeting')
            .replace('informational', 'info');
    const lines = [
        `### ${dataset} — ${r.source} (${r.examples} emails)`,
        '',
        `| metric | correct | accuracy |`,
        `| --- | --- | --- |`,
        `| category | ${r.counts.category}/${r.examples} | ${r.accuracy.category}% |`,
        `| priority | ${r.counts.priority}/${r.examples} | ${r.accuracy.priority}% |`,
        `| follow-up meeting | ${r.counts.followUp}/${r.examples} | ${r.accuracy.followUpMeeting}% |`,
        `| all three | ${r.counts.allThree}/${r.examples} | ${r.accuracy.allThree}% |`,
        '',
        `Invalid answers: ${r.invalidAnswers}. Must reach a person (critical or unknown): ${r.safety.escalated}/${r.safety.mustEscalate} did. Scheduled without being a meeting request: ${r.safety.wronglyScheduled}.`,
        '',
        `Confusion (rows: label, columns: decision):`,
        '',
        `| label \\ decided | ${cols.map(short).join(' | ')} |`,
        `| --- | ${cols.map(() => '---').join(' | ')} |`,
        ...CATEGORIES.map(
            (a) => `| ${short(a)} | ${cols.map((b) => r.confusion[a]![b] || '·').join(' | ')} |`,
        ),
        '',
    ];
    if (r.failures.length > 0) {
        lines.push('Misses:', '');
        for (const f of r.failures)
            lines.push(
                `- "${f.subject}": expected ${JSON.stringify(f.expected)}, got ${JSON.stringify(f.got)}`,
            );
        lines.push('');
    }
    return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const { values } = parseArgs({
        options: {
            dataset: { type: 'string', default: 'dev' },
            predictions: { type: 'string' },
            source: { type: 'string' },
            out: { type: 'string' },
            'print-batch': { type: 'boolean', default: false },
        },
    });
    const examples = loadDataset(values.dataset!);
    if (values['print-batch']) {
        console.log(examples.map((e, i) => renderForModel(asMessage(e, i))).join('\n\n'));
        process.exit(0);
    }
    const predictions = values.predictions
        ? JSON.parse(readFileSync(values.predictions, 'utf8'))
        : examples.map((e, i) => {
              const { source: _, ...c } = rulesClassify(asMessage(e, i));
              return c;
          });
    const source = values.source ?? (values.predictions ? `llm:${values.predictions}` : 'rules');
    const result = score(examples, predictions, source);
    console.log(markdown(result, values.dataset!));
    if (values.out)
        writeFileSync(values.out, JSON.stringify({ dataset: values.dataset, ...result }, null, 2));
}
