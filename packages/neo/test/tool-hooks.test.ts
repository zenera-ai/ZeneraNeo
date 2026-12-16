// Tests for the runner's guardrail hooks (runner.ts onToolCall / onToolResult): a call runs when
// the hook says nothing; a deny records the message as the call's failed result and the tool does
// not run; a suspend stops the run and a rerun asks the hook again; answerCalls holds the calls of
// one answer not run yet; a throwing hook denies; onToolResult sees each result, a denied one too;
// inside a fork branch a suspend becomes a deny.
import { describe, expect, it } from 'vitest';
import type { Model, ModelRequest, ModelResponse } from '../src/model.ts';
import {
    AgentRunner,
    GUARD_FAILED_MESSAGE,
    type ToolCallContext,
    type ToolCallHook,
    type ToolResultHook,
    type ToolResultInfo,
} from '../src/runner.ts';
import { tool, zeroUsage, type ToolCall } from '../src/types.ts';

type Rule = (req: ModelRequest) => ModelResponse | undefined;

class RuleModel implements Model {
    readonly id = 'scripted';
    readonly #rules: Rule[];
    constructor(...rules: Rule[]) {
        this.#rules = rules;
    }
    async generate(req: ModelRequest): Promise<ModelResponse> {
        for (const rule of this.#rules) {
            const res = rule(req);
            if (res) return { usage: zeroUsage(), ...res };
        }
        throw new Error('no rule matched');
    }
}

let seq = 0;
const calls = (...cs: [string, unknown][]): ModelResponse => ({
    text: '',
    toolCalls: cs.map(
        ([name, args]) =>
            ({ id: `c${++seq}`, name, args: JSON.stringify(args) }) satisfies ToolCall,
    ),
    stopReason: 'tool_calls',
});
const say = (text: string): ModelResponse => ({ text, toolCalls: [], stopReason: 'stop' });
const lastTool = (req: ModelRequest) => {
    const last = req.messages.at(-1);
    return last?.role === 'tool' ? last : undefined;
};

function setup(hooks: {
    onToolCall?: ToolCallHook;
    onToolResult?: ToolResultHook;
    results?: ToolResultInfo[];
}) {
    const sent: string[] = [];
    const send = tool<{ to: string }>({
        name: 'send_email',
        description: 'Sends an email',
        parameters: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
        execute: ({ to }) => {
            sent.push(to);
            return `sent to ${to}`;
        },
    });
    const model = new RuleModel(
        (req) => {
            const t = lastTool(req);
            return t ? say(`tool said: ${t.content}`) : undefined;
        },
        () => calls(['send_email', { to: 'a@x.com' }], ['send_email', { to: 'b@x.com' }]),
    );
    const runner = new AgentRunner({
        model,
        onToolCall: hooks.onToolCall,
        onToolResult:
            hooks.onToolResult ?? (hooks.results ? (r) => void hooks.results!.push(r) : undefined),
    });
    runner.agent({ name: 'main', instructions: 'MAIN', tools: [send] });
    return { runner, sent };
}

const toolResults = (state: { trajectory: { type: string }[] }) =>
    state.trajectory.filter(
        (n): n is { type: 'tool_result'; isError: boolean; name: string } =>
            n.type === 'tool_result',
    );

describe('onToolCall', () => {
    it('runs the call when the hook says nothing, and tells it every call of the answer', async () => {
        const seen: ToolCallContext[] = [];
        const { runner, sent } = setup({ onToolCall: (ctx) => void seen.push(ctx) });
        const res = await runner.run('main', 'email both');
        expect(res.stopReason).toBe('final');
        expect(sent).toEqual(['a@x.com', 'b@x.com']);
        expect(seen.map((c) => c.call.args)).toEqual(['{"to":"a@x.com"}', '{"to":"b@x.com"}']);
        // The hook can read the run's texts, e.g. the user's message.
        const input = seen[0].state.trajectory.find((n) => n.type === 'user_input');
        const part = input?.type === 'user_input' ? input.content[0] : undefined;
        expect(part?.type === 'text' ? await seen[0].text(part.text) : '').toBe('email both');
        // The first is told both calls; the second only what is left to run.
        expect(seen[0].answerCalls.map((c) => c.args)).toEqual([
            '{"to":"a@x.com"}',
            '{"to":"b@x.com"}',
        ]);
        expect(seen[1].answerCalls.map((c) => c.callId)).toEqual([seen[1].call.callId]);
    });

    it('a deny fails the call with the message, without running the tool', async () => {
        const { runner, sent } = setup({
            onToolCall: ({ call }) =>
                call.args.includes('b@')
                    ? { deny: 'Blocked by guardrails: unknown recipient' }
                    : undefined,
        });
        const res = await runner.run('main', 'email both');
        expect(sent).toEqual(['a@x.com']);
        const results = toolResults(res.state);
        expect(results.map((r) => r.isError)).toEqual([false, true]);
        expect(res.output).toContain('Blocked by guardrails: unknown recipient');
    });

    it('a hook that throws denies the call', async () => {
        const { runner, sent } = setup({
            onToolCall: () => {
                throw new Error('service down');
            },
        });
        const res = await runner.run('main', 'email both');
        expect(sent).toEqual([]);
        expect(res.output).toContain(GUARD_FAILED_MESSAGE);
        expect(res.output).toContain('service down');
    });

    it('a suspend stops the run; a rerun asks the hook again and then runs the call', async () => {
        let approved = false;
        let asked = 0;
        const { runner, sent } = setup({
            onToolCall: () => {
                asked++;
                return approved ? undefined : { suspend: { reason: 'approval', message: 'Send?' } };
            },
        });
        const paused = await runner.run('main', 'email both');
        expect(paused.stopReason).toBe('suspended');
        expect(sent).toEqual([]);
        expect(paused.state.suspended?.map((s) => s.reason)).toEqual(['approval', 'approval']);

        approved = true;
        const answers = Object.fromEntries(
            paused.state.suspended!.map((s) => [
                s.callId,
                { status: 'resolved', rerun: true } as const,
            ]),
        );
        const res = await runner.resume(paused.state, { answers });
        expect(res.stopReason).toBe('final');
        expect(sent).toEqual(['a@x.com', 'b@x.com']);
        expect(asked).toBe(4);
    });

    it('inside a fork branch a suspend becomes a deny', async () => {
        const sent: string[] = [];
        const send = tool<{ to: string }>({
            name: 'send_email',
            description: 'Sends an email',
            parameters: { type: 'object', properties: { to: { type: 'string' } } },
            execute: ({ to }) => void sent.push(to),
        });
        const branchSaw: string[] = [];
        const model = new RuleModel(
            (req) => {
                const t = lastTool(req);
                if (t?.name === 'send_email') {
                    branchSaw.push(String(t.content));
                    return say('branch done');
                }
                return t?.name === 'fork' ? say('joined') : undefined;
            },
            (req) => {
                const user = req.messages.find((m) => m.role === 'user');
                const text = user?.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
                return text === 'do it' ? calls(['send_email', { to: 'a@x.com' }]) : undefined;
            },
            () =>
                calls([
                    'fork',
                    { branches: [{ name: 'b1', instructions: 'do it' }], context: 'none' },
                ]),
        );
        const runner = new AgentRunner({
            model,
            onToolCall: ({ call }) =>
                call.name === 'send_email'
                    ? { suspend: { reason: 'approval', message: 'Send?' } }
                    : undefined,
        });
        runner.agent({ name: 'main', instructions: 'MAIN', tools: [send], fork: {} });
        const res = await runner.run('main', 'go');
        expect(res.stopReason).toBe('final');
        expect(res.state.suspended).toBeUndefined();
        expect(sent).toEqual([]);
        expect(branchSaw[0]).toContain('cannot wait inside a fork branch: Send?');
    });
});

describe('onToolResult', () => {
    it('sees each recorded result, a denied one too', async () => {
        const results: ToolResultInfo[] = [];
        const { runner } = setup({
            onToolCall: ({ call }) => (call.args.includes('b@') ? { deny: 'no' } : undefined),
            results,
        });
        await runner.run('main', 'email both');
        await new Promise((r) => setTimeout(r, 0));
        expect(results.map((r) => [r.name, r.output, r.isError])).toEqual([
            ['send_email', 'sent to a@x.com', false],
            ['send_email', 'no', true],
        ]);
        expect(results.every((r) => r.nodeId)).toBe(true);
    });

    it('a hook that throws does not stop the run', async () => {
        const { runner, sent } = setup({
            onToolResult: () => {
                throw new Error('boom');
            },
        });
        const res = await runner.run('main', 'email both');
        expect(res.stopReason).toBe('final');
        expect(sent).toHaveLength(2);
    });
});
