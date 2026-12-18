// ---------------------------------------------------------------------------
// A deterministic, OpenAI-compatible stand-in for the model Gym normally uses
//
// `zen gym serve` asks a model for two things: a handler module per operation
// (the "builder" agent) and records for the world (the "world" agent). This
// server answers both from files instead of from an LLM, so the real Gym
// runtime — router, judge, worker sandbox, SQLite world, paging guard — can be
// exercised with no model key and with byte-for-byte repeatable content.
//
// What it is NOT: a test of how well an LLM writes handlers or content. The
// handlers in ./handlers are hand-written and still go through Gym's own judge
// (test_handler); a handler the judge rejects is logged and the build fails,
// exactly as it would with a real model.
//
//   STUB_WORLD=path/to/world.json node gym/scripted-model.ts --port 8799
//
// Every request it receives is appended to $STUB_LOG (JSON lines) as evidence.
// ---------------------------------------------------------------------------

import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { World } from './world.ts';

const here = dirname(fileURLToPath(import.meta.url));
const HANDLERS = join(here, 'handlers');

/** Operation `METHOD path` → handler file, for the operations of mail.yaml and calendar.yaml. */
const OPERATIONS: Record<string, string> = {
    'GET /users/{userId}/messages': 'listMessages',
    'GET /users/{userId}/messages/{id}': 'getMessage',
    'POST /users/{userId}/messages/send': 'sendMessage',
    'GET /users/{userId}/labels': 'listLabels',
    'GET /users/{userId}/threads': 'listThreads',
    'GET /calendars/{calendarId}/events': 'listEvents',
    'POST /calendars/{calendarId}/events': 'insertEvent',
    'GET /calendars/{calendarId}/events/{eventId}': 'getEvent',
    'POST /freeBusy': 'queryFreeBusy',
};

interface ChatMessage {
    role: 'system' | 'user' | 'assistant' | 'tool' | 'developer';
    content?: string | { type: string; text?: string }[] | null;
    tool_calls?: unknown[];
    name?: string;
}

interface Reply {
    text: string;
    call?: { name: string; args: unknown };
}

function text(content: ChatMessage['content']): string {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content.map((p) => p.text ?? '').join('');
    }
    return '';
}

export function loadWorld(path: string): World {
    return JSON.parse(readFileSync(path, 'utf8')) as World;
}

/** Which handler a builder brief is about: Gym's brief names it on an `operationId:` line. */
export function operationOf(brief: string): string | undefined {
    const id = /^operationId: (\w+)$/m.exec(brief)?.[1];
    return id && Object.values(OPERATIONS).includes(id) ? id : undefined;
}

function fabricate(type: string, id: string, world: World): Record<string, unknown> {
    // What a world agent does for an id nobody has seen: it makes a plausible
    // record. Kept deliberately generic so it is recognisably not ours.
    const stamp = new Date().toISOString();
    if (type === 'Event') {
        const start = new Date(Date.now() + 86_400_000);
        start.setUTCMinutes(0, 0, 0);
        return {
            id,
            status: 'confirmed',
            summary: 'Team meeting',
            start: { dateTime: start.toISOString(), timeZone: 'UTC' },
            end: { dateTime: new Date(start.getTime() + 3_600_000).toISOString(), timeZone: 'UTC' },
            organizer: { email: world.owner.email },
            created: stamp,
            updated: stamp,
        };
    }
    if (type === 'Message') {
        return {
            id,
            threadId: id,
            labelIds: ['INBOX'],
            snippet: 'Hello, just checking in.',
            internalDate: String(Date.now() - 3_600_000),
            from: 'someone@example.com',
            to: [world.owner.email],
            subject: 'Hello',
        };
    }
    return { id };
}

/** The world agent: records for the collection the brief asks about. */
export function worldReply(brief: string, world: World, alreadySaved: boolean): Reply {
    if (alreadySaved) {
        return { text: 'done' };
    }
    const collection = /Make records for the collection `([^`]+)`/.exec(brief)?.[1] ?? '';
    const type = /Each record is a `(\w+)`/.exec(brief)?.[1];
    const idsMatch = /must have exactly these \S+ values: (\[[^\n]*\])\./.exec(brief);
    const ids = idsMatch ? (JSON.parse(idsMatch[1]!) as unknown[]).map(String) : undefined;

    if (collection === 'accounts' || (!type && brief.includes('Each record is an account'))) {
        const want = ids ?? ['@me'];
        return {
            text: '',
            call: {
                name: 'save_records',
                args: {
                    records: want.map((id) =>
                        id === '@me'
                            ? world.owner
                            : { id, email: id, displayName: id.split('@')[0] ?? id },
                    ),
                },
            },
        };
    }
    const pool: Record<string, unknown>[] =
        type === 'Message'
            ? (world.messages as unknown as Record<string, unknown>[])
            : type === 'Event'
              ? (world.events as unknown as Record<string, unknown>[])
              : type === 'Label'
                ? (world.labels as unknown as Record<string, unknown>[])
                : [];
    const records = ids
        ? ids.map((id) => pool.find((r) => String(r.id) === id) ?? fabricate(type ?? '', id, world))
        : pool;
    return { text: '', call: { name: 'save_records', args: { records } } };
}

/** The builder: test the hand-written handler, then stop whatever the verdict. */
export function builderReply(brief: string, results: string[]): Reply {
    const op = operationOf(brief);
    if (!op) {
        return { text: 'no scripted handler for this operation' };
    }
    if (results.length > 0) {
        return { text: 'done' };
    }
    const source = readFileSync(join(HANDLERS, `${op}.ts`), 'utf8');
    return { text: '', call: { name: 'test_handler', args: { source } } };
}

function reply(messages: ChatMessage[], world: World): { reply: Reply; agent: string } {
    const system = text(
        messages.find((m) => m.role === 'system' || m.role === 'developer')?.content,
    );
    const brief = text(messages.find((m) => m.role === 'user')?.content);
    const results = messages.filter((m) => m.role === 'tool').map((m) => text(m.content));
    if (system.startsWith('You populate the world')) {
        return { reply: worldReply(brief, world, results.length > 0), agent: 'world' };
    }
    return { reply: builderReply(brief, results), agent: 'builder' };
}

function completion(model: string, r: Reply): unknown {
    const id = `chatcmpl-${Math.random().toString(36).slice(2, 12)}`;
    return {
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
            {
                index: 0,
                message: {
                    role: 'assistant',
                    content: r.call ? null : r.text,
                    ...(r.call
                        ? {
                              tool_calls: [
                                  {
                                      id: `call_${id.slice(-8)}`,
                                      type: 'function',
                                      function: {
                                          name: r.call.name,
                                          arguments: JSON.stringify(r.call.args),
                                      },
                                  },
                              ],
                          }
                        : {}),
                },
                finish_reason: r.call ? 'tool_calls' : 'stop',
            },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
}

function stream(res: ServerResponse, model: string, r: Reply): void {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const id = `chatcmpl-${Math.random().toString(36).slice(2, 12)}`;
    const chunk = (choices: unknown[], extra: Record<string, unknown> = {}): void => {
        res.write(
            `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 0, model, choices, ...extra })}\n\n`,
        );
    };
    const delta = r.call
        ? {
              role: 'assistant',
              tool_calls: [
                  {
                      index: 0,
                      id: `call_${id.slice(-8)}`,
                      type: 'function',
                      function: { name: r.call.name, arguments: JSON.stringify(r.call.args) },
                  },
              ],
          }
        : { role: 'assistant', content: r.text };
    chunk([{ index: 0, delta, finish_reason: null }]);
    chunk([{ index: 0, delta: {}, finish_reason: r.call ? 'tool_calls' : 'stop' }]);
    chunk([], { usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
    res.write('data: [DONE]\n\n');
    res.end();
}

async function body(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) {
        chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
}

export function startScriptedModel(opts: { port: number; worldFile: string; log?: string }) {
    const server = createServer((req, res) => {
        void (async () => {
            if (req.method === 'GET' && req.url?.endsWith('/models')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(
                    JSON.stringify({ object: 'list', data: [{ id: 'scripted', object: 'model' }] }),
                );
                return;
            }
            if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
                res.writeHead(404, { 'content-type': 'application/json' });
                res.end(
                    JSON.stringify({ error: { message: `not served: ${req.method} ${req.url}` } }),
                );
                return;
            }
            const payload = JSON.parse(await body(req)) as {
                model: string;
                stream?: boolean;
                messages: ChatMessage[];
            };
            const world = loadWorld(opts.worldFile);
            const { reply: r, agent } = reply(payload.messages, world);
            if (opts.log) {
                appendFileSync(
                    opts.log,
                    JSON.stringify({
                        at: new Date().toISOString(),
                        agent,
                        tool: r.call?.name ?? null,
                        operation:
                            agent === 'builder'
                                ? operationOf(
                                      text(
                                          payload.messages.find((m) => m.role === 'user')?.content,
                                      ),
                                  )
                                : undefined,
                        toolResults: payload.messages
                            .filter((m) => m.role === 'tool')
                            .map((m) => text(m.content).slice(0, 600)),
                    }) + '\n',
                );
            }
            if (payload.stream) {
                stream(res, payload.model, r);
            } else {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(completion(payload.model, r)));
            }
        })().catch((err: unknown) => {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: String(err) } }));
        });
    });
    return new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
        server.listen(opts.port, '127.0.0.1', () => {
            const address = server.address();
            resolve({
                port: typeof address === 'object' && address ? address.port : opts.port,
                close: () => new Promise((done) => server.close(() => done())),
            });
        });
    });
}

/** The handler files this stub can serve, for a quick self-check. */
export function scriptedOperations(): string[] {
    return readdirSync(HANDLERS).map((f) => f.replace(/\.ts$/, ''));
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const port = Number(process.argv[process.argv.indexOf('--port') + 1] || 8799);
    const worldFile = process.env.STUB_WORLD;
    if (!worldFile) {
        console.error('set STUB_WORLD to a world.json written by gym/make-world.ts');
        process.exit(2);
    }
    void startScriptedModel({ port, worldFile, log: process.env.STUB_LOG }).then((s) => {
        console.log(`scripted model listening on http://127.0.0.1:${s.port}/v1`);
    });
}
