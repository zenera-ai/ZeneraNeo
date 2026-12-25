/** @zenera/neo runner integration tests for Vitest. RuleModel scripts tool and model
 * suspensions; setup constructs a runner and persist round-trips its checkpoints. */
// Tests for suspending a run on a tool call and resuming it (runner.ts, kernel.ts, types.ts suspend):
// a run stops `suspended` with the call pending and saved in `state.suspended`; resume re-runs the
// call, hands it an answer, or cancels it; a new message cancels what is still suspended; a state
// survives JSON round-trips; fork branches cannot suspend. Also suspending at a model call through
// `onModelError` (`site: 'llm'`): resume makes the call again, cancel ends the run, a new message
// releases it, and nothing suspends once the answer started streaming or inside a fork branch.
// A refused auto-recall embedding before the call suspends at that call too, and recalls again.
// A run that stopped part-way (a crash mid-call, `stoppedMidRun`) continues from its saved step:
// the cut-off call gets an `interrupted` error result instead of running twice.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseContract, type OutputContract } from '../src/contract.ts';
import type { Embedder } from '../src/embedding.ts';
import { isOutOfCredits, ProviderError } from '../src/failure.ts';
import { MemoryIndex } from '../src/memory/index.ts';
import { MemoryStore } from '../src/memory/store.ts';
import type { Model, ModelRequest, ModelResponse } from '../src/model.ts';
import { AgentRunner, INTERRUPTED_MESSAGE, SUPERSEDED_MESSAGE } from '../src/runner.ts';
import { assertState, stoppedMidRun, type AgentState } from '../src/state.ts';
import { suspend, tool, zeroUsage, type ToolCall } from '../src/types.ts';

type Rule = (req: ModelRequest) => ModelResponse | undefined;

class RuleModel implements Model {
    readonly id = 'scripted';
    calls = 0;
    readonly #rules: Rule[];
    constructor(...rules: Rule[]) {
        this.#rules = rules;
    }
    async generate(req: ModelRequest): Promise<ModelResponse> {
        this.calls++;
        for (const rule of this.#rules) {
            const res = rule(req);
            if (res) return { usage: zeroUsage(), ...res };
        }
        throw new Error('no rule matched');
    }
}

let seq = 0;
const call = (name: string, args: unknown = {}): ModelResponse => ({
    text: '',
    toolCalls: [{ id: `c${++seq}`, name, args: JSON.stringify(args) } satisfies ToolCall],
    stopReason: 'tool_calls',
});
const say = (text: string): ModelResponse => ({ text, toolCalls: [], stopReason: 'stop' });
const toolMessage = (req: ModelRequest, name: string) =>
    [...req.messages].reverse().find((m) => m.role === 'tool' && m.name === name);
const lastUser = (req: ModelRequest) =>
    [...req.messages]
        .reverse()
        .find((m) => m.role === 'user')
        ?.content.map((p) => (p.type === 'text' ? p.text : ''))
        .join('');

/** A tool that needs a person until `connected` is true. */
function setup() {
    const world = { connected: false, runs: 0 };
    const github = tool<Record<string, never>>({
        name: 'github',
        description: 'Reads GitHub',
        parameters: { type: 'object', properties: {} },
        execute: () => {
            world.runs++;
            return world.connected
                ? { login: 'octocat' }
                : suspend({
                      reason: 'mcp_auth',
                      message: 'Connect GitHub',
                      data: { server: 'github' },
                  });
        },
    });
    const model = new RuleModel(
        (req) => {
            const last = req.messages.at(-1);
            return last?.role === 'tool' && last.name === 'github'
                ? say(`tool said: ${last.content}`)
                : undefined;
        },
        (req) => (lastUser(req)?.includes('github') ? call('github') : undefined),
        (req) => say(`you said: ${lastUser(req)}`),
    );
    const runner = new AgentRunner({ model });
    runner.agent({ name: 'main', instructions: 'MAIN', tools: [github] });
    return { world, runner, model };
}

/** As a host persists and reloads it. */
const persist = (state: AgentState) => assertState(JSON.parse(JSON.stringify(state)));

describe('portable work items', () => {
    const contract: OutputContract = {
        version: 1,
        itemId: 'one',
        attemptId: 'a',
        fresh: true,
        maxModelCalls: 4,
        maxRepairs: 2,
        allowSkip: false,
        schema: {
            type: 'object',
            additionalProperties: false,
            required: ['scores'],
            properties: { scores: { type: 'array', items: { type: 'integer' } } },
        },
    };
    const good = { kind: 'result', value: { scores: [2, 3] } };
    const skip = { kind: 'skip', reason: 'irrelevant' };

    it('binds file paths and nested typed leaves to the compiled contract', () => {
        const id = 'aeacdbeb-e6a3-40b9-b7f9-da100139852c';
        const input = { id, name: '..my file.txt', path: `inputs/one/${id}/my_file.txt` };
        const typed = (items: object) => ({
            ...contract.schema,
            properties: { scores: { type: 'array', items } },
        });
        const files = {
            inputs: [input],
            outputSchema: typed({ type: 'file', accept: ['text/plain'], maxSize: 256 }),
        };
        const valid = { ...contract, schema: typed({ type: 'string' }), files };
        expect(parseContract(valid)).toEqual(valid);
        expect(() => parseContract({ ...contract, files })).toThrow();
        for (const invalid of [
            { inputs: [{ ...input, path: `inputs/one/${id}/different` }] },
            { inputs: [{ ...input, path: '../escape' }] },
            { inputs: [input, input] },
            { inputs: [{ ...input, url: 'https://example.com' }] },
            { outputSchema: typed({ type: 'file', maxSize: 21 * 1024 * 1024 }) },
            { outputSchema: typed({ type: 'file', accept: ['not a MIME type'] }) },
        ]) {
            expect(() => parseContract({ ...valid, files: invalid })).toThrow();
        }
    });

    it('repairs prose and invalid nested output across a suspended call and archives fresh context', async () => {
        const requests: ModelRequest[] = [];
        const replies = [
            say('old prose'),
            call('ask'),
            call('final_output', { kind: 'result', value: { scores: [1.1] } }),
            call('final_output', good),
            call('final_output', skip),
            call('final_output', good),
        ];
        const model = new RuleModel((req) => {
            requests.push(req);
            return replies.shift();
        });
        const runner = new AgentRunner({ model });
        runner.agent({
            name: 'main',
            instructions: 'MAIN',
            tools: [
                tool({
                    name: 'ask',
                    description: 'Get input',
                    parameters: { type: 'object' },
                    execute: () => suspend({ reason: 'human', message: 'answer me' }),
                }),
            ],
        });
        const first = await runner.run('main', 'private item', { contract });
        expect(first.stopReason).toBe('suspended');
        expect(first.state.work).toEqual({ repairs: 1, modelCalls: 2 });
        const state = persist(first.state);
        await expect(runner.send(state, 'bypass').final()).rejects.toThrow(/contract/);
        await expect(runner.send(state, 'replace', { contract }).final()).rejects.toThrow(
            /contract/,
        );
        await expect(runner.resume(state, { contract }).final()).rejects.toThrow(/replace/);
        const bad = persist(state);
        bad.spec.contract!.schema = { type: 'boolean' };
        await expect(runner.resume(bad).final()).rejects.toThrow(/mismatch/);
        const second = await runner.resume(state, {
            answers: { [state.pendingToolCalls[0]]: { status: 'resolved', payload: 'yes' } },
        });
        expect(second.state.work).toEqual({ repairs: 2, modelCalls: 4, outcome: good });
        expect(JSON.stringify(requests[3].messages)).toContain('private item');
        const third = await runner.send(persist(second.state), 'next', {
            contract: { ...contract, itemId: 'two', allowSkip: true },
        });
        expect(third.state.work).toEqual({ repairs: 0, modelCalls: 1, outcome: skip });
        expect(requests[4].system).toContain('MAIN');
        expect(JSON.stringify(requests[4].messages)).not.toContain('private item');
        expect(third.state.trajectory.slice(0, second.state.trajectory.length)).toEqual(
            persist(second.state).trajectory,
        );
        await runner.send(third.state, 'last', {
            contract: { ...contract, itemId: 'three', fresh: false },
        });
        expect(JSON.stringify(requests[5].messages)).toContain('next');
        expect(JSON.stringify(requests[5].messages)).not.toContain('private item');
    });

    it('bounds repairs for forbidden skips, unknown fields and duplicate outcomes', async () => {
        const replies = [
            call('final_output', skip),
            call('final_output', { kind: 'result', value: { scores: [], other: true } }),
            {
                text: '',
                toolCalls: [
                    ...call('final_output', good).toolCalls,
                    ...call('final_output', good).toolCalls,
                ],
            },
        ];
        const model = new RuleModel(() => replies.shift());
        const runner = new AgentRunner({ model });
        runner.agent({ name: 'main', instructions: 'MAIN' });
        const result = await runner.run('main', 'item', { contract });
        expect(result.stopReason).toBe('failed');
        expect(result.state.error).toMatch(/repair budget/);
        expect(result.state.work?.outcome).toBeUndefined();
        expect(model.calls).toBe(3);
    });

    it('bounds non-final calls independently of repairs', async () => {
        const model = new RuleModel(() => call('unknown'));
        const runner = new AgentRunner({ model });
        runner.agent({ name: 'main', instructions: 'MAIN' });
        const result = await runner.run('main', 'item', {
            contract: { ...contract, maxModelCalls: 2 },
        });
        expect(result.stopReason).toBe('failed');
        expect(result.state.error).toMatch(/model-call budget/);
        expect(model.calls).toBe(2);
    });

    it('rejects unsupported and unbounded schemas', () => {
        for (const schema of [
            { type: 'string', pattern: 'a' },
            { type: 'array', items: { $ref: '#' } },
            { ...contract.schema, required: ['missing'] },
            { ...contract.schema, additionalProperties: true },
            { ...contract.schema, properties: { constructor: { type: 'number' } } },
            Array.from({ length: 9 }).reduce<object>((items) => ({ type: 'array', items }), {
                type: 'number',
            }),
        ])
            expect(() => parseContract({ ...contract, schema })).toThrow(/schema/);
    });
});

describe('suspend and resume', () => {
    it('stops suspended with the call pending and the pause described', async () => {
        const { runner, world } = setup();
        const seen: string[] = [];
        const stream = runner.run('main', 'show my github');
        for await (const e of stream) seen.push(e.type);
        const res = await stream.final();

        expect(res.stopReason).toBe('suspended');
        expect(world.runs).toBe(1);
        expect(res.state.phase).toBe('awaiting_tools');
        expect(res.state.pendingToolCalls).toHaveLength(1);
        expect(res.state.suspended).toEqual([
            expect.objectContaining({
                callId: res.state.pendingToolCalls[0],
                name: 'github',
                reason: 'mcp_auth',
                message: 'Connect GitHub',
                data: { server: 'github' },
            }),
        ]);
        expect(typeof res.state.suspended![0].at).toBe('string');
        expect(seen).toContain('before_tool_call');
        expect(seen).not.toContain('after_tool_call');
        expect(seen.at(-1)).toBe('run_finished');
        expect(res.state.trajectory.some((n) => n.type === 'tool_result')).toBe(false);
    });

    it('resolved + rerun runs the call again, and the run finishes', async () => {
        const { runner, world } = setup();
        const paused = persist((await runner.run('main', 'show my github')).state);
        const callId = paused.suspended![0].callId;

        world.connected = true;
        const res = await runner.resume(paused, {
            answers: { [callId]: { status: 'resolved', rerun: true } },
        });
        expect(res.stopReason).toBe('final');
        expect(world.runs).toBe(2);
        expect(res.output).toBe('tool said: {"login":"octocat"}');
        expect(res.state.suspended).toBeUndefined();
        expect(res.state.pendingToolCalls).toEqual([]);
    });

    it('resolved + payload makes the answer the call’s result, without running it', async () => {
        const { runner, world } = setup();
        const paused = (await runner.run('main', 'show my github')).state;
        const callId = paused.suspended![0].callId;
        const res = await runner.resume(paused, {
            answers: { [callId]: { status: 'resolved', payload: { login: 'from-a-person' } } },
        });
        expect(world.runs).toBe(1);
        expect(res.output).toBe('tool said: {"login":"from-a-person"}');
    });

    it('cancelled gives the call an error result and the agent continues', async () => {
        const { runner, world } = setup();
        const paused = (await runner.run('main', 'show my github')).state;
        const callId = paused.suspended![0].callId;
        const res = await runner.resume(paused, {
            answers: {
                [callId]: { status: 'cancelled', message: 'the user chose not to connect' },
            },
        });
        expect(world.runs).toBe(1);
        expect(res.stopReason).toBe('final');
        expect(res.output).toBe('tool said: the user chose not to connect');
        const result = res.state.trajectory.find((n) => n.type === 'tool_result');
        expect(result && 'isError' in result && result.isError).toBe(true);
    });

    it('resume without an answer stops suspended again, running nothing', async () => {
        const { runner, world, model } = setup();
        const paused = (await runner.run('main', 'show my github')).state;
        const calls = model.calls;
        const res = await runner.resume(paused, { answers: { other: { status: 'cancelled' } } });
        expect(res.stopReason).toBe('suspended');
        expect(world.runs).toBe(1);
        expect(model.calls).toBe(calls);
    });

    it('rerun that still needs a person suspends again', async () => {
        const { runner, world } = setup();
        const paused = (await runner.run('main', 'show my github')).state;
        const callId = paused.suspended![0].callId;
        const res = await runner.resume(paused, {
            answers: { [callId]: { status: 'resolved', rerun: true } },
        });
        expect(world.runs).toBe(2);
        expect(res.stopReason).toBe('suspended');
        expect(res.state.suspended?.[0].callId).toBe(callId);
    });

    it('a new message cancels what is still suspended, then is answered', async () => {
        const { runner, world } = setup();
        const paused = (await runner.run('main', 'show my github')).state;
        const res = await runner.send(paused, 'never mind, hello');
        expect(world.runs).toBe(1);
        expect(res.stopReason).toBe('final');
        expect(res.output).toBe('you said: never mind, hello');
        expect(res.state.suspended).toBeUndefined();
        const result = res.state.trajectory.find((n) => n.type === 'tool_result');
        expect(result).toBeDefined();
        const text = await runner.services.payloads.get(
            (result as { result: Parameters<typeof runner.services.payloads.get>[0] }).result,
        );
        expect(text).toBe(SUPERSEDED_MESSAGE);
    });

    it('a fork branch cannot suspend: the call gets an error and the branch goes on', async () => {
        const world = { runs: 0 };
        const needsPerson = tool<Record<string, never>>({
            name: 'needs_person',
            description: 'Needs a person',
            parameters: { type: 'object', properties: {} },
            execute: () => {
                world.runs++;
                return suspend({ reason: 'input', message: 'who?' });
            },
        });
        const model = new RuleModel(
            (req) => {
                const m = toolMessage(req, 'needs_person');
                return m && m.role === 'tool' ? say(`branch saw: ${m.content}`) : undefined;
            },
            (req) => (lastUser(req) === 'do it' ? call('needs_person') : undefined),
            (req) => {
                const m = toolMessage(req, 'fork');
                return m && m.role === 'tool' ? say('joined') : undefined;
            },
            () =>
                call('fork', {
                    branches: [{ name: 'b1', instructions: 'do it' }],
                    context: 'none',
                }),
        );
        const runner = new AgentRunner({ model });
        runner.agent({ name: 'main', instructions: 'MAIN', tools: [needsPerson], fork: {} });
        const res = await runner.run('main', 'go');
        expect(res.stopReason).toBe('final');
        expect(res.state.suspended).toBeUndefined();
        expect(world.runs).toBe(1);
    });
});

describe('suspending from a plugin with no dependencies', () => {
    it('a registered-symbol object suspends like suspend()', async () => {
        const plain = tool<Record<string, never>>({
            name: 'github',
            description: 'Reads GitHub',
            parameters: { type: 'object', properties: {} },
            execute: () => ({
                [Symbol.for('zenera.neo.toolSuspend')]: true,
                spec: { reason: 'mcp_auth', data: { interruptId: 'i-1' } },
            }),
        });
        const model = new RuleModel(() => call('github'));
        const runner = new AgentRunner({ model });
        runner.agent({ name: 'main', instructions: 'MAIN', tools: [plain] });
        const res = await runner.run('main', 'go');
        expect(res.stopReason).toBe('suspended');
        expect(res.state.suspended?.[0]).toMatchObject({
            reason: 'mcp_auth',
            data: { interruptId: 'i-1' },
        });
    });
});

describe('suspending at a model call (onModelError)', () => {
    const OUT = 'Budget exceeded: customer acme budget exceeded: 1 >= 1 dollars';
    const outOfCredits = () => Object.assign(new Error(`402 ${OUT}`), { status: 402 });
    const WAIT = { reason: 'out_of_credits', data: { kind: 'billing' } };

    /** A model that is refused while `world.broke`, and otherwise echoes the user. */
    function setupBroke(opts: { onModelError?: boolean; streamFirst?: boolean } = {}) {
        const world = { broke: true, calls: 0, asked: 0 };
        const model: Model = {
            id: 'scripted',
            async generate(req: ModelRequest): Promise<ModelResponse> {
                world.calls++;
                if (world.broke) throw outOfCredits();
                return { usage: zeroUsage(), ...say(`you said: ${lastUser(req)}`) };
            },
            ...(opts.streamFirst
                ? {
                      async stream(_req: ModelRequest, onDelta: (d: never) => void) {
                          world.calls++;
                          onDelta({ type: 'text_delta', delta: 'Hel' } as never);
                          throw outOfCredits();
                      },
                  }
                : {}),
        };
        const runner = new AgentRunner({
            model,
            onModelError:
                opts.onModelError === false
                    ? undefined
                    : (err) => {
                          world.asked++;
                          return isOutOfCredits(err) ? WAIT : undefined;
                      },
        });
        runner.agent({ name: 'main', instructions: 'MAIN' });
        return { world, runner };
    }

    it('stops suspended at the model call, the call recorded with site llm', async () => {
        const { runner, world } = setupBroke();
        const res = await runner.run('main', 'hello');
        expect(res.stopReason).toBe('suspended');
        expect(res.state.suspended).toEqual([
            expect.objectContaining({
                callId: 'llm:0',
                name: 'scripted',
                site: 'llm',
                reason: 'out_of_credits',
                data: { kind: 'billing' },
            }),
        ]);
        expect(res.state.pendingToolCalls).toEqual([]);
        expect(world.calls).toBe(1);
        expect(res.state.trajectory.some((n) => n.type === 'llm_call')).toBe(false);
    });

    it('resolved makes the same call again, preparing nothing twice', async () => {
        const { runner, world } = setupBroke();
        const paused = persist((await runner.run('main', 'hello')).state);
        const prompts = paused.trajectory.filter((n) => n.type === 'system_prompt').length;

        world.broke = false;
        const res = await runner.resume(paused, {
            answers: { 'llm:0': { status: 'resolved', rerun: true } },
        });
        expect(res.stopReason).toBe('final');
        expect(res.output).toBe('you said: hello');
        expect(res.state.suspended).toBeUndefined();
        expect(world.calls).toBe(2);
        expect(res.state.trajectory.filter((n) => n.type === 'system_prompt')).toHaveLength(
            prompts,
        );
    });

    it('resume without an answer, or still refused, stops suspended again', async () => {
        const { runner, world } = setupBroke();
        const paused = (await runner.run('main', 'hello')).state;

        const unanswered = await runner.resume(paused, { answers: {} });
        expect(unanswered.stopReason).toBe('suspended');
        expect(world.calls).toBe(1);

        const again = await runner.resume(paused, {
            answers: { 'llm:0': { status: 'resolved', rerun: true } },
        });
        expect(again.stopReason).toBe('suspended');
        expect(again.state.suspended).toHaveLength(1);
        expect(world.calls).toBe(2);
    });

    it('cancelled ends the run without calling the model, and the chat can go on', async () => {
        const { runner, world } = setupBroke();
        const paused = (await runner.run('main', 'hello')).state;
        const stopped = await runner.resume(paused, {
            answers: { 'llm:0': { status: 'cancelled', message: 'stopped' } },
        });
        expect(stopped.stopReason).toBe('aborted');
        expect(stopped.state.suspended).toBeUndefined();
        expect(world.calls).toBe(1);

        world.broke = false;
        const next = await runner.send(stopped.state, 'again');
        expect(next.stopReason).toBe('final');
        expect(next.output).toBe('you said: again');
    });

    it('a new message releases the wait and is what the model answers', async () => {
        const { runner, world } = setupBroke();
        const paused = (await runner.run('main', 'hello')).state;
        world.broke = false;
        const res = await runner.send(paused, 'never mind');
        expect(res.stopReason).toBe('final');
        expect(res.output).toBe('you said: never mind');
        expect(res.state.suspended).toBeUndefined();
    });

    it('fails as before when no handler is set, or once the answer started streaming', async () => {
        const none = setupBroke({ onModelError: false });
        await expect(none.runner.run('main', 'hello')).rejects.toThrow(/Budget exceeded/);

        const streaming = setupBroke({ streamFirst: true });
        await expect(streaming.runner.run('main', 'hello')).rejects.toThrow(/Budget exceeded/);
        expect(streaming.world.asked).toBe(0);
    });

    it('a fork branch is never suspended: the branch fails and the trunk goes on', async () => {
        const world = { asked: 0 };
        const model = new RuleModel(
            (req) => {
                if (lastUser(req) === 'do it') throw outOfCredits();
                return undefined;
            },
            (req) => {
                const m = toolMessage(req, 'fork');
                return m && m.role === 'tool' ? say('joined') : undefined;
            },
            () =>
                call('fork', {
                    branches: [{ name: 'b1', instructions: 'do it' }],
                    context: 'none',
                }),
        );
        const runner = new AgentRunner({
            model,
            onModelError: () => {
                world.asked++;
                return WAIT;
            },
        });
        runner.agent({ name: 'main', instructions: 'MAIN', fork: {} });
        const res = await runner.run('main', 'go');
        expect(res.stopReason).toBe('final');
        expect(res.state.suspended).toBeUndefined();
        expect(world.asked).toBe(0);
    });
});

describe('suspending when the auto-recall before a model call is refused', () => {
    const refused = () =>
        new ProviderError(
            { doing: 'embedding', api: 'embeddings.create', model: 'embed-small' },
            'Budget exceeded: customer acme budget exceeded: 1 >= 1 dollars',
            402,
            new Error('402'),
        );
    const WAIT = { reason: 'out_of_credits', data: { kind: 'billing' } };
    const dirs: string[] = [];
    afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

    /** Recall embeds every new message; the embedder is refused while `world.broke`. */
    async function setupRecall(opts: { onModelError?: boolean } = {}) {
        const world = {
            broke: true,
            refusal: refused as () => Error,
            embeds: 0,
            calls: 0,
            asked: [] as string[],
        };
        const embedder: Embedder = {
            id: 'embed-small',
            async embed(req) {
                world.embeds++;
                if (world.broke) throw world.refusal();
                return { vectors: req.input.map(() => [1, 0]), dimensions: 2 };
            },
        };
        const dir = mkdtempSync(join(tmpdir(), 'neo-suspend-recall-'));
        dirs.push(dir);
        const memory = new MemoryIndex({ store: await MemoryStore.open(dir), embedder });
        const model: Model = {
            id: 'scripted',
            async generate(req: ModelRequest): Promise<ModelResponse> {
                world.calls++;
                return { usage: zeroUsage(), ...say(`you said: ${lastUser(req)}`) };
            },
        };
        const runner = new AgentRunner({
            model,
            memory,
            onModelError:
                opts.onModelError === false
                    ? undefined
                    : (err, ctx) => {
                          world.asked.push(ctx.model);
                          return isOutOfCredits(err) ? WAIT : undefined;
                      },
        });
        runner.agent({
            name: 'main',
            instructions: 'MAIN',
            memory: { access: 'read', autoRecall: { query: 'last_user_input', limit: 3 } },
        });
        return { world, runner };
    }

    it('stops suspended at the model call before making it', async () => {
        const { runner, world } = await setupRecall();
        const res = await runner.run('main', 'hello');
        expect(res.stopReason).toBe('suspended');
        expect(res.state.suspended).toEqual([
            expect.objectContaining({
                callId: 'llm:0',
                name: 'scripted',
                site: 'llm',
                reason: 'out_of_credits',
            }),
        ]);
        expect(world.asked).toEqual(['embed-small']);
        expect(world.calls).toBe(0);
    });

    it('resolved recalls again, then makes the call', async () => {
        const { runner, world } = await setupRecall();
        const paused = persist((await runner.run('main', 'hello')).state);
        world.broke = false;
        const res = await runner.resume(paused, {
            answers: { 'llm:0': { status: 'resolved', rerun: true } },
        });
        expect(res.stopReason).toBe('final');
        expect(res.output).toBe('you said: hello');
        expect(world.embeds).toBe(2);
        expect(world.calls).toBe(1);
    });

    it('fails as before when no handler is set, or the handler declines', async () => {
        const none = await setupRecall({ onModelError: false });
        await expect(none.runner.run('main', 'hello')).rejects.toThrow(/Budget exceeded/);

        // Any other provider error is offered too; this handler answers nothing for it.
        const declined = await setupRecall();
        declined.world.refusal = () =>
            new ProviderError(
                { doing: 'embedding', api: 'embeddings.create', model: 'embed-small' },
                'bad request',
                400,
                new Error('400'),
            );
        await expect(declined.runner.run('main', 'hello')).rejects.toThrow(/bad request/);
        expect(declined.world.asked).toEqual(['embed-small']);
        expect(declined.world.calls).toBe(0);
    });
});

describe('a run that stopped part-way (a crash mid-call)', () => {
    /** A tool that never returns the first time: the process goes away while it runs. */
    function setupCrash() {
        const world = { runs: 0 };
        const charge = tool<Record<string, never>>({
            name: 'charge',
            description: 'Charges a card',
            parameters: { type: 'object', properties: {} },
            execute: () => {
                world.runs++;
                return world.runs === 1 ? new Promise(() => undefined) : { ok: true };
            },
        });
        const model = new RuleModel(
            (req) => {
                const last = req.messages.at(-1);
                return last?.role === 'tool' && last.name === 'charge'
                    ? say(`tool said: ${last.content}`)
                    : undefined;
            },
            (req) => (lastUser(req)?.includes('charge') ? call('charge') : undefined),
            (req) => say(`you said: ${lastUser(req)}`),
        );
        const runner = new AgentRunner({ model });
        runner.agent({ name: 'main', instructions: 'MAIN', tools: [charge] });
        return { world, runner };
    }

    /** The state a host saved at the last step before the process went away, mid-call. */
    async function crashed(runner: AgentRunner) {
        const steps = runner.run('main', 'charge me')[Symbol.asyncIterator]();
        for (let step = await steps.next(); !step.done; step = await steps.next()) {
            const e = step.value;
            if (e.type === 'before_tool_call') {
                // The call starts, and never returns: the process goes away under it.
                void steps.next();
                await new Promise((r) => setTimeout(r, 0));
                return { state: persist(e.state), callId: e.call.callId };
            }
        }
        throw new Error('the call never started');
    }

    it('is told apart from runs that ended or wait on a person', async () => {
        const { runner } = setupCrash();
        const { state } = await crashed(runner);
        expect(stoppedMidRun(state)).toBe(true);
        expect(stoppedMidRun((await setup().runner.run('main', 'hi')).state)).toBe(false);
        expect(stoppedMidRun((await setup().runner.run('main', 'github')).state)).toBe(false);
    });

    it('continues with the cut-off call answered as interrupted, not made again', async () => {
        const { runner, world } = setupCrash();
        const { state, callId } = await crashed(runner);
        const res = await runner.resume(state, { interrupted: [callId] });
        expect(res.stopReason).toBe('final');
        expect(world.runs).toBe(1);
        expect(res.output).toBe(`tool said: ${INTERRUPTED_MESSAGE}`);
        expect(stoppedMidRun(res.state)).toBe(false);
    });

    it('runs a pending call it had not reached yet', async () => {
        const { runner, world } = setupCrash();
        const { state } = await crashed(runner);
        const res = await runner.resume(state);
        expect(world.runs).toBe(2);
        expect(res.output).toBe('tool said: {"ok":true}');
    });

    it('a new message closes the cut-off call first, then is answered', async () => {
        const { runner, world } = setupCrash();
        const { state, callId } = await crashed(runner);
        const res = await runner.send(state, 'never mind', { interrupted: [callId] });
        expect(world.runs).toBe(1);
        expect(res.output).toBe('you said: never mind');
        const result = res.state.trajectory.find((n) => n.type === 'tool_result');
        expect(result).toMatchObject({ callId, isError: true });
    });
});
