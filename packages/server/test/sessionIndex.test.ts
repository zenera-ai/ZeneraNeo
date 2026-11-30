import type { AgentEvent, Payload } from '@zenera/neo';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';
import { AguiTranslator } from '../src/agui.ts';
import { RUN_LOG_DIR, RunLog } from '../src/runLog.ts';
import { pageText, readSessionForIndex, sessionFilesAt } from '../src/sessionIndex.ts';
import { contentOf } from '../src/uploads.ts';

const usage = { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reasoningTokens: 0 };
const ev = (e: Record<string, unknown>) =>
    ({ runId: 'r', agent: 'intake', ...e }) as unknown as AgentEvent;

function put(dir: string, path: string, content: string): void {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
}

/** A run written the way runs.ts writes one: its input, then the translated engine events. */
async function writeRun(
    dir: string,
    runId: string,
    message: { id: string; text: string; files?: { name: string; path: string }[] } | null,
    events: AgentEvent[],
): Promise<void> {
    let n = 0;
    const t = new AguiTranslator({
        threadId: 't1',
        runId,
        resolve: async () => '',
        newId: () => `${runId}-m${++n}`,
    });
    const log = RunLog.open(join(dir, RUN_LOG_DIR), runId, 1 << 20);
    const files = (message?.files ?? []).map((f, i) => ({
        ...f,
        id: `f${i}`,
        sha256: '0'.repeat(64),
        file: f.path,
        mimeType: 'application/pdf',
        size: 3,
    }));
    log.append(
        t.started({
            threadId: 't1',
            runId,
            messages: message
                ? [{ id: message.id, role: 'user', content: contentOf(message.text, files) }]
                : [],
            tools: [],
            context: [],
            state: {},
            forwardedProps: {},
        } as never),
    );
    for (const e of events) log.append(await t.translate(e));
    await log.end();
    // RunLog names files by the time it opened them: keep the runs apart.
    await new Promise((r) => setTimeout(r, 5));
}

const finished = (stopReason: string, state: Record<string, unknown> = {}) =>
    ev({ type: 'run_finished', state, result: { stopReason, agent: 'intake', usage, state } });

test('reads a session: metadata, each run with its status and messages, pages and files', async () => {
    const before = Date.now();
    const dir = mkdtempSync(join(tmpdir(), 'session-index-'));
    put(
        dir,
        '.data/session.json',
        JSON.stringify({
            version: 1,
            id: 't1',
            title: 'Q3 invoices',
            createdAt: '2026-11-01T00:00:00.000Z',
        }),
    );
    const branch = { forkId: 'f1', name: 'research', runId: 'child1', depth: 1 };
    await writeRun(
        dir,
        'r1',
        {
            id: 'u1',
            text: 'Summarize the invoices',
            files: [{ name: 'inv.pdf', path: '/workspace/uploads/b1/inv.pdf' }],
        },
        [
            ev({ type: 'text_delta', delta: 'Working on ' }),
            ev({ type: 'text_delta', delta: 'it.' }),
            ev({ type: 'branch_started', state: {}, child: branch, childState: {} }),
            ev({ type: 'text_delta', delta: 'subagent notes', branch }),
            finished('suspended', {
                suspended: [
                    { callId: 'c1', name: 'ask', at: '2026-11-01T00:00:00Z', reason: 'input' },
                ],
            }),
        ],
    );
    await writeRun(dir, 'r2', { id: 'u2', text: 'Retry please' }, [
        finished('failed', { error: 'model refused' }),
    ]);
    await writeRun(dir, 'r3', null, [
        ev({ type: 'text_delta', delta: 'Total is 42.' }),
        finished('final'),
    ]);
    put(
        dir,
        'workspace/report/index.html',
        `<!doctype html><html><head><title>Invoice &amp; spend</title>
         <meta property="og:image" content="preview.png"><meta name="description" content="Q3 view">
         <style>.x{color:red}</style><script>const secret = 1;</script></head>
         <body><h1>Spend</h1><p>Total&nbsp;is <b>42</b> &#8364;</p><img src="a.png" alt="Chart of spend"></body></html>`,
    );
    put(dir, 'workspace/uploads/b1/inv.pdf', '%PDF');
    put(dir, 'workspace/node_modules/x/index.js', '');
    put(dir, 'workspace/.cache/tmp', '');

    const index = await readSessionForIndex(sessionFilesAt(dir), {
        want: (p) => !p.includes('-r2.ndjson'),
    });

    assert.equal(index.version, 1);
    assert.deepEqual(index.problems, []);
    assert.equal(index.meta?.title, 'Q3 invoices');
    assert.deepEqual(
        index.runs.map((r) => [r.runId, r.status]),
        [
            ['r1', 'waiting'],
            ['r3', 'finished'],
        ],
    );
    const stamped = index.runs[0].messages.map(({ at, ...m }) => {
        assert.ok(at && Date.parse(at) >= before && Date.parse(at) <= Date.now(), `at ${at}`);
        return m;
    });
    assert.deepEqual(stamped, [
        {
            id: 'u1',
            role: 'user',
            text: 'Summarize the invoices',
            files: [{ name: 'inv.pdf', path: '/workspace/uploads/b1/inv.pdf' }],
        },
        { id: 'r1-m1', role: 'assistant', agent: 'intake', text: 'Working on it.' },
    ]);
    assert.deepEqual(
        index.runs[1].messages.map((m) => [m.role, m.text]),
        [['assistant', 'Total is 42.']],
    );
    assert.deepEqual(index.pages, [
        {
            source: 'workspace/report/index.html',
            path: '/workspace/report/index.html',
            title: 'Invoice & spend',
            description: 'Q3 view',
            image: 'preview.png',
            text: 'Spend\nTotal is 42 €\nChart of spend',
        },
    ]);
    assert.deepEqual(index.files.map((f) => f.path).sort(), [
        '/workspace/report/index.html',
        '/workspace/uploads/b1/inv.pdf',
    ]);

    const all = await readSessionForIndex(sessionFilesAt(dir), { want: (p) => p.includes('-r2.') });
    assert.deepEqual(
        all.runs.map((r) => [r.runId, r.status, r.error?.code]),
        [['r2', 'failed', 'failed']],
    );
    assert.equal(all.pages.length, 0);
});

test('a run without an end is open; a broken file is a problem, not a failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-index-'));
    // Written before events had times: the message has none either.
    put(
        dir,
        `${RUN_LOG_DIR}/1000-r1.ndjson`,
        [
            '{"type":"RUN_STARTED","threadId":"t","runId":"r1"}',
            '{"type":"TEXT_MESSAGE_START","messageId":"m1","role":"assistant"}',
            '{"type":"TEXT_MESSAGE_CONTENT","messageId":"m1","delta":"partial"}',
            '{"type":"TEXT_',
        ].join('\n'),
    );
    put(dir, '.data/session.json', '{ not json');
    const index = await readSessionForIndex(sessionFilesAt(dir));
    assert.deepEqual(
        index.runs.map((r) => r.status),
        ['open'],
    );
    assert.deepEqual(index.runs[0].messages, [{ id: 'm1', role: 'assistant', text: 'partial' }]);
    assert.equal(index.meta, null);
    assert.deepEqual(
        index.problems.map((p) => p.source),
        ['.data/session.json'],
    );
});

test('a chat from before run logs is read from its saved trajectory and payload blobs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-index-'));
    const blob = (value: string): Payload => {
        const sha256 = createHash('sha256').update(value).digest('hex');
        put(dir, `.data/blobs/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`, value);
        return { store: 'file', sha256, size: value.length };
    };
    const trajectory = [
        {
            id: 'n1',
            ts: '2026-01-01T00:00:00Z',
            agent: 'a',
            type: 'user_input',
            content: [{ type: 'text', text: blob('hello') }],
        },
        {
            id: 'n2',
            ts: '2026-01-01T00:00:01Z',
            agent: 'a',
            type: 'user_input',
            synthetic: true,
            content: [{ type: 'text', text: blob('nudge') }],
        },
        {
            id: 'n3',
            ts: '2026-01-01T00:00:02Z',
            agent: 'a',
            type: 'llm_call',
            text: blob('hi there'),
            toolCalls: [],
        },
    ];
    put(dir, '.data/state.json', JSON.stringify({ trajectory }));
    const index = await readSessionForIndex(sessionFilesAt(dir));
    assert.deepEqual(index.runs[0].messages, [
        { id: 'n1', role: 'user', text: 'hello', at: '2026-01-01T00:00:00Z' },
        { id: 'n3', role: 'assistant', agent: 'a', text: 'hi there', at: '2026-01-01T00:00:02Z' },
    ]);
});

test('pageText takes og:title without a <title>, and ignores an unclosed script', () => {
    assert.deepEqual(
        pageText('<meta content="Board" property="og:title"><p>a&lt;b</p><script>x = "<p>no</p>"'),
        { title: 'Board', text: 'a<b' },
    );
});
