/**
 * Vitest end-to-end coverage for @zenera/server's multi-user HTTP runtime, worker file transport and standalone-chat API.
 * start creates test servers; signed/call create per-request JWT requests, and
 * events/turn consume AG-UI runs against a scripted local model and fake sandbox.
 * The server suite checks authentication, private state, sessions, run lifecycle,
 * insecure HTTP chat serving, local-file CORS, the chat's file links and html pages
 * (files.ts, views.ts: /v/ token URLs, view=1) and optional live bwrap execution.
 */
import { EventType, type AGUIEvent } from '@ag-ui/core';
import {
    probeBwrap,
    runProcess,
    RootedFs,
    type ExecOptions,
    type Sandbox,
    type SandboxFactory,
    type SandboxOptions,
} from '@zenera/sandbox';
import { runtimeDir } from '@zenera/engine';
import {
    MemoryStore,
    isMemory,
    isRequestManifest,
    type AgentState,
    type MemoryTransport,
} from '@zenera/neo';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
    createServer,
    envRunPlugins,
    inputDigest,
    LAYOUT_VERSION,
    openLayout,
    runPluginPath,
    SEED_FILE,
    StaleGenerationError,
    stopAllRuns,
    unsignedToken,
    USER_LAYOUT,
    userFolder,
    userMemory,
    type AgentServer,
    type ServerOptions,
    type UserStateStore,
} from '../src/index.ts';

// The server end to end: a project whose one agent runs a command, a model that is a local
// OpenAI-compatible endpoint scripted to call `run_command` once and then answer, and a sandbox
// that records what it was asked. Over real HTTP, with tokens signed per request as zenera-app
// signs them, for more than one user.

const root = mkdtempSync(join(tmpdir(), 'zen-server-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
process.env.ZENERA_HOME = join(root, 'zenera-home');

// --- a model: call run_command, then answer with what it printed ---------------------------
let script = 'echo hello';
// What the model was last asked by the person, as the provider received it.
let lastAsked = '';
// How many requests the provider fails with a 502 before it answers again.
let modelDown = 0;
// The gateway key the last request carried (`x-bf-vk`), when it came through the gateway.
let lastGatewayKey: string | undefined;
const model = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    lastGatewayKey = req.headers['x-bf-vk'] as string | undefined;
    if (modelDown > 0) {
        modelDown--;
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'provider_connection_failed' } }));
        return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        messages: { role: string; content?: unknown }[];
        tools?: { function: { name: string } }[];
        stream?: boolean;
    };
    const asked = body.messages.findLast((m) => m.role === 'user')?.content;
    lastAsked = Array.isArray(asked)
        ? asked.map((p: { text?: string }) => p.text ?? '').join('\n')
        : String(asked ?? '');
    const tool = body.messages.findLast((m) => m.role === 'tool');
    const work = body.tools?.some((t) => t.function.name === 'final_output');
    const delta = work
        ? {
              role: 'assistant',
              tool_calls: [
                  {
                      index: 0,
                      id: 'final_1',
                      type: 'function',
                      function: {
                          name: 'final_output',
                          arguments: JSON.stringify({
                              kind: 'result',
                              value: { answer: lastAsked },
                          }),
                      },
                  },
              ],
          }
        : tool
          ? { role: 'assistant', content: `done: ${String(tool.content).slice(0, 200)}` }
          : {
                role: 'assistant',
                tool_calls: [
                    {
                        index: 0,
                        id: 'call_1',
                        type: 'function',
                        function: {
                            name: 'run_command',
                            arguments: JSON.stringify({ command: script }),
                        },
                    },
                ],
            };
    const finish = tool && !work ? 'stop' : 'tool_calls';
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (choices: unknown[], extra = {}) =>
            res.write(
                `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'fake', choices, ...extra })}\n\n`,
            );
        chunk([{ index: 0, delta, finish_reason: null }]);
        chunk([{ index: 0, delta: {}, finish_reason: finish }]);
        chunk([], { usage });
        res.end('data: [DONE]\n\n');
        return;
    }
    const message = { ...delta, content: (delta as { content?: string }).content ?? null };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
        JSON.stringify({
            id: 'c1',
            object: 'chat.completion',
            created: 1,
            model: 'fake',
            choices: [{ index: 0, message, finish_reason: finish }],
            usage,
        }),
    );
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');
afterAll(() => model.close());
const modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
process.env.ZEN_TEST_MODEL_KEY = 'test';
// The engine refuses to start with no provider key at all; the project's own is named above.
process.env.OPENAI_API_KEY ??= 'test';

// --- a project ------------------------------------------------------------------------------
const projectDir = join(root, 'project');
mkdirSync(projectDir, { recursive: true });
writeFileSync(
    join(projectDir, 'agents.yaml'),
    [
        'version: 1',
        'providers:',
        '    local:',
        '        kind: openai-compatible',
        `        baseURL: ${modelUrl}`,
        '        apiKeyEnv: ZEN_TEST_MODEL_KEY',
        // The runner's retries are under test (modelRetry); the SDK's would only add seconds.
        '        maxRetries: 0',
        'agents:',
        '    - name: main',
        '      model: local:fake',
        '      tools: [run_command]',
        '',
    ].join('\n'),
);

// --- a sandbox that records the commands ----------------------------------------------------
const commands: string[] = [];
const roots: string[] = [];
const fakeSandbox: SandboxFactory = (opts: SandboxOptions): Sandbox => {
    let started = false;
    roots.push(opts.root);
    return {
        name: `fake-${opts.key}`,
        fs: new RootedFs([{ at: opts.workdir ?? '/workspace', dir: opts.root }]),
        get started() {
            return started;
        },
        prepare: async () => undefined,
        start: async () => {
            started = true;
        },
        exec: async (command) => {
            started = true;
            commands.push(command);
            // `sleep-ms <n>`: a command that takes a while, for runs that must still be going.
            const wait = /^sleep-ms (\d+)$/.exec(command);
            if (wait) await new Promise((r) => setTimeout(r, Number(wait[1])));
            return { exit_code: 0, stdout: 'hello\n', stderr: '', duration_ms: 1 };
        },
        startJob: async () => 'job-1',
        readJob: async () => {
            throw new Error('no jobs');
        },
        stopJob: async () => ({ job_id: 'job-1', stopped: true }),
        close: async () => {
            started = false;
        },
    };
};

/**
 * A sandbox whose commands run in a host shell, the thread's workspace standing in for
 * /workspace: a page's calls then run real Python, as they would in the sandbox.
 */
function shellSandbox(): { sandbox: SandboxFactory; ran: string[]; closes: () => number } {
    const ran: string[] = [];
    let closed = 0;
    const sandbox: SandboxFactory = (opts) => ({
        ...fakeSandbox(opts),
        exec: async (command: string, eo: ExecOptions = {}) => {
            ran.push(command);
            const run = spawnSync('/bin/sh', ['-s'], {
                input: command.replaceAll("'/workspace", `'${opts.root}`),
                encoding: 'utf8',
                env: {
                    ...process.env,
                    ...opts.execEnv,
                    ...eo.env,
                    PYTHONPATH: join(runtimeDir(), 'python'),
                },
            });
            return {
                exit_code: run.status ?? 1,
                stdout: run.stdout,
                stderr: run.stderr,
                duration_ms: 1,
            };
        },
        close: async () => {
            closed++;
        },
    });
    return { sandbox, ran, closes: () => closed };
}

// --- servers ---------------------------------------------------------------------------------
// One signing key, as zenera-app has; the server is given only its public half.
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const PROJECT = 'p1';
const ANN = 'ann';
const BOB = '00000000-0000-4000-8000-0000000000b0';

function signed(claims: Record<string, unknown>, key: KeyObject = privateKey): string {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: 'EdDSA', typ: 'JWT' });
    const body = b64({
        iss: 'zenera-app',
        aud: 'zenera-runtime',
        iat: now,
        exp: now + 60,
        prj: PROJECT,
        ...claims,
    });
    return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
}

let running: { server: AgentServer; http: Server; url: string; insecure: boolean } | undefined;

/** fetch, as `user`, with a token for exactly this request: signed, or not for --insecure. */
function call(url: string, init: RequestInit & { as?: string; claims?: object } = {}) {
    const { as = ANN, claims = {}, ...rest } = init;
    const target = new URL(url);
    const req = `${rest.method ?? 'GET'} ${target.pathname}${target.search}`;
    const token = running?.insecure
        ? unsignedToken({ sub: as, ...claims })
        : signed({ sub: as, req, ...claims });
    return fetch(url, {
        ...rest,
        headers: { authorization: `Bearer ${token}`, ...(rest.headers as Record<string, string>) },
    });
}

async function start(opts: Partial<ServerOptions> = {}) {
    await running?.server.stop(1000);
    const serverRoot = mkdtempSync(join(root, 'root-'));
    const server = createServer({
        projectId: PROJECT,
        projectDir,
        root: serverRoot,
        auth: {
            mode: 'jwt',
            publicKey: PUBLIC_PEM,
            issuer: 'zenera-app',
            audience: 'zenera-runtime',
        },
        sandbox: fakeSandbox,
        sandboxProvider: 'fake',
        ...opts,
    });
    const http = await server.listen({ port: 0 });
    running = {
        server,
        http,
        url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
        insecure: server.settings.auth.mode === 'insecure',
    };
    return { ...running, serverRoot };
}
afterEach(async () => {
    await running?.server.stop(1000);
    running = undefined;
});

/** A run's events, read off its server-sent stream to the end. */
async function events(res: Response): Promise<AGUIEvent[]> {
    const text = await res.text();
    return text
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => JSON.parse(l.slice(6)) as AGUIEvent);
}

const textOf = (evs: AGUIEvent[]) =>
    evs
        .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
        .map((e) => (e as { delta: string }).delta)
        .join('');

async function turn(url: string, thread: string, as = ANN, content = 'say hello') {
    const res = await call(`${url}/api/sessions/${thread}/runs`, {
        method: 'POST',
        as,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content }] }),
    });
    const evs = await events(res);
    // The stream ends with the run's last event; the run lets go of the thread just after.
    for (let i = 0; i < 50 && running && (await activity(url)); i++) {
        await new Promise((r) => setTimeout(r, 20));
    }
    return { status: res.status, evs };
}

async function activity(url: string): Promise<boolean> {
    const a = (await (await call(`${url}/api/activity`)).json()) as { busy: boolean };
    return a.busy;
}

describe('a turn', () => {
    it('runs end to end: the model calls run_command, the sandbox runs it', async () => {
        const { url, serverRoot } = await start();
        const thread = randomUUID();
        commands.length = 0;
        const { status, evs } = await turn(url, thread);
        expect(status).toBe(200);
        const types = evs.map((e) => e.type);
        expect(types[0]).toBe(EventType.RUN_STARTED);
        expect(types).toContain(EventType.TOOL_CALL_START);
        expect(types.at(-1)).toBe(EventType.RUN_FINISHED);
        expect(textOf(evs)).toContain('done:');
        expect(commands).toEqual(['echo hello']);

        // Under the user's own folder, a session laid out as `zen run` lays one out.
        const session = join(serverRoot, 'users', ANN, 'sessions', thread);
        expect(existsSync(join(session, '.data', 'state.json'))).toBe(true);
        expect(existsSync(join(session, 'workspace'))).toBe(true);
        expect(existsSync(join(session, 'agui'))).toBe(true);
        expect(JSON.parse(readFileSync(join(serverRoot, 'server.json'), 'utf8'))).toMatchObject({
            version: LAYOUT_VERSION,
            projectId: PROJECT,
        });

        const history = await call(`${url}/api/sessions/${thread}`);
        const body = (await history.json()) as { events: AGUIEvent[]; running: unknown };
        expect(body.running).toBeNull();
        expect(body.events.some((e) => e.type === EventType.RUN_FINISHED)).toBe(true);
    });

    it("gives the run's commands the browser the caller named, and only a ws(s) URL", async () => {
        const seen: (Record<string, string> | undefined)[] = [];
        const sandbox: SandboxFactory = (opts) => {
            seen.push(opts.execEnv);
            return fakeSandbox(opts);
        };
        const { url } = await start({ sandbox });
        const send = async (browser: string) => {
            const thread = randomUUID();
            const res = await call(`${url}/api/sessions/${thread}/runs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-zenera-browser-url': browser },
                body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'hi' }] }),
            });
            await events(res);
            for (let i = 0; i < 50 && (await activity(url)); i++) {
                await new Promise((r) => setTimeout(r, 20));
            }
        };
        await send('ws://browser.pool:3000/?token=t1');
        await send('file:///etc/passwd');
        expect(seen[0]).toMatchObject({ ZEN_BROWSER_URL: 'ws://browser.pool:3000/?token=t1' });
        expect(seen[1]).not.toHaveProperty('ZEN_BROWSER_URL');
    });

    it("puts the caller's proxy tag in the run's commands' proxy URLs", async () => {
        vi.stubEnv('ZEN_SANDBOX_ENV', JSON.stringify({ HTTPS_PROXY: 'http://{host}:3128' }));
        const seen: (Record<string, string> | undefined)[] = [];
        const sandbox: SandboxFactory = (opts) => {
            seen.push(opts.execEnv);
            return fakeSandbox(opts);
        };
        const { url } = await start({ sandbox });
        const res = await call(`${url}/api/sessions/${randomUUID()}/runs`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-zenera-proxy-tag': 'chat-1:sig_1' },
            body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'hi' }] }),
        });
        await events(res);
        for (let i = 0; i < 50 && (await activity(url)); i++) {
            await new Promise((r) => setTimeout(r, 20));
        }
        vi.unstubAllEnvs();
        expect(seen[0]).toMatchObject({ HTTPS_PROXY: 'http://chat-1:sig_1@127.0.0.1:3128' });
    });

    it("gives the run's commands the caller's MCP script token, with the pod's broker", async () => {
        const seen: (Record<string, string> | undefined)[] = [];
        const sandbox: SandboxFactory = (opts) => {
            seen.push(opts.execEnv);
            return fakeSandbox(opts);
        };
        const previous = process.env.ZEN_MCP_BROKER_URL;
        process.env.ZEN_MCP_BROKER_URL = 'http://broker:3002';
        try {
            const { url } = await start({ sandbox });
            const send = async (headers: Record<string, string>) => {
                const res = await call(`${url}/api/sessions/${randomUUID()}/runs`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', ...headers },
                    body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'hi' }] }),
                });
                await events(res);
                for (let i = 0; i < 50 && (await activity(url)); i++) {
                    await new Promise((r) => setTimeout(r, 20));
                }
            };
            await send({ 'x-zenera-mcp-script-token': 'a.b.c' });
            await send({});
        } finally {
            if (previous === undefined) delete process.env.ZEN_MCP_BROKER_URL;
            else process.env.ZEN_MCP_BROKER_URL = previous;
        }
        expect(seen[0]).toMatchObject({
            ZEN_MCP_BROKER_URL: 'http://broker:3002',
            ZEN_MCP_SCRIPT_TOKEN: 'a.b.c',
        });
        expect(seen[1]).not.toHaveProperty('ZEN_MCP_SCRIPT_TOKEN');
    });

    it('reaches models with the run’s own token in gatewayKey run mode, and needs one', async () => {
        const saved = { url: process.env.BIFROST_BASE_URL, key: process.env.BIFROST_API_KEY };
        process.env.BIFROST_BASE_URL = modelUrl.replace(/\/v1$/, '');
        process.env.BIFROST_API_KEY = 'sk-bf-pod';
        try {
            const { url } = await start({ gatewayKey: 'run' });
            const post = (headers: Record<string, string>) =>
                call(`${url}/api/sessions/${randomUUID()}/runs`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', ...headers },
                    body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'hi' }] }),
                });

            const refused = await post({});
            expect(refused.status).toBe(401);
            expect(await refused.text()).toMatch(/x-zenera-mcp-token/);

            lastGatewayKey = undefined;
            const evs = await events(await post({ 'x-zenera-mcp-token': 'run-token-1' }));
            for (let i = 0; i < 50 && (await activity(url)); i++) {
                await new Promise((r) => setTimeout(r, 20));
            }
            expect(evs.at(-1)?.type).toBe(EventType.RUN_FINISHED);
            expect(lastGatewayKey).toBe('run-token-1');
        } finally {
            for (const [name, value] of [
                ['BIFROST_BASE_URL', saved.url],
                ['BIFROST_API_KEY', saved.key],
            ] as const) {
                if (value === undefined) delete process.env[name];
                else process.env[name] = value;
            }
        }
    });

    describe('session listing', () => {
        it('lists only real sessions belonging to the caller, newest first, with metadata', async () => {
            const { url, serverRoot } = await start();
            const empty = await call(`${url}/api/sessions`);
            expect(await empty.json()).toEqual({ sessions: [] });
            expect(existsSync(join(serverRoot, 'users', ANN))).toBe(false);
            const first = randomUUID();
            const second = randomUUID();
            const other = randomUUID();
            await turn(url, first, ANN, 'First chat');
            await turn(url, second, ANN, 'Second chat');
            await turn(url, other, BOB, 'Private chat');
            const path = join(serverRoot, 'users', ANN, 'sessions', first, '.data', 'session.json');
            const meta = JSON.parse(readFileSync(path, 'utf8'));
            writeFileSync(path, JSON.stringify({ ...meta, lastRunAt: '2000-01-01T00:00:00.000Z' }));
            mkdirSync(join(serverRoot, 'users', ANN, 'sessions', 'not-a-session'));
            const listed = await call(`${url}/api/sessions`);
            const { sessions } = await listed.json();
            expect(sessions.map((s: { id: string }) => s.id)).toEqual([second, first]);
            expect(sessions[0]).toMatchObject({ title: 'Second chat', running: null });
            expect(sessions[0].createdAt).toEqual(expect.any(String));
            expect(sessions[0].updatedAt).toEqual(expect.any(String));
            const scoped = await call(`${url}/api/sessions`, { claims: { thr: first } });
            expect((await scoped.json()).sessions.map((s: { id: string }) => s.id)).toEqual([
                first,
            ]);
            await call(`${url}/api/sessions/${second}`, { method: 'DELETE' });
            expect((await (await call(`${url}/api/sessions`)).json()).sessions).toHaveLength(1);
            expect((await fetch(`${url}/api/sessions`)).status).toBe(401);
        });
        it('reports a run that is still active', async () => {
            let release!: () => void;
            let notify!: () => void;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            const entered = new Promise<void>((resolve) => {
                notify = resolve;
            });
            const { url } = await start({
                sandbox: (opts) => ({
                    ...fakeSandbox(opts),
                    exec: async () => {
                        notify();
                        await gate;
                        return { exit_code: 0, stdout: 'hello\n', stderr: '', duration_ms: 1 };
                    },
                }),
            });
            const thread = randomUUID();
            const response = await call(`${url}/api/sessions/${thread}/runs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'hello' }] }),
            });
            try {
                await entered;
                const { sessions } = await (await call(`${url}/api/sessions`)).json();
                expect(sessions).toHaveLength(1);
                expect(sessions[0]).toMatchObject({
                    id: thread,
                    running: { runId: expect.any(String) },
                });
            } finally {
                release();
                await events(response);
            }
        });
    });

    describe('a model provider that keeps failing', () => {
        const retryEvents = (evs: AGUIEvent[]) =>
            evs
                .filter((e) => e.type === EventType.CUSTOM && e.name === 'zenera.retry')
                .map((e) => (e as { value: Record<string, unknown> }).value);
        const listed = async (url: string, thread: string) => {
            const { sessions } = (await (await call(`${url}/api/sessions`)).json()) as {
                sessions: { id: string; failed: unknown }[];
            };
            return sessions.find((s) => s.id === thread);
        };
        const retry = async (url: string, thread: string) => {
            const res = await call(`${url}/api/sessions/${thread}/runs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ retry: true }),
            });
            if (res.status !== 200) return { status: res.status, body: await res.json(), evs: [] };
            const evs = await events(res);
            for (let i = 0; i < 50 && (await activity(url)); i++) {
                await new Promise((r) => setTimeout(r, 20));
            }
            return { status: res.status, body: null, evs };
        };
        afterEach(() => {
            modelDown = 0;
        });

        it('says it retries, and goes on once the provider answers', async () => {
            const { url } = await start({
                modelRetry: { windowMs: 10_000, initialMs: 5, maxMs: 5 },
            });
            modelDown = 2;
            const { evs } = await turn(url, randomUUID());
            expect(retryEvents(evs)).toEqual([
                expect.objectContaining({ attempt: 1, status: 502, retryAt: expect.any(String) }),
                expect.objectContaining({ attempt: 2 }),
                { recovered: true, attempts: 3 },
            ]);
            expect(retryEvents(evs)[0]).toMatchObject({
                error: expect.stringContaining('provider_connection_failed'),
            });
            expect(evs.at(-1)?.type).toBe(EventType.RUN_FINISHED);
        });

        it('stops retryable, marks the chat failed until seen, and retry goes on from there', async () => {
            const { url } = await start({ modelRetry: { windowMs: 40, initialMs: 5, maxMs: 5 } });
            const thread = randomUUID();
            modelDown = Infinity;
            const failed = await turn(url, thread, ANN, 'remember me');
            const end = failed.evs.at(-1) as { type: string; code?: string; message?: string };
            expect(end).toMatchObject({ type: EventType.RUN_ERROR, code: 'model_unavailable' });
            expect(end.message).toMatch(/provider_connection_failed.*gave up after/);
            expect(retryEvents(failed.evs).length).toBeGreaterThan(0);
            expect((await listed(url, thread))?.failed).toEqual({
                at: expect.any(String),
                code: 'model_unavailable',
                message: expect.stringContaining('provider_connection_failed'),
            });

            const seen = await call(`${url}/api/sessions/${thread}/seen`, { method: 'POST' });
            expect(seen.status).toBe(204);
            expect((await listed(url, thread))?.failed).toBeNull();

            modelDown = 0;
            const again = await retry(url, thread);
            expect(again.status).toBe(200);
            expect(again.evs.at(-1)?.type).toBe(EventType.RUN_FINISHED);
            expect(textOf(again.evs)).toContain('done:');
            // The message that failed is the one answered: nothing was lost with the run.
            expect(lastAsked).toBe('remember me');
            expect((await listed(url, thread))?.failed).toBeNull();

            const nothing = await retry(url, thread);
            expect(nothing).toMatchObject({ status: 409, body: { code: 'nothing_to_retry' } });
        });

        it('marks a failure that cannot be retried, and a good run clears it', async () => {
            const { url, serverRoot } = await start({ modelRetry: { windowMs: 0 } });
            const thread = randomUUID();
            modelDown = 1;
            const failed = await turn(url, thread);
            expect(failed.evs.at(-1)).toMatchObject({ type: EventType.RUN_ERROR, code: 'error' });
            expect((await listed(url, thread))?.failed).toMatchObject({ code: 'error' });
            expect((await retry(url, thread)).status).toBe(409);

            await turn(url, thread);
            expect((await listed(url, thread))?.failed).toBeNull();
            const meta = JSON.parse(
                readFileSync(
                    join(serverRoot, 'users', ANN, 'sessions', thread, '.data', 'session.json'),
                    'utf8',
                ),
            );
            expect(meta.lastFailure).toBeUndefined();
        });
    });

    describe('a run whose process went away mid-call', () => {
        /**
         * A turn whose command never returns before the server's disk is copied: the copy is
         * what a new process finds after a crash (the pod's disk survives, the process does not).
         */
        async function crashMidCall() {
            let notify!: () => void;
            const entered = new Promise<void>((resolve) => {
                notify = resolve;
            });
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            const { url, serverRoot } = await start({
                sandbox: (opts) => ({
                    ...fakeSandbox(opts),
                    exec: async (command) => {
                        commands.push(command);
                        notify();
                        await gate;
                        return { exit_code: 0, stdout: 'hello\n', stderr: '', duration_ms: 1 };
                    },
                }),
            });
            const thread = randomUUID();
            commands.length = 0;
            const response = await call(`${url}/api/sessions/${thread}/runs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    runId: 'r-crash',
                    messages: [{ id: 'm1', role: 'user', content: 'charge me' }],
                }),
            });
            await entered;
            const data = join(serverRoot, 'users', ANN, 'sessions', thread, '.data');
            // Saved at the step before the call, with the call it is making.
            const saved = JSON.parse(readFileSync(join(data, 'state.json'), 'utf8')) as AgentState;
            expect(saved.pendingToolCalls).toHaveLength(1);
            expect(JSON.parse(readFileSync(join(data, 'inflight.json'), 'utf8'))).toMatchObject({
                callId: saved.pendingToolCalls[0],
                name: 'run_command',
            });
            const disk = mkdtempSync(join(root, 'crashed-'));
            cpSync(serverRoot, disk, { recursive: true });
            // The lock names this test's live pid; a crashed process's would be gone.
            rmSync(join(disk, 'users', ANN, 'sessions', thread, '.lock'), { force: true });
            release();
            await events(response);
            const restarted = await start({ root: disk });
            return {
                url: restarted.url,
                thread,
                data: join(disk, 'users', ANN, 'sessions', thread, '.data'),
            };
        }

        const post = (url: string, thread: string, body: unknown) =>
            call(`${url}/api/sessions/${thread}/runs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });

        it('continue goes on from the saved step without making the cut-off call again', async () => {
            const { url, thread, data } = await crashMidCall();
            const status = await call(`${url}/api/sessions/${thread}/runs/r-crash/status`);
            expect((await status.json()).state).toBe('interrupted');

            const res = await post(url, thread, { continue: true });
            expect(res.status).toBe(200);
            const evs = await events(res);
            expect(evs.at(-1)?.type).toBe(EventType.RUN_FINISHED);
            expect(textOf(evs)).toContain('may or may not have taken effect');
            expect(commands).toEqual(['echo hello']);
            expect(existsSync(join(data, 'inflight.json'))).toBe(false);
            for (let i = 0; i < 50 && (await activity(url)); i++) {
                await new Promise((r) => setTimeout(r, 20));
            }

            const again = await post(url, thread, { continue: true });
            expect(again.status).toBe(409);
            expect(await again.json()).toMatchObject({ code: 'nothing_to_continue' });
        });

        it('a new message closes the cut-off call instead, then is answered', async () => {
            const { url, thread } = await crashMidCall();
            const { status, evs } = await turn(url, thread, ANN, 'never mind');
            expect(status).toBe(200);
            expect(evs.at(-1)?.type).toBe(EventType.RUN_FINISHED);
            // The model is asked the new message, with the cut-off call already answered.
            expect(lastAsked).toBe('never mind');
            expect(commands).toEqual(['echo hello']);
            expect(textOf(evs)).toContain('may or may not have taken effect');
        });
    });

    describe('local-file CORS', () => {
        const headers = {
            origin: 'null',
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'authorization, content-type',
            'access-control-request-private-network': 'true',
        };
        it('allows local-file preflights only in insecure mode; actual requests still need a token', async () => {
            const { url } = await start({ auth: { mode: 'insecure' } });
            const preflight = await fetch(`${url}/api/sessions/test/runs`, {
                method: 'OPTIONS',
                headers,
            });
            expect(preflight.status).toBe(204);
            expect(preflight.headers.get('access-control-allow-origin')).toBe('null');
            expect(preflight.headers.get('access-control-allow-headers')).toContain(
                'authorization',
            );
            expect(preflight.headers.get('access-control-allow-private-network')).toBe('true');
            expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
            const missing = await fetch(`${url}/api/sessions`, { headers: { origin: 'null' } });
            expect(missing.status).toBe(401);
            expect(missing.headers.get('access-control-allow-origin')).toBe('null');
            const valid = await call(`${url}/api/sessions`, { headers: { origin: 'null' } });
            expect(valid.status).toBe(200);
            expect(valid.headers.get('access-control-allow-origin')).toBe('null');
            const vite = await fetch(`${url}/api/sessions`, {
                method: 'OPTIONS',
                headers: { ...headers, origin: 'http://localhost:5173' },
            });
            expect(vite.status).toBe(204);
            expect(vite.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
            const lookalike = await fetch(`${url}/api/sessions`, {
                method: 'OPTIONS',
                headers: { ...headers, origin: 'http://localhost.evil.com' },
            });
            expect(lookalike.headers.get('access-control-allow-origin')).toBeNull();
            const web = await fetch(`${url}/api/sessions`, {
                method: 'OPTIONS',
                headers: { ...headers, origin: 'https://example.com' },
            });
            expect(web.status).toBe(401);
            expect(web.headers.get('access-control-allow-origin')).toBeNull();
            const unsupported = await fetch(`${url}/api/sessions`, {
                method: 'OPTIONS',
                headers: { ...headers, 'access-control-request-method': 'PUT' },
            });
            expect(unsupported.status).toBe(403);
            const unsupportedHeader = await fetch(`${url}/api/sessions`, {
                method: 'OPTIONS',
                headers: { ...headers, 'access-control-request-headers': 'x-secret' },
            });
            expect(unsupportedHeader.status).toBe(403);
        });
        it('does not bypass JWT authentication or enable CORS in secure mode', async () => {
            const { url } = await start();
            const preflight = await fetch(`${url}/api/sessions`, { method: 'OPTIONS', headers });
            expect(preflight.status).toBe(401);
            expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
            const valid = await call(`${url}/api/sessions`, { headers: { origin: 'null' } });
            expect(valid.status).toBe(200);
            expect(valid.headers.get('access-control-allow-origin')).toBeNull();
        });
    });

    it('keeps each user’s chats in their own folder: another user finds nothing', async () => {
        const { url, serverRoot } = await start();
        const thread = randomUUID();
        await turn(url, thread, ANN);
        const theirs = (await (
            await call(`${url}/api/sessions/${thread}`, { as: BOB })
        ).json()) as {
            events: unknown[];
        };
        expect(theirs.events).toEqual([]);
        await turn(url, thread, BOB);
        expect(existsSync(join(serverRoot, 'users', ANN, 'sessions', thread))).toBe(true);
        expect(existsSync(join(serverRoot, 'users', BOB, 'sessions', thread))).toBe(true);
        // Deleting Bob's thread leaves Ann's.
        expect(
            (await call(`${url}/api/sessions/${thread}`, { method: 'DELETE', as: BOB })).status,
        ).toBe(204);
        expect(existsSync(join(serverRoot, 'users', ANN, 'sessions', thread))).toBe(true);
    });

    it('keeps the debug routes off unless asked for', async () => {
        const thread = randomUUID();
        let { url } = await start();
        expect((await call(`${url}/api/sessions/${thread}/runs`)).status).toBe(404);
        ({ url } = await start({ debug: true }));
        expect((await call(`${url}/api/sessions/${thread}/runs`)).status).toBe(200);
    });

    it('writes no report.html per turn, drops old ones, and builds the report when asked', async () => {
        const { url, serverRoot } = await start({ debug: true });
        const thread = randomUUID();
        await turn(url, thread);
        const runsDir = join(serverRoot, 'users', ANN, 'sessions', thread, 'runs');
        const reports = () =>
            readdirSync(runsDir).filter((id) => existsSync(join(runsDir, id, 'report.html')));
        const [first] = readdirSync(runsDir);
        expect(reports()).toEqual([]);

        // A session from before reports were turned off.
        writeFileSync(join(runsDir, first, 'report.html'), '<html>old</html>');
        await turn(url, thread);
        expect(readdirSync(runsDir)).toHaveLength(2);
        expect(reports()).toEqual([]);

        const listed = (await (await call(`${url}/api/sessions/${thread}/runs`)).json()) as {
            runs: { runId: string; reportAvailable: boolean }[];
        };
        expect(listed.runs.map((r) => r.reportAvailable)).toEqual([true, true]);
        const res = await call(`${url}/api/sessions/${thread}/runs/${listed.runs[0].runId}/report`);
        expect(res.status).toBe(200);
        const { html } = (await res.json()) as { html: string };
        expect(html).toContain('id="run-data"');
        expect(html).toContain(PROJECT);
        expect(reports()).toEqual([]);

        // Nor a whole state per turn; each run still reads back, recorded request included.
        expect(
            readdirSync(runsDir).filter((id) => existsSync(join(runsDir, id, 'state.json'))),
        ).toEqual([]);
        for (const { runId } of listed.runs) {
            const trace = `${url}/api/sessions/${thread}/runs/${runId}/trace`;
            const calls = (await (await call(`${trace}?types=llm_call`)).json()) as {
                steps: { index: number }[];
            };
            expect(calls.steps.length).toBeGreaterThan(0);
            const { part } = (await (
                await call(`${trace}/${calls.steps[0].index}?part=request`)
            ).json()) as { part: { text: string } };
            expect(JSON.parse(part.text).messages.length).toBeGreaterThan(0);
            expect(part.text).toContain('say hello');
        }
        const live = JSON.parse(
            readFileSync(join(runsDir, '..', '.data', 'state.json'), 'utf8'),
        ) as AgentState;
        const requests = live.trajectory.flatMap((n) =>
            n.type === 'llm_call' && n.request ? [n.request] : [],
        );
        expect(requests.length).toBeGreaterThan(0);
        expect(requests.every((r) => isRequestManifest(r.preview ?? ''))).toBe(true);
    });

    describe('attached files', () => {
        async function upload(url: string, thread: string, name: string, body: string) {
            const res = await call(
                `${url}/api/sessions/${thread}/uploads?name=${encodeURIComponent(name)}&type=text%2Fplain`,
                {
                    method: 'POST',
                    headers: { 'content-type': 'application/octet-stream' },
                    body,
                },
            );
            return { status: res.status, body: (await res.json()) as { id: string } };
        }
        const fileParts = (...ids: string[]) =>
            ids.map((id) => ({
                type: 'document',
                source: { type: 'file', value: id, provider: 'zenera' },
            }));
        async function send(url: string, thread: string, content: unknown) {
            const res = await call(`${url}/api/sessions/${thread}/runs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content }] }),
            });
            const evs = res.status === 200 ? await events(res) : [];
            for (let i = 0; i < 50 && (await activity(url)); i++) {
                await new Promise((r) => setTimeout(r, 20));
            }
            return { res, evs };
        }

        it('moves a message’s files into the workspace and tells the agent where they are', async () => {
            const { url, serverRoot } = await start();
            const thread = randomUUID();
            const a = await upload(url, thread, 'notes.json', '{"a":1}');
            expect(a.status).toBe(201);
            expect(a.body).toMatchObject({ name: 'notes.json', size: 7, mimeType: 'text/plain' });
            const b = await upload(url, thread, 'notes.json', 'second');
            const dropped = await upload(url, thread, 'dropped.txt', 'x');
            const del = await call(`${url}/api/sessions/${thread}/uploads/${dropped.body.id}`, {
                method: 'DELETE',
            });
            expect(del.status).toBe(204);

            const session = join(serverRoot, 'users', ANN, 'sessions', thread);
            const { res, evs } = await send(url, thread, [
                { type: 'text', text: 'Compare these' },
                ...fileParts(a.body.id, b.body.id),
            ]);
            expect(res.status).toBe(200);
            const started = evs.find((e) => e.type === EventType.RUN_STARTED) as {
                input: { messages: { content: unknown }[] };
            };
            const content = started.input.messages[0].content as {
                type: string;
                text?: string;
                source?: { value: string };
                metadata?: { name: string };
            }[];
            expect(content[0]).toEqual({ type: 'text', text: 'Compare these' });
            const paths = content.slice(1).map((p) => p.source!.value);
            expect(paths).toEqual([
                expect.stringMatching(/^\/workspace\/uploads\/[\w-]+\/notes\.json$/),
                expect.stringMatching(/^\/workspace\/uploads\/[\w-]+\/notes \(2\)\.json$/),
            ]);
            expect(content.slice(1).map((p) => p.metadata!.name)).toEqual([
                'notes.json',
                'notes (2).json',
            ]);
            expect(lastAsked).toContain('Compare these');
            expect(lastAsked).toContain(`- ${paths[0]} (text/plain, 7 B)`);
            const onDisk = join(session, paths[1].replace(/^\/workspace/, 'workspace'));
            expect(readFileSync(onDisk, 'utf8')).toBe('second');
            expect(readdirSync(join(session, '.data', 'uploads'))).toEqual([]);

            // Sent once: naming it again is refused before any run starts.
            const again = await send(url, thread, fileParts(a.body.id));
            expect(again.res.status).toBe(410);
            expect(await again.res.json()).toMatchObject({ code: 'upload_gone' });
        });

        it('takes a message of files alone, titled by their names', async () => {
            const { url } = await start();
            const thread = randomUUID();
            const a = await upload(url, thread, 'report.txt', 'hi');
            const { res } = await send(url, thread, fileParts(a.body.id));
            expect(res.status).toBe(200);
            expect(lastAsked).toMatch(/^<attachments>\n- \/workspace\/uploads\/.+report\.txt/);
            const { sessions } = await (await call(`${url}/api/sessions`)).json();
            expect(sessions[0]).toMatchObject({ id: thread, title: 'report.txt' });
        });

        it('refuses a file sent as JSON, and one with no name', async () => {
            const { url } = await start();
            const thread = randomUUID();
            const json = await call(`${url}/api/sessions/${thread}/uploads?name=a.json`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{}',
            });
            expect(json.status).toBe(415);
            expect((await upload(url, thread, '', 'x')).status).toBe(400);
        });
    });

    it('reports itself', async () => {
        const { url, serverRoot } = await start();
        const status = (await (await call(`${url}/api/status`)).json()) as Record<string, unknown>;
        expect(status).toMatchObject({
            project: { id: PROJECT, dir: projectDir },
            auth: 'jwt',
            listen: expect.stringMatching(/^127\.0\.0\.1:\d+$/),
            debug: false,
            sandbox: { provider: 'fake', ok: true },
            root: { dir: serverRoot, version: LAYOUT_VERSION, supported: LAYOUT_VERSION },
        });
    });
});

describe('files a chat names', () => {
    // Made for this block only: other tests run the project without assets.
    const assets = join(projectDir, 'assets');
    afterEach(() => rmSync(assets, { recursive: true, force: true }));

    it('sends the caller’s own workspace files and the project’s assets, nothing else', async () => {
        mkdirSync(assets, { recursive: true });
        writeFileSync(join(assets, 'logo.png'), 'logo');
        const { url, serverRoot } = await start();
        const thread = randomUUID();
        const file = (path: string, as = ANN, t = thread) =>
            call(`${url}/api/sessions/${t}/files?path=${encodeURIComponent(path)}`, { as });

        // No session yet: nothing to show, and asking makes none.
        expect((await file('/workspace/x.png')).status).toBe(404);
        const session = join(serverRoot, 'users', ANN, 'sessions', thread);
        expect(existsSync(session)).toBe(false);

        await turn(url, thread);
        mkdirSync(join(session, 'workspace', 'out'), { recursive: true });
        writeFileSync(join(session, 'workspace', 'out', 'a b.csv'), 'x,y\n1,2\n');

        const csv = await file('file:///workspace/out/a%20b.csv');
        expect(csv.status).toBe(200);
        expect(await csv.text()).toBe('x,y\n1,2\n');
        expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
        const etag = csv.headers.get('etag')!;
        const again = await call(
            `${url}/api/sessions/${thread}/files?path=${encodeURIComponent('/workspace/out/a b.csv')}`,
            { headers: { 'if-none-match': etag } },
        );
        expect(again.status).toBe(304);

        expect(await (await file('/assets/logo.png')).text()).toBe('logo');
        expect((await file('/workspace/../../../../etc/passwd')).status).toBe(403);
        expect((await file('/workspace/.data/state.json')).status).toBe(403);
        expect((await file('/workspace/missing.png')).status).toBe(404);
        expect((await file('https://example.com/x.png')).status).toBe(400);
        // Another user asking for the same thread finds nothing of Ann's.
        expect((await file('/workspace/out/a b.csv', BOB)).status).toBe(404);
    });

    it('takes ?user= for a file GET without a token, in insecure mode only', async () => {
        const { url, serverRoot } = await start({ auth: { mode: 'insecure' } });
        const thread = randomUUID();
        await turn(url, thread);
        const workspace = join(serverRoot, 'users', ANN, 'sessions', thread, 'workspace');
        writeFileSync(join(workspace, 'a.txt'), 'hi');
        const files = `${url}/api/sessions/${thread}/files`;
        const query = (user: string) =>
            `?path=${encodeURIComponent('/workspace/a.txt')}&user=${user}`;

        const ok = await fetch(`${files}${query(ANN)}`);
        expect(ok.status).toBe(200);
        expect(await ok.text()).toBe('hi');
        expect((await fetch(`${files}${query(ANN)}`, { method: 'HEAD' })).status).toBe(200);
        // Only the thread's owner finds it; no user, no caller.
        expect((await fetch(`${files}${query(BOB)}`)).status).toBe(404);
        expect((await fetch(`${files}${query('')}`)).status).toBe(401);
        // Any other route, or a write, still needs a token.
        expect((await fetch(`${url}/api/sessions/${thread}?user=${ANN}`)).status).toBe(401);
        expect((await fetch(`${url}/api/sessions?user=${ANN}`)).status).toBe(401);
        expect(
            (await fetch(`${url}/api/sessions/${thread}?user=${ANN}`, { method: 'DELETE' })).status,
        ).toBe(401);

        await start();
        const secure = `${running!.url}/api/sessions/${thread}/files${query(ANN)}`;
        expect((await fetch(secure)).status).toBe(401);
    });

    it('opens a page at a token URL its relative links resolve under, in insecure mode', async () => {
        const { url, serverRoot } = await start({ auth: { mode: 'insecure' } });
        const thread = randomUUID();
        await turn(url, thread);
        const workspace = join(serverRoot, 'users', ANN, 'sessions', thread, 'workspace');
        mkdirSync(join(workspace, 'charts'), { recursive: true });
        mkdirSync(join(workspace, 'data'), { recursive: true });
        mkdirSync(join(workspace, '.data'), { recursive: true });
        writeFileSync(join(workspace, 'charts', 'dash board.html'), '<script src="d.js"></script>');
        writeFileSync(join(workspace, 'data', 'p.json'), '{"p":1}');
        writeFileSync(join(workspace, '.data', 'state.json'), '{}');
        const link = `${url}/api/sessions/${thread}/files?path=${encodeURIComponent(
            'file:///workspace/charts/dash%20board.html',
        )}&user=${ANN}`;

        const moved = await fetch(link, { redirect: 'manual' });
        expect(moved.status).toBe(303);
        expect(moved.headers.get('cache-control')).toBe('no-store');
        const location = moved.headers.get('location')!;
        expect(location).toMatch(/^\/v\/[\w-]+\.[\w-]+\/workspace\/charts\/dash%20board\.html$/);
        const page = new URL(location, url);

        const res = await fetch(page);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
        expect(res.headers.get('content-disposition')).toMatch(/^inline;/);
        expect(res.headers.get('content-security-policy')).toMatch(
            /^sandbox allow-scripts allow-popups;.*frame-ancestors 'self'$/,
        );
        // What the page names by relative path, as its sandboxed origin asks for it.
        const data = await fetch(new URL('../data/p.json', page), { headers: { origin: 'null' } });
        expect(await data.json()).toEqual({ p: 1 });
        expect(data.headers.get('access-control-allow-origin')).toBe('*');
        expect((await fetch(new URL('../.data/state.json', page))).status).toBe(403);
        expect((await fetch(new URL('d.js', page))).status).toBe(404);
        const token = location.split('/')[2];
        expect((await fetch(`${url}/v/${token}/etc/passwd`)).status).toBe(403);
        expect((await fetch(`${url}/v/${token}/workspace/%2E%2E/%2E%2E/etc/passwd`)).status).toBe(
            403,
        );
        expect((await fetch(`${url}/v/x${token}/workspace/data/p.json`)).status).toBe(403);
        // Bob cannot reach Ann's thread through a token for his own.
        const bob = await fetch(link.replace(`user=${ANN}`, `user=${BOB}`), { redirect: 'manual' });
        expect(bob.status).toBe(404);

        // With a host in front (jwt), it mints /v/ itself: here a page stays a download unless the
        // host asks for it to be viewed, and /v/ is no route at all.
        await start();
        expect((await fetch(new URL(location, running!.url))).status).toBe(401);
    });

    it("runs the functions of a page's .api.py under its token URL, in insecure mode", async () => {
        if (spawnSync('python3', ['--version']).status !== 0) return;
        const { sandbox, ran, closes } = shellSandbox();
        const { url, serverRoot } = await start({ auth: { mode: 'insecure' }, sandbox });
        const thread = randomUUID();
        await turn(url, thread);
        const workspace = join(serverRoot, 'users', ANN, 'sessions', thread, 'workspace');
        mkdirSync(join(workspace, 'pages', 'todo', 'api'), { recursive: true });
        writeFileSync(join(workspace, 'pages', 'todo', 'index.html'), '<script src="api.js">');
        writeFileSync(
            join(workspace, 'pages', 'todo', 'api', 'items.api.py'),
            [
                'import zenera',
                'from zenera.api import HttpError, connect',
                'def add(title: str):',
                '    db = connect()',
                '    with db:',
                '        db.execute("CREATE TABLE IF NOT EXISTS t (title TEXT)")',
                '        db.execute("INSERT INTO t VALUES (?)", (title,))',
                '    return db.execute("SELECT count(*) AS n FROM t").fetchone()',
                'def who():',
                '    return zenera.identity()._asdict()',
                'def nope(id: int):',
                '    raise HttpError(404, f"no item {id}")',
                '',
            ].join('\n'),
        );
        // Opened by a caller whose token says who they are: the page's calls act for them.
        const opened = await fetch(
            `${url}/api/sessions/${thread}/files?path=${encodeURIComponent(
                '/workspace/pages/todo/index.html',
            )}`,
            {
                redirect: 'manual',
                headers: {
                    authorization: `Bearer ${unsignedToken({
                        sub: ANN,
                        email: 'ann@example.com',
                        name: 'Ann',
                        role: 'nobody-special',
                        zoneinfo: 'Asia/Dubai',
                    })}`,
                },
            },
        );
        const page = new URL(opened.headers.get('location')!, url);
        // As api.js sends it: JSON as text/plain, a simple request from the page's null origin.
        const post = (fn: string, body: unknown) =>
            fetch(new URL(`api/items/${fn}`, page), {
                method: 'POST',
                headers: { 'content-type': 'text/plain;charset=UTF-8', origin: 'null' },
                body: JSON.stringify(body),
            });

        const added = await post('add', { title: 'Milk' });
        expect(added.status).toBe(200);
        expect(added.headers.get('content-type')).toBe('application/json; charset=utf-8');
        expect(added.headers.get('access-control-allow-origin')).toBe('*');
        expect(added.headers.get('cache-control')).toBe('no-store');
        expect(await added.json()).toEqual({ n: 1 });
        expect(await (await post('add', { title: 'Eggs' })).json()).toEqual({ n: 2 });
        expect(existsSync(join(workspace, 'pages', 'todo', 'api', '.data', 'app.sqlite'))).toBe(
            true,
        );
        // The call runs as the token's user (time zone included), as a turn's commands do; a role
        // not known is dropped.
        expect(await (await post('who', {})).json()).toEqual({
            id: ANN,
            email: 'ann@example.com',
            name: 'Ann',
            role: null,
            source: 'local',
            time_zone: 'Asia/Dubai',
            picture: null,
            app_owner: null,
        });
        expect(await (await post('nope', { id: 3 })).json()).toEqual({ error: 'no item 3' });
        expect((await post('nope', { id: 3 })).status).toBe(404);
        const read = await fetch(new URL('api/items/nope?id=x', page));
        expect(read.status).toBe(400);
        expect(ran.find((c) => c.startsWith('cd '))).toMatch(
            /^cd '\/workspace\/pages\/todo\/api' && exec python3 -m zenera\.api/,
        );

        // The source is never sent; a name that is no function and no file is a 404.
        expect((await fetch(new URL('api/items.api.py', page))).status).toBe(404);
        expect((await post('_hidden', {})).status).toBe(404);
        expect((await post('../../index', {})).status).toBe(404);
        expect((await fetch(new URL('api/none/add', page), { method: 'POST' })).status).toBe(404);
        const big = await fetch(new URL('api/items/add', page), {
            method: 'POST',
            body: 'x'.repeat(1024 * 1024 + 1),
        });
        expect(big.status).toBe(413);

        // One sandbox kept for the thread's calls, closed when the server stops.
        const before = closes();
        await running!.server.stop(1000);
        running = undefined;
        expect(closes()).toBe(before + 1);
    });

    it("serves a page's files and calls to a host at /api/sessions/:tid/view/ (jwt)", async () => {
        if (spawnSync('python3', ['--version']).status !== 0) return;
        const { sandbox } = shellSandbox();
        const { url, serverRoot } = await start({ sandbox });
        const thread = randomUUID();
        await turn(url, thread);
        const app = join(serverRoot, 'users', ANN, 'sessions', thread, 'workspace', 'pages', 'p');
        mkdirSync(join(app, 'api'), { recursive: true });
        writeFileSync(join(app, 'index.html'), '<p>page</p>');
        writeFileSync(
            join(app, 'api', 'me.api.py'),
            'import zenera\ndef who(n: int = 0):\n    return {**zenera.identity()._asdict(), "n": n}\n',
        );
        const at = (rel: string) => `${url}/api/sessions/${thread}/view/workspace/pages/p/${rel}`;
        const claims = { email: 'ann@example.com', role: 'editor' };

        const page = await call(at('index.html'), { claims });
        expect(page.status).toBe(200);
        expect(page.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts/);
        expect(page.headers.get('x-zenera-call')).toBeNull();

        // A JSON body, as a host may pass it on: the parser after this route never sees it.
        const who = await call(at('api/me/who'), {
            method: 'POST',
            claims,
            headers: { 'content-type': 'application/json' },
            body: '{"n": 2}',
        });
        expect(who.status).toBe(200);
        expect(who.headers.get('x-zenera-call')).toBe('1');
        expect(await who.json()).toEqual({
            id: ANN,
            email: 'ann@example.com',
            name: null,
            role: 'editor',
            source: 'host',
            time_zone: null,
            picture: null,
            app_owner: null,
            n: 2,
        });
        // A call's own failure is marked too, so the host never asks again.
        const bad = await call(at('api/me/who?n=x'), { claims });
        expect(bad.status).toBe(400);
        expect(bad.headers.get('x-zenera-call')).toBe('1');
        // The source stays private; another user's thread is not there.
        expect((await call(at('api/me.api.py'), { claims })).status).toBe(404);
        expect((await call(at('api/me/who'), { method: 'POST', as: BOB, body: '{}' })).status).toBe(
            404,
        );
        // A token for another request is refused before anything runs.
        const wrong = await fetch(at('api/me/who'), {
            method: 'POST',
            headers: { authorization: `Bearer ${signed({ sub: ANN, req: 'GET /elsewhere' })}` },
        });
        expect(wrong.status).toBe(401);
        expect(wrong.headers.get('x-zenera-call')).toBeNull();
    });

    it("runs a shared app's calls on the owner's chat, each as its own caller (view-as)", async () => {
        if (spawnSync('python3', ['--version']).status !== 0) return;
        const { sandbox, closes } = shellSandbox();
        const { url, serverRoot } = await start({ sandbox });
        const thread = randomUUID();
        await turn(url, thread);
        const app = join(serverRoot, 'users', ANN, 'sessions', thread, 'workspace', 'pages', 'p');
        mkdirSync(join(app, 'api'), { recursive: true });
        writeFileSync(
            join(app, 'api', 'me.api.py'),
            'import zenera\ndef who():\n    me = zenera.identity()\n' +
                '    return {"id": me.id, "email": me.email, "app_owner": me.app_owner}\n',
        );
        const rel = `workspace/pages/p/api/me/who`;
        const as = (route: string, claims: object) =>
            call(`${url}/api/sessions/${thread}/${route}/${rel}`, { method: 'POST', claims });
        const bob = { uid: BOB, email: 'bob@example.com' };
        const opened = closes();

        // Bob, on Ann's chat, then Ann herself, then Bob again: one kept sandbox, each call
        // acting for its own caller.
        const first = await as('view-as', bob);
        expect(first.status).toBe(200);
        expect(await first.json()).toEqual({ id: BOB, email: 'bob@example.com', app_owner: ANN });
        expect(await (await as('view', { email: 'ann@example.com' })).json()).toEqual({
            id: ANN,
            email: 'ann@example.com',
            app_owner: null,
        });
        expect(await (await as('view-as', bob)).json()).toMatchObject({ id: BOB, app_owner: ANN });
        // The owner through the shared app is just the owner.
        expect(await (await as('view-as', { uid: ANN })).json()).toMatchObject({
            id: ANN,
            app_owner: null,
        });
        expect(closes()).toBe(opened);

        // A host's MCP script token goes to that call's command only.
        writeFileSync(
            join(app, 'api', 'env.api.py'),
            'import os\ndef token():\n    return os.environ.get("ZEN_MCP_SCRIPT_TOKEN")\n',
        );
        const previous = process.env.ZEN_MCP_BROKER_URL;
        process.env.ZEN_MCP_BROKER_URL = 'http://broker:3002';
        try {
            const token = (headers: Record<string, string> = {}) =>
                call(`${url}/api/sessions/${thread}/view/workspace/pages/p/api/env/token`, {
                    method: 'POST',
                    claims: {},
                    headers,
                }).then((r) => r.json());
            expect(await token({ 'x-zenera-mcp-script-token': 'a.b.c' })).toBe('a.b.c');
            expect(await token()).toBeNull();
        } finally {
            if (previous === undefined) delete process.env.ZEN_MCP_BROKER_URL;
            else process.env.ZEN_MCP_BROKER_URL = previous;
        }

        // The servers the page's Python names, for sharing it.
        writeFileSync(join(app, 'index.html'), '<p>app</p>');
        const named = (path: string) =>
            call(`${url}/api/sessions/${thread}/app-mcp?path=${encodeURIComponent(path)}`);
        const none = await named('/workspace/pages/p/index.html');
        expect(none.status).toBe(200);
        expect(await none.json()).toEqual({ servers: [], files: 2 });
        writeFileSync(
            join(app, 'api', 'gh.api.py'),
            'from zenera import mcp\nmcp.call("GitHub", "get_me")\n',
        );
        expect(await (await named('/workspace/pages/p/index.html')).json()).toMatchObject({
            servers: ['GitHub'],
        });
        expect((await named('/etc/passwd')).status).toBeGreaterThanOrEqual(400);

        // A visitor's token reaches nothing else of the owner's.
        expect((await as('view', bob)).status).toBe(403);
        const history = await call(`${url}/api/sessions/${thread}/history`, { claims: bob });
        expect(history.status).toBe(403);
        expect((await call(`${url}/api/sessions`, { claims: bob })).status).toBe(403);
        // And view-as needs a visitor.
        expect((await as('view-as', {})).status).toBe(403);
    });

    it('sends a file for viewing when a host asks with view=1', async () => {
        const { url, serverRoot } = await start();
        const thread = randomUUID();
        await turn(url, thread);
        const workspace = join(serverRoot, 'users', ANN, 'sessions', thread, 'workspace');
        writeFileSync(join(workspace, 'p.html'), '<p>hi</p>');
        const file = (q: string) =>
            call(`${url}/api/sessions/${thread}/files?path=%2Fworkspace%2Fp.html${q}`, {
                redirect: 'manual',
            });

        const plain = await file('');
        expect(plain.status).toBe(200);
        expect(plain.headers.get('content-disposition')).toMatch(/^attachment;/);
        const view = await file('&view=1');
        expect(view.status).toBe(200);
        expect(view.headers.get('content-disposition')).toMatch(/^inline;/);
        expect(view.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts/);
        expect(view.headers.get('access-control-allow-origin')).toBe('*');
        // Still the signed caller's own thread only.
        expect((await fetch(`${url}/api/sessions/${thread}/files?path=p.html&view=1`)).status).toBe(
            401,
        );
    });
});

describe('jwt', () => {
    const get = async (url: string, token?: string) =>
        (await fetch(url, token ? { headers: { authorization: `Bearer ${token}` } } : {})).status;

    it('takes a token signed for this project and this very request, and nothing else', async () => {
        const { url } = await start();
        const target = `/api/sessions/${randomUUID()}`;
        const req = `GET ${target}`;
        expect(await get(`${url}/healthz`)).toBe(200);
        expect(await get(`${url}${target}`)).toBe(401);
        expect(await get(`${url}${target}`, signed({ sub: ANN, req }))).toBe(200);
        // Another key, project, request, issuer or audience; too old; no user; not signed.
        const other = generateKeyPairSync('ed25519').privateKey;
        expect(await get(`${url}${target}`, signed({ sub: ANN, req }, other))).toBe(401);
        expect(await get(`${url}${target}`, signed({ sub: ANN, req, prj: 'p2' }))).toBe(403);
        expect(await get(`${url}${target}`, signed({ sub: ANN, req: 'GET /api/status' }))).toBe(
            401,
        );
        expect(await get(`${url}${target}`, signed({ sub: ANN, req, iss: 'evil' }))).toBe(401);
        expect(await get(`${url}${target}`, signed({ sub: ANN, req, aud: 'other' }))).toBe(401);
        const old = Math.floor(Date.now() / 1000) - 600;
        expect(
            await get(`${url}${target}`, signed({ sub: ANN, req, iat: old, exp: old + 60 })),
        ).toBe(401);
        expect(await get(`${url}${target}`, signed({ req }))).toBe(401);
        expect(await get(`${url}${target}`, unsignedToken({ sub: ANN, req, prj: PROJECT }))).toBe(
            401,
        );
    });

    it('holds a token to its thread when it names one', async () => {
        const { url } = await start();
        const thread = randomUUID();
        expect(
            (await call(`${url}/api/sessions/${thread}`, { claims: { thr: thread } })).status,
        ).toBe(200);
        expect(
            (await call(`${url}/api/sessions/${thread}`, { claims: { thr: randomUUID() } })).status,
        ).toBe(403);
    });

    it('turns any user id into one safe folder', () => {
        expect(userFolder('ann')).toBe('ann');
        expect(userFolder(BOB.toUpperCase())).toBe(BOB);
        for (const id of ['../x', 'a/b', '.hidden', 'x'.repeat(200), 'ann smith']) {
            expect(userFolder(id)).toMatch(/^u-[0-9a-f]{32}$/);
        }
    });

    it('refuses to start without the key its tokens are signed for', () => {
        expect(() =>
            createServer({
                projectId: PROJECT,
                projectDir,
                root: mkdtempSync(join(root, 'nokey-')),
                auth: { mode: 'jwt', publicKey: '', issuer: 'i', audience: 'a' },
            }),
        ).toThrow(/public key/);
    });
});

describe('insecure', () => {
    const chatPage = join(root, 'chat.html');
    const chatHtml = '<!doctype html><title>Test chat fixture</title>';
    writeFileSync(chatPage, chatHtml);

    it('serves only the configured chat file without a token; APIs still require one', async () => {
        const { url } = await start({ auth: { mode: 'insecure' }, chatPage });
        const response = await fetch(`${url}/chat`);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/html');
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.text()).toBe(chatHtml);
        expect((await fetch(`${url}/api/sessions`)).status).toBe(401);
        expect((await fetch(`${url}/chat.html`)).status).toBe(401);
        expect((await call(`${url}/chat/other-file`, { as: 'alice' })).status).toBe(404);
    });

    it('does not expose the chat page in secure mode, even when configured', async () => {
        const { url } = await start({ chatPage });
        expect((await fetch(`${url}/chat`)).status).toBe(401);
        expect((await call(`${url}/chat`, { as: 'alice' })).status).toBe(404);
    });

    it('does not expose a chat route without a configured page', async () => {
        const { url } = await start({ auth: { mode: 'insecure' } });
        expect((await fetch(`${url}/chat`)).status).toBe(401);
        expect((await call(`${url}/chat`, { as: 'alice' })).status).toBe(404);
    });

    it('reads a token without checking it, and still wants a user', async () => {
        const { url } = await start({ auth: { mode: 'insecure' } });
        const target = `${url}/api/sessions/${randomUUID()}`;
        const as = (token: string) =>
            fetch(target, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.status);
        expect(await as(unsignedToken({ sub: 'carol' }))).toBe(200);
        // Any signature, any key, any age, any request: only read.
        const other = generateKeyPairSync('ed25519').privateKey;
        expect(await as(signed({ sub: 'carol', req: 'GET /nowhere', exp: 1, iat: 0 }, other))).toBe(
            200,
        );
        expect(await as(unsignedToken({ role: 'owner' }))).toBe(401);
        expect(await as('not-a-token')).toBe(401);
    });

    it('listens on loopback only', async () => {
        const server = createServer({
            projectId: PROJECT,
            projectDir,
            root: mkdtempSync(join(root, 'insecure-')),
            auth: { mode: 'insecure' },
        });
        await expect(server.listen({ port: 0, host: '0.0.0.0' })).rejects.toThrow(/loopback/);
    });
});

describe('memory', () => {
    const seedDir = join(root, 'seed');

    async function seed(): Promise<void> {
        const store = await MemoryStore.open(seedDir);
        await store.commit();
        store.release();
        writeFileSync(join(seedDir, 'marker'), 'seed');
    }

    it('copies the seed once per user, the first time they need it, and never touches it', async () => {
        await seed();
        const { serverRoot } = await start({ memorySeed: seedDir });
        // SQLite's write-ahead files appear on any open, a read-only one included.
        const listing = () =>
            readdirSync(seedDir)
                .filter((n) => !/-(wal|shm)$/.test(n))
                .sort();
        const before = listing();
        const [a1, a2] = await Promise.all([userMemory('ann'), userMemory('ann')]);
        expect(a1).toBe(join(serverRoot, 'users', 'ann', 'memory'));
        expect(a2).toBe(a1);
        expect(isMemory(a1)).toBe(true);
        expect(JSON.parse(readFileSync(join(a1, SEED_FILE), 'utf8'))).toMatchObject({
            seed: seedDir,
        });
        const bob = await userMemory('bob');
        expect(bob).not.toBe(a1);
        expect(isMemory(bob)).toBe(true);
        // Ann's graph is hers: a change to it is not Bob's, nor the seed's.
        writeFileSync(join(a1, 'mine'), 'ann');
        expect(existsSync(join(bob, 'mine'))).toBe(false);
        expect(listing()).toEqual(before);
        expect(readFileSync(join(seedDir, 'marker'), 'utf8')).toBe('seed');
        expect(
            readdirSync(join(serverRoot, 'users', 'ann')).filter((n) => n.includes('.copy-')),
        ).toEqual([]);
    });

    it('leaves a user with nothing when there is no seed', async () => {
        const { serverRoot } = await start({ memorySeed: null });
        const dir = await userMemory('dan');
        expect(dir).toBe(join(serverRoot, 'users', 'dan', 'memory'));
        expect(existsSync(dir)).toBe(false);
    });

    it('refuses a seed in the old layout', async () => {
        const old = mkdtempSync(join(root, 'old-seed-'));
        writeFileSync(join(old, 'graph.json'), '{}');
        await start({ memorySeed: old });
        await expect(userMemory('eve')).rejects.toThrow(/version 1/);
    });
});

describe('the root', () => {
    it('is this project’s: another one, or a newer layout, is refused', () => {
        const dir = mkdtempSync(join(root, 'layout-'));
        expect(openLayout(dir, 'p', { create: false })).toBeUndefined();
        expect(existsSync(join(dir, 'server.json'))).toBe(false);
        const first = openLayout(dir, 'p')!;
        expect(openLayout(dir, 'p')!.createdAt).toBe(first.createdAt);
        expect(() => openLayout(dir, 'q')).toThrow(/project p/);
        writeFileSync(
            join(dir, 'server.json'),
            JSON.stringify({ version: LAYOUT_VERSION + 1, projectId: 'p' }),
        );
        expect(() => openLayout(dir, 'p')).toThrow(/newer server/);
    });
});

const bwrap = await probeBwrap();

describe.runIf(bwrap.ok)('with bwrap (Linux)', () => {
    it('runs the model’s command under bwrap, seeing no one’s chats and no token', async () => {
        process.env.ZEN_SERVER_LIVE_SECRET = 'leaked';
        try {
            const { url, serverRoot } = await start({ sandbox: 'bwrap', sandboxProvider: 'bwrap' });
            // Not under /tmp, which every command has its own of anyway.
            const visible = join(process.cwd(), `.zen-live-state-${randomUUID().slice(0, 8)}`);
            mkdirSync(visible);
            writeFileSync(join(visible, 'server.json'), '{}');
            running!.server.settings.hidden.push(visible);
            const port = new URL(url).port;
            script =
                'echo hello; env | grep -c ZEN_SERVER_LIVE_SECRET || true; ' +
                `test -e ${visible}/server.json && echo ROOT-SEEN; test -e ${serverRoot}/server.json && echo OWN-ROOT-SEEN; ` +
                `node -e "fetch('http://127.0.0.1:${port}/api/activity').then(r => console.log('server says', r.status))"; ` +
                'python3 -c "import zenera; print(\'lib\', zenera.identity().id)" 2>&1 || true; ' +
                "node -e \"console.log('nodelib', require('zenera').identity().id)\" 2>&1 || true";
            const { evs } = await turn(url, randomUUID());
            const text = textOf(evs);
            expect(text).toContain('hello');
            expect(text).toMatch(/hello\\n0/);
            expect(text).not.toContain('ROOT-SEEN');
            // The command reaches the port, and is refused: it can make no token.
            expect(text).toContain('server says 401');
            // The one shared library, from /opt/zenera/runtime, answers for the caller.
            expect(text).toContain(`nodelib ${ANN}`);
            rmSync(visible, { recursive: true, force: true });
        } finally {
            script = 'echo hello';
            delete process.env.ZEN_SERVER_LIVE_SECRET;
        }
    });
});

const podman = await runProcess('podman', ['info', '--format', '{{.Host.OS}}'], {
    timeoutMs: 30_000,
}).then(
    (r) => r.code === 0,
    () => false,
);

describe.runIf(podman)('with podman (as zen run)', () => {
    it('runs the model’s command in a container, with the shared library and nothing of the server’s', async () => {
        process.env.ZEN_SERVER_LIVE_SECRET = 'leaked';
        try {
            const { url } = await start({ sandbox: 'podman', sandboxProvider: 'podman' });
            script =
                'echo hello from podman; env | grep -c ZEN_SERVER_LIVE_SECRET || true; ' +
                'python3 -c "import zenera; print(\'lib\', zenera.identity().id)"';
            const { evs } = await turn(url, randomUUID());
            const text = textOf(evs);
            expect(
                text,
                JSON.stringify(evs.filter((e) => e.type === EventType.RUN_ERROR)),
            ).toContain('hello from podman');
            expect(text).toMatch(/podman\\n0/);
            expect(text).toContain(`lib ${ANN}`);
        } finally {
            script = 'echo hello';
            delete process.env.ZEN_SERVER_LIVE_SECRET;
        }
    }, 600_000);
});

describe('stopping', () => {
    it('refuses new runs once the server is stopping, and a new server takes them again', async () => {
        const first = await start();
        await stopAllRuns(10); // what stop() does before the listener is gone
        expect((await turn(first.url, randomUUID())).status).toBe(503);
        const again = await start();
        expect((await turn(again.url, randomUUID())).status).toBe(200);
    });
});

// --- user state: a store that keeps users elsewhere -----------------------------------------
// A durable store in memory: what it holds per user is a file map plus the newest lease
// generation it has seen, which is how a real one fences a copy that moved on.
interface FakeRemote {
    files: Map<string, Buffer>;
    generation: number;
}

function fakeStore(opts: { loadDelayMs?: number } = {}) {
    const remote = new Map<string, FakeRemote>();
    const calls: { op: string; user: string; generation?: number; reason?: string }[] = [];
    const memorySnapshots: boolean[] = [];
    const walk = (dir: string, base = dir, out = new Map<string, Buffer>()) => {
        if (!existsSync(dir)) return out;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            const rel = path.slice(base.length + 1);
            if (entry.isDirectory()) walk(path, base, out);
            else out.set(rel, readFileSync(path));
        }
        return out;
    };
    const store: UserStateStore = {
        name: 'fake',
        durable: true,
        async load(user) {
            calls.push({ op: 'load', user: user.id, generation: user.generation });
            if (opts.loadDelayMs) await new Promise((r) => setTimeout(r, opts.loadDelayMs));
            const held = remote.get(user.id);
            if (held && (user.generation ?? 0) < held.generation) {
                throw new StaleGenerationError('a newer lease holds this user');
            }
            for (const [rel, data] of held?.files ?? []) {
                mkdirSync(join(user.dir, rel, '..'), { recursive: true });
                writeFileSync(join(user.dir, rel), data);
            }
        },
        async checkpoint(user, reason, snapshot) {
            calls.push({ op: 'checkpoint', user: user.id, generation: user.generation, reason });
            const held = remote.get(user.id);
            if (held && (user.generation ?? 0) < held.generation) {
                throw new StaleGenerationError('a newer lease holds this user');
            }
            memorySnapshots.push(Boolean(snapshot.memoryDir && isMemory(snapshot.memoryDir)));
            const files = new Map<string, Buffer>();
            for (const [rel, data] of walk(user.dir)) {
                if (rel === USER_LAYOUT.marker || rel.startsWith(`${USER_LAYOUT.memory}/`))
                    continue;
                files.set(rel, data);
            }
            for (const [rel, data] of snapshot.memoryDir ? walk(snapshot.memoryDir) : []) {
                files.set(`${USER_LAYOUT.memory}/${rel}`, data);
            }
            remote.set(user.id, { files, generation: user.generation ?? 0 });
        },
        async release(user) {
            calls.push({ op: 'release', user: user.id, generation: user.generation });
        },
        async recover(users) {
            for (const user of users) calls.push({ op: 'recover', user: user.id });
        },
    };
    return { store, remote, calls, memorySnapshots };
}

const SYSTEM = 'zenera-app';

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
    for (let i = 0; i < 1000; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out waiting for ${what}`);
}

describe('user state', () => {
    it('loads a user before their first request, saves after a run, and moves them on release', async () => {
        const fake = fakeStore();
        const { url, serverRoot } = await start({ stateStore: fake.store, checkpointSeconds: 0 });
        const thread = randomUUID();
        expect((await turn(url, thread)).status).toBe(200);
        expect(fake.calls[0]).toEqual({ op: 'load', user: ANN, generation: undefined });
        await until(
            () => fake.calls.some((c) => c.op === 'checkpoint' && c.reason === 'run-end'),
            'the run-end checkpoint',
        );
        const saved = fake.remote.get(ANN)!.files;
        expect(saved.has(`sessions/${thread}/.data/state.json`)).toBe(true);
        expect([...saved.keys()].some((k) => k.endsWith(USER_LAYOUT.marker))).toBe(false);

        const users = await call(`${url}/api/admin/users`, { as: SYSTEM });
        expect(await users.json()).toMatchObject({
            store: 'fake',
            durable: true,
            users: [{ id: ANN, status: 'ready', activeRuns: 0, unsaved: false }],
        });

        const released = await call(`${url}/api/admin/users/${ANN}/release`, {
            method: 'POST',
            as: SYSTEM,
        });
        expect(await released.json()).toEqual({ result: 'released' });
        expect(fake.calls.filter((c) => c.op !== 'load').map((c) => c.reason ?? c.op)).toEqual([
            'run-end',
            'release',
            'release',
        ]);
        expect(existsSync(join(serverRoot, 'users', ANN))).toBe(false);

        // Back again: loaded from the store, the chat is all there.
        const listed = await (await call(`${url}/api/sessions`)).json();
        expect(listed.sessions.map((s: { id: string }) => s.id)).toEqual([thread]);
        expect(fake.calls.filter((c) => c.op === 'load')).toHaveLength(2);
        const history = await (await call(`${url}/api/sessions/${thread}`)).json();
        expect(history.events.some((e: AGUIEvent) => e.type === EventType.RUN_FINISHED)).toBe(true);
    });

    it('loads a user once, however many requests arrive at the same time, before any is answered', async () => {
        const fake = fakeStore({ loadDelayMs: 100 });
        const { url } = await start({ stateStore: fake.store, checkpointSeconds: 0 });
        const answers = await Promise.all(
            [1, 2, 3].map(() => call(`${url}/api/sessions`).then((r) => r.status)),
        );
        expect(answers).toEqual([200, 200, 200]);
        expect(fake.calls.filter((c) => c.op === 'load')).toHaveLength(1);
    });

    it('keeps the local store as it was: nothing loaded, saved or deleted', async () => {
        const { url, serverRoot } = await start({ checkpointSeconds: 0 });
        const thread = randomUUID();
        await turn(url, thread);
        const released = await call(`${url}/api/admin/users/${ANN}/release`, {
            method: 'POST',
            as: SYSTEM,
        });
        expect(await released.json()).toEqual({ result: 'released' });
        expect(existsSync(join(serverRoot, 'users', ANN, 'sessions', thread))).toBe(true);
        const status = await (await call(`${url}/api/status`)).json();
        expect(status.state).toMatchObject({ store: 'local', durable: false });
    });

    it('fences a lease that moved on: an older token is refused, a newer one reloads', async () => {
        const fake = fakeStore();
        const { url } = await start({ stateStore: fake.store, checkpointSeconds: 0 });
        expect((await call(`${url}/api/sessions`, { claims: { gen: 2 } })).status).toBe(200);
        const old = await call(`${url}/api/sessions`, { claims: { gen: 1 } });
        expect(old.status).toBe(409);
        expect(await old.json()).toMatchObject({ code: 'stale_lease' });
        expect((await call(`${url}/api/sessions`, { claims: { gen: 3 } })).status).toBe(200);
        expect(fake.calls.filter((c) => c.op === 'load').map((c) => c.generation)).toEqual([2, 3]);
        expect((await call(`${url}/api/sessions`, { claims: { gen: -1 } })).status).toBe(401);
    });

    it('drops its copy when the store says a newer lease saved the user elsewhere', async () => {
        const fake = fakeStore();
        const { url, serverRoot } = await start({ stateStore: fake.store, checkpointSeconds: 0 });
        const thread = randomUUID();
        await call(`${url}/api/sessions`, { claims: { gen: 1 } });
        // Another server took the user over and saved them as generation 2.
        fake.remote.set(ANN, { files: new Map(), generation: 2 });
        const res = await call(`${url}/api/sessions/${thread}/runs`, {
            method: 'POST',
            claims: { gen: 1 },
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'hi' }] }),
        });
        await res.text();
        await until(() => !existsSync(join(serverRoot, 'users', ANN)), 'the copy to be dropped');
        const users = await (await call(`${url}/api/admin/users`, { as: SYSTEM })).json();
        expect(users.users).toEqual([]);
        // Its remote state is the newer one's, untouched by this server.
        expect(fake.remote.get(ANN)).toEqual({ files: new Map(), generation: 2 });
    });

    it('refuses to release a user while their run goes on, and drains once runs end', async () => {
        const fake = fakeStore();
        const { url } = await start({ stateStore: fake.store, checkpointSeconds: 0 });
        script = 'sleep-ms 400';
        try {
            const pending = turn(url, randomUUID());
            await until(() => commands.includes('sleep-ms 400'), 'the slow command');
            const busy = await call(`${url}/api/admin/users/${ANN}/release`, {
                method: 'POST',
                as: SYSTEM,
            });
            expect(busy.status).toBe(409);
            expect(await busy.json()).toMatchObject({ code: 'busy' });
            const drained = await call(`${url}/api/admin/drain?timeout=10`, {
                method: 'POST',
                as: SYSTEM,
            });
            expect(await drained.json()).toEqual({ released: [ANN], failed: {} });
            expect((await pending).status).toBe(200);
            // Draining: nobody new.
            const late = await call(`${url}/api/sessions`, { as: BOB });
            expect(late.status).toBe(503);
            await call(`${url}/api/admin/undrain`, { method: 'POST', as: SYSTEM });
            expect((await call(`${url}/api/sessions`, { as: BOB })).status).toBe(200);
        } finally {
            script = 'echo hello';
            commands.length = 0;
        }
    });

    it('drains without waiting: no new runs, users released as their runs end', async () => {
        const fake = fakeStore();
        const { url } = await start({ stateStore: fake.store, checkpointSeconds: 0 });
        script = 'sleep-ms 400';
        try {
            const pending = turn(url, randomUUID());
            await until(() => commands.includes('sleep-ms 400'), 'the slow command');
            const drain = await call(`${url}/api/admin/drain?timeout=10&wait=0`, {
                method: 'POST',
                as: SYSTEM,
            });
            expect(await drain.json()).toEqual({ draining: true, users: 1 });
            // The same user, a new chat: refused while the server drains.
            const refused = await call(`${url}/api/sessions/${randomUUID()}/runs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'hi' }] }),
            });
            expect(refused.status).toBe(503);
            expect(refused.headers.get('retry-after')).toBe('5');
            const first = await pending;
            expect(first.evs.at(-1)?.type).toBe(EventType.RUN_FINISHED);
            const usersLeft = async () =>
                (await (await call(`${url}/api/admin/users`, { as: SYSTEM })).json()) as {
                    draining: boolean;
                    users: unknown[];
                };
            await until(async () => (await usersLeft()).users.length === 0, 'the release');
            expect((await usersLeft()).draining).toBe(true);
            await call(`${url}/api/admin/undrain`, { method: 'POST', as: SYSTEM });
            script = 'echo hello';
            expect((await turn(url, randomUUID())).status).toBe(200);
        } finally {
            script = 'echo hello';
            commands.length = 0;
        }
    });

    it('lets runs finish on stop within stopGraceSeconds, refusing new ones', async () => {
        const { url, server } = await start({ checkpointSeconds: 0, stopGraceSeconds: 10 });
        script = 'sleep-ms 400';
        try {
            const res = call(`${url}/api/sessions/${randomUUID()}/runs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'hi' }] }),
            });
            await until(() => commands.includes('sleep-ms 400'), 'the slow command');
            const stopped = server.stop(1000);
            running = undefined;
            await new Promise((r) => setTimeout(r, 50));
            const refused = await call(`${url}/api/sessions/${randomUUID()}/runs`, {
                method: 'POST',
                as: BOB,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'hi' }] }),
            });
            expect(refused.status).toBe(503);
            const evs = await events(await res);
            expect(evs.at(-1)?.type).toBe(EventType.RUN_FINISHED);
            await stopped;
        } finally {
            script = 'echo hello';
            commands.length = 0;
        }
    });

    it('interrupts runs on stop at once without stopGraceSeconds', async () => {
        const { url, server } = await start({ checkpointSeconds: 0 });
        script = 'sleep-ms 2000';
        try {
            const res = call(`${url}/api/sessions/${randomUUID()}/runs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'hi' }] }),
            });
            await until(() => commands.includes('sleep-ms 2000'), 'the slow command');
            const stopped = server.stop(1000);
            running = undefined;
            const evs = await events(await res).catch(() => [] as AGUIEvent[]);
            expect(evs.some((e) => e.type === EventType.RUN_FINISHED)).toBe(false);
            await stopped;
        } finally {
            script = 'echo hello';
            commands.length = 0;
        }
    });

    it('answers the admin routes for the host only', async () => {
        const { url } = await start({ checkpointSeconds: 0 });
        expect((await call(`${url}/api/admin/users`)).status).toBe(403);
        const scoped = await call(`${url}/api/admin/users`, {
            as: SYSTEM,
            claims: { thr: randomUUID() },
        });
        expect(scoped.status).toBe(403);
        expect((await call(`${url}/api/admin/users`, { as: SYSTEM })).status).toBe(200);
    });

    it('saves everyone on stop, and a restarted server recovers and saves the users it finds', async () => {
        const fake = fakeStore();
        const first = await start({ stateStore: fake.store, checkpointSeconds: 0 });
        const thread = randomUUID();
        await turn(first.url, thread, ANN);
        await turn(first.url, randomUUID(), BOB);
        await first.server.stop(1000);
        running = undefined;
        expect(
            fake.calls
                .filter((c) => c.reason === 'shutdown')
                .map((c) => c.user)
                .sort(),
        ).toEqual([ANN, BOB].sort());
        // The process restarts on the same disk (an emptyDir survives a container restart).
        fake.calls.length = 0;
        const again = await start({
            stateStore: fake.store,
            checkpointSeconds: 0,
            root: first.serverRoot,
        });
        await until(
            () => fake.calls.filter((c) => c.reason === 'recover').length === 2,
            'recovery checkpoints',
        );
        expect(
            fake.calls
                .filter((c) => c.op === 'recover')
                .map((c) => c.user)
                .sort(),
        ).toEqual([ANN, BOB].sort());
        // Known already: no load, the chat answers from what survived.
        const listed = await (await call(`${again.url}/api/sessions`)).json();
        expect(listed.sessions.map((s: { id: string }) => s.id)).toEqual([thread]);
        expect(fake.calls.some((c) => c.op === 'load')).toBe(false);
    });

    it('saves a consistent copy of the user’s memory with their files', async () => {
        const seedDir = mkdtempSync(join(root, 'state-seed-'));
        const seeded = await MemoryStore.open(seedDir);
        await seeded.commit();
        seeded.release();
        const fake = fakeStore();
        const { url } = await start({
            stateStore: fake.store,
            checkpointSeconds: 0,
            memorySeed: seedDir,
        });
        await call(`${url}/api/sessions`);
        await userMemory(ANN);
        await turn(url, randomUUID());
        await until(() => fake.memorySnapshots.length > 0, 'a checkpoint');
        expect(fake.memorySnapshots.at(-1)).toBe(true);
        const keys = [...fake.remote.get(ANN)!.files.keys()];
        expect(keys).toContain(`${USER_LAYOUT.memory}/memory.db`);
        expect(keys.some((k) => /\.checkpoints/.test(k))).toBe(false);
    });

    it('refuses new runs once a user is over their storage quota', async () => {
        const { url } = await start({ checkpointSeconds: 0, userDiskQuotaBytes: 1 });
        expect((await turn(url, randomUUID())).status).toBe(200);
        const over = await turn(url, randomUUID());
        expect(over.status).toBe(507);
    });
});

describe('a run plugin that keeps the memory', () => {
    // The same project, its agent remembering.
    const rememberingDir = join(root, 'remembering');
    mkdirSync(rememberingDir, { recursive: true });
    writeFileSync(
        join(rememberingDir, 'agents.yaml'),
        readFileSync(join(projectDir, 'agents.yaml'), 'utf8').replace(
            '      tools: [run_command]\n',
            '      tools: [run_command]\n      memory: true\n',
        ),
    );

    /** A host that keeps an empty memory and counts what it is asked. */
    function keeper() {
        const asked: string[] = [];
        const transport: MemoryTransport = {
            location: 'the host',
            snapshot: async () => {
                asked.push('snapshot');
                return { seq: 0, nodes: [], edges: [], vectors: [] };
            },
            changes: async () => {
                asked.push('changes');
                return { seq: 0, forgotten: [], nodes: [], edges: [], vectors: [] };
            },
            write: async () => ({ ok: true, seq: 1 }),
            putFile: async () => undefined,
            readFile: async () => undefined,
            dropFile: async () => undefined,
        };
        return { asked, transport };
    }

    it('remembers through the plugin given the run’s token, never in the user’s folder', async () => {
        const kept = keeper();
        const tokens: (string | null)[] = [];
        const { url, serverRoot } = await start({
            projectDir: rememberingDir,
            plugins: async ({ mcpToken }) => {
                tokens.push(mcpToken);
                return mcpToken ? [{ name: 'host', memory: () => kept.transport }] : [];
            },
        });
        const thread = randomUUID();
        const res = await call(`${url}/api/sessions/${thread}/runs`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-zenera-mcp-token': 'run-token' },
            body: JSON.stringify({ messages: [{ id: 'm1', role: 'user', content: 'say hello' }] }),
        });
        const evs = await events(res);
        expect(evs.at(-1)?.type).toBe(EventType.RUN_FINISHED);
        expect(tokens).toEqual(['run-token']);
        expect(kept.asked[0]).toBe('snapshot');
        expect(existsSync(join(serverRoot, 'users', ANN, 'memory'))).toBe(false);
    });

    it('keeps the user’s own graph when no plugin keeps the memory', async () => {
        const { url, serverRoot } = await start({ projectDir: rememberingDir });
        await turn(url, randomUUID());
        expect(existsSync(join(serverRoot, 'users', ANN, 'memory'))).toBe(true);
    });
});

describe('the run plugin', () => {
    it('is ZEN_RUN_PLUGIN, else the mcp.mjs that ZEN_PLUGINS names', () => {
        expect(
            runPluginPath({
                ZEN_RUN_PLUGIN: '/opt/p/zenera.mjs',
                ZEN_PLUGINS: '/opt/p/mcp.mjs',
            }),
        ).toBe('/opt/p/zenera.mjs');
        expect(runPluginPath({ ZEN_PLUGINS: '/opt/p/other.mjs, /opt/p/mcp.mjs' })).toBe(
            '/opt/p/mcp.mjs',
        );
        expect(runPluginPath({ ZEN_PLUGINS: '/opt/p/other.mjs' })).toBe('');
    });

    it('makes each run’s instance from `runPlugin`, or `mcpPlugin` in an older module', async () => {
        const dir = mkdtempSync(join(root, 'run-plugin-'));
        const made = (exported: string) => {
            const file = join(dir, `${exported}.mjs`);
            writeFileSync(
                file,
                `export function ${exported}(o) { return { name: '${exported}:' + o.token }; }\n`,
            );
            return file;
        };
        const fresh = envRunPlugins({
            ZEN_RUN_PLUGIN: made('runPlugin'),
            ZEN_MCP_BROKER_URL: 'http://broker',
        });
        expect((await fresh({ mcpToken: 't1' })).map((p) => p.name)).toEqual(['runPlugin:t1']);
        expect(await fresh({ mcpToken: null })).toEqual([]);
        const older = envRunPlugins({
            ZEN_RUN_PLUGIN: made('mcpPlugin'),
            ZEN_MCP_BROKER_URL: 'http://broker',
        });
        expect((await older({ mcpToken: 't2' })).map((p) => p.name)).toEqual(['mcpPlugin:t2']);
    });
});

describe('run acceptance (run.accept.v1)', () => {
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');

    function messageBody(
        runId: string,
        text: string,
        files: { id: string; name: string; body: string }[] = [],
    ) {
        const attachments = files.map((f, position) => ({
            position,
            uploadId: f.id,
            name: f.name,
            mimeType: 'text/plain',
            size: Buffer.byteLength(f.body),
            sha256: sha(f.body),
        }));
        return {
            runId,
            inputDigest: inputDigest({ kind: 'message', text, attachments }),
            attachments,
            messages: [
                {
                    id: 'm1',
                    role: 'user',
                    content: [
                        ...(text ? [{ type: 'text', text }] : []),
                        ...files.map((f) => ({
                            type: 'document',
                            source: { type: 'file', value: f.id, provider: 'zenera' },
                        })),
                    ],
                },
            ],
        };
    }

    const post = (url: string, thread: string, body: unknown, async = true, as = ANN) =>
        call(`${url}/api/sessions/${thread}/runs`, {
            method: 'POST',
            as,
            headers: {
                'content-type': 'application/json',
                ...(async ? { 'x-zenera-accept': 'async' } : {}),
            },
            body: JSON.stringify(body),
        });

    const status = async (url: string, thread: string, runId: string) => {
        const res = await call(`${url}/api/sessions/${thread}/runs/${runId}/status`);
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const ended = (url: string, thread: string, runId: string) =>
        until(
            async () =>
                ['finished', 'failed', 'suspended'].includes(
                    String((await status(url, thread, runId)).body.state),
                ) && !(await activity(url)),
            `run ${runId} to end`,
        );

    async function upload(url: string, thread: string, name: string, body: string) {
        const res = await call(
            `${url}/api/sessions/${thread}/uploads?name=${encodeURIComponent(name)}&type=text%2Fplain`,
            { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body },
        );
        expect(res.status).toBe(201);
        const up = (await res.json()) as { id: string; sha256: string };
        expect(up.sha256).toBe(sha(body));
        return { id: up.id, name, body };
    }

    it.each(['initial', 'resume', 'retry', 'upload failure'])(
        'transfers worker files through the broker on %s',
        async (mode) => {
            const { url } = await start({
                modelRetry: { windowMs: 1, initialMs: 100, maxMs: 100 },
                plugins: async () =>
                    mode === 'resume'
                        ? [
                              {
                                  name: 'wait',
                                  tools: () => [],
                                  modelError: () => ({
                                      reason: 'credit',
                                      data: { interruptId: 'credit-1' },
                                  }),
                              },
                          ]
                        : [],
            });
            const thread = randomUUID();
            const id = randomUUID();
            const outputId = randomUUID();
            const path = `inputs/item/${id}/data.txt`;
            const schema = {
                type: 'object',
                additionalProperties: false,
                properties: { answer: { type: 'string' } },
                required: ['answer'],
            };
            const contract = {
                version: 1 as const,
                itemId: 'item',
                attemptId: 'attempt',
                fresh: true,
                maxModelCalls: 3,
                maxRepairs: 1,
                allowSkip: false,
                schema,
                files: {
                    inputs: [{ id, name: 'data.txt', path }],
                    outputSchema: {
                        ...schema,
                        properties: {
                            answer: { type: 'file', accept: ['text/plain'], maxSize: 5 },
                        },
                    },
                },
            };
            const transfers: unknown[] = [];
            const broker = createHttpServer(async (req, res) => {
                const chunks: Buffer[] = [];
                for await (const c of req) chunks.push(c as Buffer);
                transfers.push([
                    req.method,
                    req.url,
                    req.headers.authorization,
                    Buffer.concat(chunks).toString(),
                ]);
                if (req.method === 'GET') res.end('hello');
                else if (mode === 'upload failure') {
                    res.writeHead(307, { location: '/unexpected' });
                    res.end('private broker details');
                } else {
                    res.writeHead(201);
                    res.end(JSON.stringify({ file_id: outputId }));
                }
            });
            broker.listen(0, '127.0.0.1');
            await once(broker, 'listening');
            vi.stubEnv(
                'ZEN_MCP_BROKER_URL',
                `http://127.0.0.1:${(broker.address() as AddressInfo).port}`,
            );
            const send = async (body: { runId: string }, token: string) => {
                const reply = await call(`${url}/api/sessions/${thread}/runs`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', 'x-zenera-mcp-token': token },
                    body: JSON.stringify(body),
                });
                const stream = await events(reply);
                await ended(url, thread, body.runId);
                return stream.at(-1)?.type;
            };
            try {
                const body = {
                    ...messageBody(randomUUID(), path),
                    contract,
                    inputDigest: inputDigest({
                        kind: 'message',
                        text: path,
                        attachments: [],
                        contract,
                    }),
                };
                const continuing = mode === 'resume' || mode === 'retry';
                if (continuing) modelDown = 1;
                let end = await send(body, 'initial-token');
                let runId = body.runId;
                if (continuing) {
                    expect(readFileSync(join(roots.at(-1)!, path), 'utf8')).toBe('hello');
                    writeFileSync(join(roots.at(-1)!, path), 'next');
                    const resume = [{ interruptId: 'credit-1', status: 'resolved' as const }];
                    runId = randomUUID();
                    const continuation =
                        mode === 'resume'
                            ? {
                                  runId,
                                  resume,
                                  inputDigest: inputDigest({ kind: 'resume', resume }),
                              }
                            : { runId, retry: true, inputDigest: inputDigest({ kind: 'retry' }) };
                    end = await send(continuation, 'next-token');
                }
                const final = (await status(url, thread, runId)).body;
                expect(transfers).toEqual([
                    ['GET', `/internal/channels/files/${id}`, 'Bearer initial-token', ''],
                    [
                        'PUT',
                        '/internal/channels/files?name=data.txt&type=text%2Fplain',
                        continuing ? 'Bearer next-token' : 'Bearer initial-token',
                        continuing ? 'next' : 'hello',
                    ],
                ]);
                expect(JSON.stringify(final)).not.toMatch(
                    /initial-token|next-token|private broker details/,
                );
                if (mode === 'upload failure') {
                    expect(end).toBe(EventType.RUN_ERROR);
                    expect(final.state).toBe('failed');
                    expect(final.outcome).toBeUndefined();
                } else {
                    expect(end).toBe(EventType.RUN_FINISHED);
                    expect(final).toMatchObject({
                        state: 'finished',
                        outcome: {
                            kind: 'result',
                            value: { answer: { $file: outputId } },
                            files: [outputId],
                        },
                    });
                }
            } finally {
                modelDown = 0;
                vi.unstubAllEnvs();
                broker.close();
            }
        },
    );

    it.each(['resume', 'retry'])(
        'binds a work contract to its digest and returns its validated outcome after %s',
        async (mode) => {
            const { url } = await start({
                modelRetry: { windowMs: 1, initialMs: 100, maxMs: 100 },
                plugins: async () =>
                    mode === 'resume'
                        ? [
                              {
                                  name: 'wait',
                                  tools: () => [],
                                  modelError: () => ({
                                      reason: 'credit',
                                      data: { interruptId: 'credit-1' },
                                  }),
                              },
                          ]
                        : [],
            });
            const thread = randomUUID();
            const contract = {
                version: 1 as const,
                itemId: 'item',
                attemptId: 'attempt',
                fresh: true,
                schema: {
                    type: 'object',
                    properties: { answer: { type: 'string' } },
                    required: ['answer'],
                    additionalProperties: false,
                },
                maxModelCalls: 3,
                maxRepairs: 1,
                allowSkip: false,
            };
            const text = 'work';
            const msg = messageBody(randomUUID(), text);
            expect((await post(url, thread, { ...msg, contract })).status).toBe(422);
            expect(
                (
                    await post(url, thread, {
                        ...msg,
                        contract: { ...contract, schema: { $ref: '#' } },
                    })
                ).status,
            ).toBe(400);
            const body = {
                ...msg,
                contract,
                inputDigest: inputDigest({ kind: 'message', text, attachments: [], contract }),
            };
            modelDown = 1;
            const first = await post(url, thread, body);
            expect(await first.json()).toMatchObject({ state: 'running', contract });
            await ended(url, thread, msg.runId);
            expect((await status(url, thread, msg.runId)).body).toMatchObject({
                state: mode === 'resume' ? 'suspended' : 'failed',
                contract,
            });
            expect((await post(url, thread, messageBody(randomUUID(), 'bypass'))).status).toBe(409);
            const resume = [{ interruptId: 'credit-1', status: 'resolved' as const }];
            const retry =
                mode === 'resume'
                    ? {
                          resume,
                          runId: randomUUID(),
                          inputDigest: inputDigest({ kind: 'resume', resume }),
                      }
                    : {
                          retry: true,
                          runId: randomUUID(),
                          inputDigest: inputDigest({ kind: 'retry' }),
                      };
            expect((await post(url, thread, { ...retry, contract })).status).toBe(400);
            expect(await (await post(url, thread, retry)).json()).toMatchObject({
                state: 'running',
                contract,
            });
            await ended(url, thread, retry.runId);
            const expected = {
                state: 'finished',
                contract,
                outcome: { kind: 'result', value: { answer: text } },
            };
            expect((await status(url, thread, retry.runId)).body).toMatchObject(expected);
            expect(await (await post(url, thread, retry)).json()).toMatchObject(expected);
        },
    );

    it('accepts a run once: a resend gets its status or its events, never a second run', async () => {
        const { url } = await start();
        const thread = randomUUID();
        const runId = randomUUID();
        commands.length = 0;
        const body = messageBody(runId, 'say hello');

        const first = await post(url, thread, body);
        expect(first.status).toBe(202);
        expect(await first.json()).toMatchObject({
            runId,
            state: 'running',
            inputDigest: body.inputDigest,
        });
        const again = await post(url, thread, body);
        expect(again.status).toBe(202);
        expect((await again.json()) as object).toMatchObject({ runId });
        await ended(url, thread, runId);
        expect((await status(url, thread, runId)).body).toMatchObject({
            state: 'finished',
            stopReason: 'final',
            error: null,
        });

        // Streamed instead: the recorded run, marked a replay; still one run.
        const replay = await post(url, thread, body, false);
        expect(replay.status).toBe(200);
        expect(replay.headers.get('x-zenera-replay')).toBe('1');
        expect(textOf(await events(replay))).toContain('hello');
        expect(commands).toHaveLength(1);
    });

    it('refuses another input under a used run id, a wrong digest, and an unknown run', async () => {
        const { url } = await start();
        const thread = randomUUID();
        const runId = randomUUID();
        expect((await post(url, thread, messageBody(runId, 'one'))).status).toBe(202);
        await ended(url, thread, runId);

        const other = await post(url, thread, messageBody(runId, 'two'));
        expect(other.status).toBe(409);
        expect(await other.json()).toMatchObject({ code: 'run_id_conflict' });

        const wrong = { ...messageBody(randomUUID(), 'three'), inputDigest: `sha256:${sha('x')}` };
        const refused = await post(url, thread, wrong);
        expect(refused.status).toBe(422);
        expect(await refused.json()).toMatchObject({ code: 'input_digest_mismatch' });

        const unknown = await status(url, thread, randomUUID());
        expect(unknown).toMatchObject({ status: 404, body: { code: 'unknown_run' } });
    });

    it('answers a busy chat with chat_busy', async () => {
        const { url } = await start();
        const thread = randomUUID();
        script = 'sleep 0.3 && echo slow';
        try {
            const runId = randomUUID();
            expect((await post(url, thread, messageBody(runId, 'slow'))).status).toBe(202);
            const busy = await post(url, thread, messageBody(randomUUID(), 'next'));
            expect(busy.status).toBe(409);
            expect(await busy.json()).toMatchObject({ code: 'chat_busy', runId });
            await ended(url, thread, runId);
        } finally {
            script = 'echo hello';
        }
    });

    it('places listed files in uploads/<runId>/ and keeps them placed for a resend', async () => {
        const { url, serverRoot } = await start();
        const thread = randomUUID();
        const runId = randomUUID();
        const a = await upload(url, thread, 'notes.txt', 'first');
        const b = await upload(url, thread, 'notes.txt', 'second');

        const mixed = messageBody(randomUUID(), 'Compare', [b, a]);
        mixed.messages[0].content.reverse();
        const disagree = await post(url, thread, mixed);
        expect(disagree.status).toBe(422);
        expect(await disagree.json()).toMatchObject({ code: 'attachment_mismatch' });

        const body = messageBody(runId, 'Compare', [a, b]);
        const res = await post(url, thread, body);
        expect(res.status).toBe(202);
        expect(await res.json()).toMatchObject({ attachments: { expected: 2, materialized: 2 } });
        await ended(url, thread, runId);
        const dir = join(
            serverRoot,
            'users',
            ANN,
            'sessions',
            thread,
            'workspace',
            'uploads',
            runId,
        );
        expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('first');
        expect(readFileSync(join(dir, 'notes (2).txt'), 'utf8')).toBe('second');
        expect(lastAsked).toContain(`/workspace/uploads/${runId}/notes (2).txt`);

        // The staged copies are gone, but the run was accepted: a resend is its status, not 410.
        const again = await post(url, thread, body);
        expect(again.status).toBe(202);
    });

    it('keeps the claim of a run whose file is gone, and takes it up once the file is staged again', async () => {
        const { url } = await start();
        const thread = randomUUID();
        const runId = randomUUID();
        commands.length = 0;
        const a = await upload(url, thread, 'report.txt', 'body');
        await call(`${url}/api/sessions/${thread}/uploads/${a.id}`, { method: 'DELETE' });

        const gone = await post(url, thread, messageBody(runId, '', [a]));
        expect(gone.status).toBe(410);
        expect(await gone.json()).toMatchObject({ code: 'upload_gone' });
        expect((await status(url, thread, runId)).body).toMatchObject({
            state: 'claimed',
            code: 'upload_gone',
        });

        const restaged = await upload(url, thread, 'report.txt', 'body');
        const res = await post(url, thread, messageBody(runId, '', [restaged]));
        expect(res.status).toBe(202);
        await ended(url, thread, runId);
        expect((await status(url, thread, runId)).body).toMatchObject({
            state: 'finished',
            code: null,
            attachments: { expected: 1, materialized: 1 },
        });
        expect(commands).toHaveLength(1);
    });

    it('saves the claim before answering, and another pod finds the run instead of running it again', async () => {
        const fake = fakeStore();
        const first = await start({ stateStore: fake.store, checkpointSeconds: 0 });
        const thread = randomUUID();
        const runId = randomUUID();
        commands.length = 0;
        const body = messageBody(runId, 'say hello');
        const res = await call(`${first.url}/api/sessions/${thread}/runs`, {
            method: 'POST',
            claims: { gen: 1 },
            headers: { 'content-type': 'application/json', 'x-zenera-accept': 'async' },
            body: JSON.stringify(body),
        });
        expect(res.status).toBe(202);
        const claim = fake.remote.get(ANN)!.files.get(`sessions/${thread}/agui/${runId}.json`);
        expect(JSON.parse(String(claim))).toMatchObject({
            runId,
            inputDigest: body.inputDigest,
            generation: 1,
        });
        await ended(first.url, thread, runId);
        await until(
            () => fake.calls.some((c) => c.op === 'checkpoint' && c.reason === 'run-end'),
            'the run-end checkpoint',
        );

        const second = await start({ stateStore: fake.store, checkpointSeconds: 0 });
        const asked = (path: string, init: RequestInit = {}) =>
            call(`${second.url}${path}`, { ...init, claims: { gen: 2 } });
        const found = await asked(`/api/sessions/${thread}/runs/${runId}/status`);
        expect(await found.json()).toMatchObject({ state: 'finished' });
        const resent = await asked(`/api/sessions/${thread}/runs`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-zenera-accept': 'async' },
            body: JSON.stringify(body),
        });
        expect(resent.status).toBe(202);
        expect(await resent.json()).toMatchObject({ state: 'finished' });
        expect(commands).toHaveLength(1);
    });

    it('reports its capabilities', async () => {
        const { url } = await start();
        const s = (await (await call(`${url}/api/status`)).json()) as { capabilities: string[] };
        expect(s.capabilities).toEqual(
            expect.arrayContaining(['run.accept.v1', 'run.status.v1', 'attachments.manifest.v1']),
        );
    });
});
