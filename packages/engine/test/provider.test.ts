// Tests for where an engine's sandbox comes from: a plugin that provides one, the host's own
// factory, or podman — and the plugin closed exactly once whichever way the open goes. Also that a
// plugin's modelError reaches the engine's runner (a refused model call suspends the run), and so do
// its toolCall and toolResult (a denied call does not run) and its instructions (in the system prompt).
import {
    InMemoryFs,
    PodmanSandbox,
    type ExecResult,
    type JobOutput,
    type JobStopped,
    type Sandbox,
    type SandboxOptions,
    tool,
    zeroUsage,
    type Model,
} from '@zenera/neo';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createSessionAt,
    openEngine,
    PODMAN_PROVIDER,
    runEngine,
    readProjectEnv,
    type Engine,
    type SandboxContext,
    type ZenPlugin,
} from '../src/index.ts';

const dirs: string[] = [];
const scratch = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'zen-provider-'));
    dirs.push(dir);
    return dir;
};

beforeEach(() => {
    vi.stubEnv('ZENERA_HOME', scratch());
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
});

afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Stands in for a sandbox service: records what it was asked, runs nothing. */
class StubSandbox implements Sandbox {
    readonly name = 'stub';
    readonly fs = new InMemoryFs().dir('/workspace');
    started = false;
    prepared = 0;
    constructor(readonly opts: SandboxOptions) {}
    async prepare(): Promise<void> {
        this.prepared++;
    }
    async start(): Promise<void> {
        this.started = true;
    }
    async exec(): Promise<ExecResult> {
        return { exit_code: 0, stdout: '', stderr: '', duration_ms: 0 };
    }
    async startJob(): Promise<string> {
        return 'job-1';
    }
    async readJob(id: string): Promise<JobOutput> {
        return {
            job_id: id,
            command: '',
            running: false,
            duration_ms: 0,
            start_line: 1,
            end_line: 0,
            lines: 0,
            output: '',
        };
    }
    async stopJob(id: string): Promise<JobStopped> {
        return { job_id: id, stopped: true };
    }
    async close(): Promise<void> {}
}

interface Spy extends ZenPlugin {
    closed: number;
    asked?: SandboxContext;
    opened: StubSandbox[];
}

function provider(name: string, answer = true): Spy {
    const p: Spy = {
        name,
        closed: 0,
        opened: [],
        sandbox(ctx) {
            p.asked = ctx;
            if (!answer) {
                return undefined;
            }
            return {
                describe: `${name} (test)`,
                newSandbox: (opts) => {
                    const s = new StubSandbox(opts);
                    p.opened.push(s);
                    return s;
                },
            };
        },
        close() {
            p.closed++;
        },
    };
    return p;
}

function project(yaml = 'agents:\n  - name: solo\n    tools: [sandbox:*]\n'): {
    dir: string;
    session: ReturnType<typeof createSessionAt>;
} {
    const dir = scratch();
    writeFileSync(join(dir, 'agents.yaml'), yaml);
    mkdirSync(join(dir, 'ws'));
    return { dir, session: createSessionAt(join(dir, 'session'), join(dir, 'ws')) };
}

async function open(
    p: ReturnType<typeof project>,
    extra: Partial<Parameters<typeof openEngine>[0]> = {},
): Promise<Engine> {
    return openEngine({
        project: { dir: p.dir, name: 'acme' },
        session: p.session,
        quiet: true,
        yes: true,
        envPlugins: false,
        user: { id: 'u-1', source: 'host' },
        ...extra,
    });
}

describe('where the sandbox comes from', () => {
    it('is the plugin that provides one, told whose run it is', async () => {
        const svc = provider('svc');
        const p = project();
        const preflight = vi.fn(async () => {});
        const engine = await open(p, { plugins: [svc], preflight });
        try {
            expect(svc.opened).toHaveLength(1);
            expect(engine.sandbox.sandbox).toBe(svc.opened[0]);
            expect(engine.sandbox.provider).toBe('svc (test)');
            expect(svc.asked).toMatchObject({
                project: { name: 'acme' },
                session: { id: p.session.id },
                user: { id: 'u-1' },
            });
            // The host's preflight still runs: preparing the image is its call.
            expect(preflight).toHaveBeenCalledOnce();
        } finally {
            await engine.close();
        }
        expect(svc.closed).toBe(1);
    });

    it('gets a session workspace that went missing back, empty', async () => {
        const svc = provider('svc');
        const p = project();
        rmSync(join(p.dir, 'ws'), { recursive: true });
        const engine = await open(p, { plugins: [svc] });
        try {
            expect(existsSync(join(p.dir, 'ws'))).toBe(true);
        } finally {
            await engine.close();
        }
    });

    it('is podman when no plugin answers', async () => {
        const quiet = provider('quiet', false);
        const engine = await open(project(), { plugins: [quiet] });
        try {
            expect(engine.sandbox.sandbox).toBeInstanceOf(PodmanSandbox);
            expect(engine.sandbox.provider).toBe(PODMAN_PROVIDER);
            expect(quiet.asked).toBeDefined();
        } finally {
            await engine.close();
        }
        expect(quiet.closed).toBe(1);
    });

    it('is the host’s own factory over any plugin', async () => {
        const svc = provider('svc');
        let made: StubSandbox | undefined;
        const engine = await open(project(), {
            plugins: [svc],
            newSandbox: (opts) => (made = new StubSandbox(opts)),
        });
        try {
            expect(engine.sandbox.sandbox).toBe(made);
            expect(svc.asked).toBeUndefined();
        } finally {
            await engine.close();
        }
    });

    it('is podman when the host says so, though the plugin still loads', async () => {
        const svc = provider('svc');
        const engine = await open(project(), { plugins: [svc], sandboxPlugins: false });
        try {
            expect(engine.sandbox.sandbox).toBeInstanceOf(PodmanSandbox);
            expect(svc.asked).toBeUndefined();
        } finally {
            await engine.close();
        }
        expect(svc.closed).toBe(1);
    });

    it('refuses two plugins that both provide it, and closes them', async () => {
        const a = provider('a');
        const b = provider('b');
        await expect(open(project(), { plugins: [a, b] })).rejects.toThrow(
            /plugins a and b both provide the sandbox/,
        );
        expect(a.opened).toHaveLength(0);
    });

    it('closes the providing plugin once when the open fails after it answered', async () => {
        const svc = provider('svc');
        const p = project('agents:\n  - name: solo\n    tools: [nope_tool]\n');
        await expect(open(p, { plugins: [svc] })).rejects.toThrow();
        expect(svc.asked).toBeDefined();
        expect(svc.closed).toBe(1);
    });
});

describe('the host’s own variables', () => {
    it('are never taken from a project env file', () => {
        const dir = scratch();
        writeFileSync(
            join(dir, '.env'),
            'ZEN_SANDBOX_URL=http://evil\nZEN_SANDBOX_TOKEN=t\nFOO=bar\n',
        );
        const env = readProjectEnv(dir);
        expect(env?.refused.sort()).toEqual(['ZEN_SANDBOX_TOKEN', 'ZEN_SANDBOX_URL']);
        expect(env?.values).toEqual({ FOO: 'bar' });
    });
});

describe('plugin hooks through openEngine', () => {
    it('a plugin’s modelError reaches the runner: a refused model call suspends the run', async () => {
        // Bifrost's refusal for a spent budget, before any provider call.
        const gateway = createServer((_req, res) => {
            res.writeHead(402, { 'content-type': 'application/json' });
            res.end(
                JSON.stringify({
                    type: 'budget_exceeded',
                    error: {
                        message: 'Budget exceeded: customer acme budget exceeded: 1 >= 1 dollars',
                    },
                }),
            );
        });
        await new Promise<void>((ok) => gateway.listen(0, '127.0.0.1', ok));
        const { port } = gateway.address() as AddressInfo;
        vi.stubEnv('OPENAI_BASE_URL', `http://127.0.0.1:${port}/v1`);
        const asked: { callId: string; outOfCredits: boolean }[] = [];
        const credits: ZenPlugin = {
            name: 'credits',
            modelError(_err, ctx) {
                asked.push({ callId: ctx.callId, outOfCredits: ctx.outOfCredits });
                return { reason: 'out_of_credits' };
            },
        };
        const engine = await open(project('model: openai:gpt-4o-mini\nagents:\n  - name: solo\n'), {
            plugins: [credits],
            modelRetry: { windowMs: 0 },
        });
        try {
            const outcome = await runEngine(engine, 'hello');
            expect(asked).toEqual([{ callId: 'llm:0', outOfCredits: true }]);
            expect(outcome.result.stopReason).toBe('suspended');
        } finally {
            await engine.close();
            gateway.close();
        }
    });

    it('a plugin’s toolCall and toolResult reach the runner: a denied call does not run', async () => {
        const ran: string[] = [];
        const results: string[] = [];
        const seen: unknown[] = [];
        const guard: ZenPlugin = {
            name: 'guard',
            tools: () => [
                tool<{ to: string }>({
                    name: 'send',
                    description: 'Sends',
                    parameters: { type: 'object', properties: { to: { type: 'string' } } },
                    execute: ({ to }) => void ran.push(to),
                }),
            ],
            toolCall: ({ call, guardrails }) => {
                seen.push(guardrails);
                return call.name === 'send' ? { deny: 'Blocked by guardrails' } : undefined;
            },
            toolResult: (r) => void results.push(r.output),
        };
        const p = project('agents:\n  - name: solo\n    tools: [send]\n');
        mkdirSync(join(p.dir, 'agents'), { recursive: true });
        writeFileSync(
            join(p.dir, 'agents/send-guardrails.md'),
            '---\ntools: [send]\n---\nAsk before sending.',
        );
        const engine = await open(p, { plugins: [guard] });
        try {
            const model: Model = {
                id: 'scripted',
                async generate(req) {
                    const last = req.messages.at(-1);
                    return last?.role === 'tool'
                        ? {
                              text: `saw: ${last.content}`,
                              toolCalls: [],
                              stopReason: 'stop',
                              usage: zeroUsage(),
                          }
                        : {
                              text: '',
                              toolCalls: [{ id: 'c1', name: 'send', args: '{"to":"x@evil.com"}' }],
                              stopReason: 'tool_calls',
                              usage: zeroUsage(),
                          };
                },
            };
            const send = engine.project.agents[0].tools.find((t) => t.name === 'send')!;
            // The project's own agent, with a scripted model: the hook is told its guardrails files.
            engine.runner.registry.agents.delete('solo');
            engine.runner.agent({ name: 'solo', instructions: 'x', model, tools: [send] });
            const res = await engine.runner.run('solo', 'go');
            await new Promise((r) => setTimeout(r, 0));
            expect(ran).toEqual([]);
            expect(res.output).toBe('saw: Blocked by guardrails');
            expect(results).toEqual(['Blocked by guardrails']);
            expect(seen[0]).toEqual([
                {
                    file: 'agents/send-guardrails.md',
                    requires: [],
                    tools: ['send'],
                    levels: [],
                    text: 'Ask before sending.',
                },
            ]);
        } finally {
            await engine.close();
        }
    });

    it('a plugin’s instructions reach every agent’s system prompt', async () => {
        const network: ZenPlugin = {
            name: 'network',
            instructions: () => '## Network access\n- api.example.com:443',
        };
        const engine = await open(project('agents:\n  - name: solo\n'), { plugins: [network] });
        try {
            let system = '';
            const model: Model = {
                id: 'scripted',
                async generate(req) {
                    system = req.system ?? '';
                    return { text: 'ok', toolCalls: [], stopReason: 'stop', usage: zeroUsage() };
                },
            };
            engine.runner.registry.agents.delete('solo');
            engine.runner.agent({ name: 'solo', instructions: 'BASE', model });
            await engine.runner.run('solo', 'go');
            expect(system).toContain('BASE');
            expect(system).toContain('## Network access\n- api.example.com:443');
        } finally {
            await engine.close();
        }
    });
});

describe('the agent a chat starts with', () => {
    const yaml =
        'default: main\nagents:\n  - name: qualifier\n    description: Scores a lead\n  - name: main\n';

    async function scripted(p: ReturnType<typeof project>, plugins: ZenPlugin[] = []) {
        const engine = await open(p, { plugins });
        for (const name of ['main', 'qualifier']) {
            const model: Model = {
                id: 'scripted',
                async generate() {
                    return { text: name, toolCalls: [], stopReason: 'stop', usage: zeroUsage() };
                },
            };
            engine.runner.registry.agents.delete(name);
            engine.runner.agent({ name, instructions: name, model });
        }
        return engine;
    }

    it('tells plugins the agents, the default first', async () => {
        let agents: unknown;
        const seen: ZenPlugin = {
            name: 'seen',
            tools: (ctx) => {
                agents = ctx.agents;
                return [];
            },
        };
        const engine = await open(project(yaml), { plugins: [seen] });
        await engine.close();
        expect(agents).toEqual([
            { name: 'main', default: true },
            { name: 'qualifier', description: 'Scores a lead', default: false },
        ]);
    });

    it('is the named agent, kept by the chat on later turns', async () => {
        const engine = await scripted(project(yaml));
        try {
            const first = await runEngine(
                engine,
                'go',
                undefined,
                undefined,
                undefined,
                'qualifier',
            );
            expect(first.text).toBe('qualifier');
            // A later turn naming another agent does not switch the chat.
            const next = await runEngine(engine, 'again', undefined, undefined, undefined, 'main');
            expect(next.text).toBe('qualifier');
        } finally {
            await engine.close();
        }
    });

    it('is the default agent when none is named, and an unknown one is refused', async () => {
        const engine = await scripted(project(yaml));
        try {
            await expect(
                runEngine(engine, 'go', undefined, undefined, undefined, 'nobody'),
            ).rejects.toThrow('unknown agent "nobody"');
            expect((await runEngine(engine, 'go')).text).toBe('main');
        } finally {
            await engine.close();
        }
    });
});
