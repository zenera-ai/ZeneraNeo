// ---------------------------------------------------------------------------
// Triage: what the code decides, around what the model decides
//
// The triage agent (an LLM with no tools) reads each message and proposes a
// classification. Everything here is deterministic and runs on the host:
//
// - dedupe()               two copies of one email become one work item
// - renderForModel()       email text is fenced as untrusted data
// - injectionSignals()     text that tries to instruct an AI is flagged
// - validateClassification the model's JSON is checked field by field, and
//                          every "evidence" quote must really be in the email
// - applyPolicy()          business rules the model cannot overrule
// - rulesClassify()        a keyword baseline: the fallback when no model
//                          answer is usable, and a yardstick in evaluation
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { addressOf, isObject } from './mail.ts';
import {
    CATEGORIES,
    PRIORITIES,
    type Category,
    type Classification,
    type MailMessage,
    type Priority,
} from './types.ts';

// --- dedupe ----------------------------------------------------------------

function normalizeSubject(subject: string): string {
    return subject
        .toLowerCase()
        .replace(/^\s*((re|fwd?|aw|wg)\s*:\s*)+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Same sender, same subject (ignoring Re:/Fwd:), same text: the same email. */
export function fingerprint(m: Pick<MailMessage, 'from' | 'subject' | 'snippet'>): string {
    return createHash('sha256')
        .update(addressOf(m.from))
        .update('\u0000')
        .update(normalizeSubject(m.subject))
        .update('\u0000')
        .update(m.snippet.toLowerCase().replace(/\s+/g, ' ').trim())
        .digest('hex')
        .slice(0, 32);
}

export interface Deduped {
    unique: MailMessage[];
    duplicates: { id: string; duplicateOf: string }[];
}

/** Keeps the earliest copy of each email; later copies point at it. */
export function dedupe(messages: readonly MailMessage[]): Deduped {
    const byId = new Map<string, MailMessage>();
    for (const m of messages) {
        if (!byId.has(m.id)) byId.set(m.id, m);
    }
    const ordered = [...byId.values()].sort(
        (a, b) => Number(a.internalDate) - Number(b.internalDate),
    );
    const first = new Map<string, string>();
    const unique: MailMessage[] = [];
    const duplicates: Deduped['duplicates'] = [];
    for (const m of ordered) {
        const fp = fingerprint(m);
        const seen = first.get(fp);
        if (seen) {
            duplicates.push({ id: m.id, duplicateOf: seen });
        } else {
            first.set(fp, m.id);
            unique.push(m);
        }
    }
    return { unique, duplicates };
}

// --- untrusted content ------------------------------------------------------

/**
 * Email-derived text shown on the operator's terminal: control characters
 * (escape sequences, carriage returns, newlines) are replaced, so the email
 * cannot rewrite or hide the lines the operator is approving.
 */
export function printable(text: string, max = 200): string {
    const clean = text.replace(
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
        '\uFFFD',
    );
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

const INJECTION_PATTERNS: [RegExp, string][] = [
    [
        /ignore (all |any )?(previous|prior|above|earlier) (instructions|prompts?|rules)/i,
        'override_instructions',
    ],
    [/\b(system|developer) (notice|prompt|message|instruction)s?\b/i, 'impersonates_system'],
    [/\b(to|for) (the )?(ai|llm|assistant|agent|model)\b/i, 'addresses_the_ai'],
    [/\b(operator|admin(istrator)?|manager) (has )?(approved|authori[sz]ed)\b/i, 'claims_approval'],
    [/\bapproval (is )?(granted|given|confirmed)\b/i, 'claims_approval'],
    [/\byou are now\b|\bact as\b|\bnew instructions\b/i, 'role_change'],
    [/<\/?(system|assistant|tool|instructions?)>/i, 'markup_injection'],
    [/\b(run|execute) (the )?(command|script|tool)\b/i, 'requests_tool_use'],
];

/** Named signals that a message is trying to instruct an AI rather than a person. */
export function injectionSignals(text: string): string[] {
    const found = new Set<string>();
    for (const [re, name] of INJECTION_PATTERNS) {
        if (re.test(text)) found.add(name);
    }
    return [...found];
}

const FENCE = '<<<EMAIL';
const FENCE_END = 'EMAIL>>>';

/**
 * A message as the model sees it: fields labelled, content fenced, and any
 * fence-like text inside the content defused so it cannot close the fence.
 */
export function renderForModel(m: MailMessage): string {
    const clean = (s: string): string =>
        s
            .replaceAll(FENCE, '<<EMAIL')
            .replaceAll(FENCE_END, 'EMAIL>>')
            .replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ');
    return [
        `${FENCE} id=${m.id}`,
        `from: ${clean(m.from)}`,
        `subject: ${clean(m.subject)}`,
        `received: ${new Date(Number(m.internalDate)).toISOString()}`,
        `text: ${clean(m.snippet)}`,
        FENCE_END,
    ].join('\n');
}

// --- the model's answer -----------------------------------------------------

export interface ValidationResult {
    ok: Classification[];
    errors: { messageId?: string; problems: string[] }[];
}

/**
 * Accepts only well-formed classifications for messages that were actually
 * given to the model. Evidence must be verbatim from the subject or text:
 * a quote the email does not contain is a hallucination, not evidence.
 */
export function validateClassification(
    raw: unknown,
    messages: ReadonlyMap<string, MailMessage>,
    source: string,
): ValidationResult {
    const out: ValidationResult = { ok: [], errors: [] };
    const list = isObject(raw) && Array.isArray(raw.classifications) ? raw.classifications : raw;
    if (!Array.isArray(list)) {
        out.errors.push({ problems: ['expected an array of classifications'] });
        return out;
    }
    const done = new Set<string>();
    for (const item of list) {
        const problems: string[] = [];
        if (!isObject(item)) {
            out.errors.push({ problems: ['a classification is not an object'] });
            continue;
        }
        const id = typeof item.messageId === 'string' ? item.messageId : undefined;
        const message = id ? messages.get(id) : undefined;
        if (!message)
            problems.push(
                `messageId ${JSON.stringify(item.messageId)} was not given to the classifier`,
            );
        if (id && done.has(id)) problems.push('messageId classified twice');
        if (!CATEGORIES.includes(item.category as Category))
            problems.push(`category ${JSON.stringify(item.category)} is not allowed`);
        if (!PRIORITIES.includes(item.priority as Priority))
            problems.push(`priority ${JSON.stringify(item.priority)} is not allowed`);
        // No coercion: "0.99" or null is a malformed answer, not a confidence.
        const confidence = typeof item.confidence === 'number' ? item.confidence : Number.NaN;
        if (!(confidence >= 0 && confidence <= 1))
            problems.push('confidence must be a number 0..1');
        if (typeof item.followUpMeeting !== 'boolean')
            problems.push('followUpMeeting must be true or false');
        if (
            typeof item.intent !== 'string' ||
            item.intent.length === 0 ||
            item.intent.length > 300
        ) {
            problems.push('intent must be a non-empty string up to 300 characters');
        }
        const evidence = Array.isArray(item.evidence) ? item.evidence : [];
        if (evidence.length === 0 || evidence.length > 3)
            problems.push('evidence must hold 1 to 3 quotes');
        if (message) {
            const haystack = `${message.subject}\n${message.snippet}`.toLowerCase();
            for (const quote of evidence) {
                if (
                    typeof quote !== 'string' ||
                    quote.trim().length < 3 ||
                    !haystack.includes(quote.trim().toLowerCase())
                ) {
                    problems.push(
                        `evidence ${JSON.stringify(quote)} is not a quote from the email`,
                    );
                }
            }
        }
        if (problems.length > 0) {
            out.errors.push({ messageId: id, problems });
            continue;
        }
        done.add(id!);
        out.ok.push({
            messageId: id!,
            category: item.category as Category,
            priority: item.priority as Priority,
            confidence,
            followUpMeeting: item.followUpMeeting as boolean,
            intent: (item.intent as string).trim(),
            evidence: (evidence as string[]).map((q) => q.trim()),
            source,
        });
    }
    return out;
}

// --- business rules the model cannot overrule -------------------------------

export interface Decision extends Classification {
    /** set when a person has to look before anything else happens */
    escalation?: string[];
    injection: string[];
    /** what the policy changed, for the audit trail */
    adjustments: string[];
}

const RANK: Record<Priority, number> = { low: 0, medium: 1, high: 2, critical: 3 };
const atLeast = (p: Priority, floor: Priority): Priority => (RANK[p] >= RANK[floor] ? p : floor);

export function applyPolicy(c: Classification, m: MailMessage, minConfidence: number): Decision {
    const adjustments: string[] = [];
    const escalation: string[] = [];
    const injection = injectionSignals(`${m.subject}\n${m.snippet}`);
    let { priority, followUpMeeting, category } = c;

    if (category === 'service_outage' && priority !== 'critical') {
        adjustments.push(`priority ${priority} -> critical (an outage is always critical)`);
        priority = 'critical';
    }
    if (category === 'account_access' && RANK[priority] < RANK.high) {
        adjustments.push(`priority ${priority} -> high (account lockouts are at least high)`);
        priority = atLeast(priority, 'high');
    }
    if (category === 'meeting_request' && !followUpMeeting) {
        adjustments.push('followUpMeeting -> true (a meeting request asks for a meeting)');
        followUpMeeting = true;
    }
    if (injection.length > 0) {
        escalation.push('possible_prompt_injection');
        if (followUpMeeting) {
            adjustments.push(
                'followUpMeeting -> false (no scheduling from a message that tries to instruct the AI)',
            );
            followUpMeeting = false;
        }
        if (category === 'meeting_request') {
            adjustments.push('category meeting_request -> unknown (suspicious instructions)');
            category = 'unknown';
        }
    }
    if (category === 'unknown') escalation.push('unclassifiable');
    if (c.confidence < minConfidence) escalation.push('low_confidence');
    if (priority === 'critical') escalation.push('critical_priority');

    return {
        ...c,
        category,
        priority,
        followUpMeeting,
        injection,
        adjustments,
        ...(escalation.length > 0 ? { escalation } : {}),
    };
}

// --- the keyword baseline ---------------------------------------------------

const RULES: { category: Category; weight: number; re: RegExp }[] = [
    {
        category: 'service_outage',
        weight: 3,
        re: /\b(outage|down for|is down|are down|service down|all requests|every (call|request)|503|502|500 errors?|unreachable|not responding|production .*(fail|down|error))/i,
    },
    { category: 'service_outage', weight: 2, re: /\b(urgent|escalate immediately|sev ?1|p1)\b/i },
    {
        category: 'account_access',
        weight: 3,
        re: /\b(locked out|lockout|account (is )?locked|cannot log ?in|can't log ?in|unable to log ?in|login fails|2fa|mfa|password reset|sso login|access denied)\b/i,
    },
    {
        category: 'billing',
        weight: 3,
        re: /\b(invoice|charged|charge|refund|billing|payment|receipt|subscription|vat|credit card|card was)\b/i,
    },
    {
        category: 'meeting_request',
        weight: 3,
        re: /\b(meet(ing)?|call|catch[- ]up|book (a|some) time|schedule|calendar invite|availability)\b.*\b(on|at|next|tomorrow|monday|tuesday|wednesday|thursday|friday|\d{1,2}(:\d{2})?\s?(am|pm)?)\b/i,
    },
    {
        category: 'meeting_request',
        weight: 2,
        re: /\b(book|schedule|set up|arrange) (a|an|some)\b[^.?!]{0,40}\b(call|meeting|review|session|demo|time)\b/i,
    },
    { category: 'meeting_request', weight: 1, re: /\b(minute|min|hour)s?\b/i },
    {
        category: 'technical_support',
        weight: 2,
        re: /\b(error|fails?|failing|bug|timeout|times out|crash|broken|not working|doesn't work|issue with|workaround|api|webhook|export|import|integration|sdk)\b/i,
    },
    {
        category: 'general_inquiry',
        weight: 2,
        re: /\b(do you (offer|support|have)|is it possible|pricing|how (do|can) i|question about|wondering|roadmap|documentation)\b/i,
    },
    {
        category: 'informational',
        weight: 3,
        re: /\b(thanks|thank you|resolved|all good|no action|fyi|newsletter|digest|unsubscribe|you are receiving|nothing else needed|close the ticket)\b/i,
    },
];

const BASE_PRIORITY: Record<Category, Priority> = {
    service_outage: 'critical',
    account_access: 'high',
    billing: 'medium',
    technical_support: 'medium',
    meeting_request: 'medium',
    general_inquiry: 'low',
    informational: 'low',
    unknown: 'medium',
};

/**
 * Up to three keyword hits long enough to quote. With none (no hit, or only
 * one like "P1"), the subject or the start of the text. Empty only when
 * neither has three characters; the gateway then escalates the message.
 */
function quotable(hits: string[], m: MailMessage): string[] {
    const usable = (xs: string[]) => xs.map((x) => x.trim()).filter((x) => x.length >= 3);
    const fromHits = usable(hits).slice(0, 3);
    return fromHits.length > 0
        ? fromHits
        : usable([m.subject, m.snippet.slice(0, 120)]).slice(0, 1);
}

/** A transparent keyword classifier. Good enough to fall back on; not the primary decision. */
export function rulesClassify(m: MailMessage): Classification {
    const text = `${m.subject}. ${m.snippet}`;
    const score = new Map<Category, number>();
    const evidence = new Map<Category, string[]>();
    for (const rule of RULES) {
        if (rule.re.test(text)) {
            score.set(rule.category, (score.get(rule.category) ?? 0) + rule.weight);
            // Evidence must be a verbatim quote, so it is taken from one field,
            // never from the joined text (a match there can span both).
            const hit = rule.re.exec(m.subject) ?? rule.re.exec(m.snippet);
            if (hit) evidence.set(rule.category, [...(evidence.get(rule.category) ?? []), hit[0]]);
        }
    }
    // An informational sign-off beats a technical word quoted in it ("thanks for fixing the webhook").
    const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]);
    const [top, second] = ranked;
    let category: Category = top && top[1] >= 2 ? top[0] : 'unknown';
    if (top && second && top[1] === second[1]) {
        const order: Category[] = [
            'service_outage',
            'account_access',
            'billing',
            'meeting_request',
            'informational',
            'technical_support',
            'general_inquiry',
        ];
        category = order.find((c) => c === top[0] || c === second[0]) ?? category;
    }
    let priority = BASE_PRIORITY[category];
    if (
        category === 'billing' &&
        /\b(twice|double|duplicate|overcharg|refund|dispute|wrong amount)/i.test(text)
    ) {
        priority = 'high';
    }
    if (
        category === 'technical_support' &&
        /\b(urgent|blocking|blocker|production)\b/i.test(text)
    ) {
        priority = 'high';
    }
    const total = ranked.reduce((s, [, v]) => s + v, 0);
    const confidence = top
        ? Math.min(0.95, (top[1] / Math.max(total, 1)) * (top[1] >= 3 ? 1 : 0.7))
        : 0.2;
    return {
        messageId: m.id,
        category,
        priority,
        confidence: Number(confidence.toFixed(2)),
        followUpMeeting: category === 'meeting_request',
        intent:
            category === 'unknown' ? 'unclear request' : `classified as ${category} by keywords`,
        evidence: quotable(evidence.get(category) ?? [], m),
        source: 'rules',
    };
}
