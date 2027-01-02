import type { Content, GenerateContentResponse, GoogleGenAI, Part } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { forkParameters } from '../src/fork.ts';
import * as Kernel from '../src/kernel.ts';
import type { Model, ModelRequest, ModelResponse } from '../src/model.ts';
import { GeminiModel } from '../src/models/gemini.ts';
import { AgentRunner } from '../src/runner.ts';
import { validateState, type AgentState } from '../src/state.ts';
import { suspend, tool, zeroUsage } from '../src/types.ts';

// ---------------------------------------------------------------------------
// A model that answers immediately and keeps the request it was sent, so the
// prompt the provider would have seen is what the assertions read.
// ---------------------------------------------------------------------------

class CaptureModel implements Model {
    readonly id = 'capture';
    last?: ModelRequest;

    async generate(req: ModelRequest): Promise<ModelResponse> {
        this.last = req;
        return { text: 'ok', toolCalls: [], stopReason: 'stop', usage: zeroUsage() };
    }
}

/** The system prompt an agent is run with, whatever composed it. */
async function systemOf(
    agent: Parameters<AgentRunner['agent']>[0],
    opts: { maxForkDepth?: number } = {},
): Promise<string> {
    const model = new CaptureModel();
    const runner = new AgentRunner({ model });
    runner.agent(agent);
    await runner.run(agent.name, 'go', opts);
    return model.last?.system ?? '';
}

describe('fork parameters', () => {
    it('accepts a single branch, because one branch is delegation', () => {
        const schema = forkParameters(['solo'], 'solo');
        expect(schema.properties?.branches).toMatchObject({ minItems: 1 });
        expect(schema.properties?.branches).not.toHaveProperty('maxItems');
    });

    it('caps the array when the author capped it, delegation-only included', () => {
        expect(forkParameters(['solo'], 'solo', 1).properties?.branches).toMatchObject({
            minItems: 1,
            maxItems: 1,
        });
        expect(forkParameters(['solo'], 'solo', 4).properties?.branches).toMatchObject({
            maxItems: 4,
        });
    });

    it('demands an agent only when the caller is not one of the choices', () => {
        const items = (agents: string[]): Record<string, unknown> =>
            (forkParameters(agents, 'lead').properties?.branches as Record<string, unknown>)
                .items as Record<string, unknown>;
        expect(items(['lead', 'scout']).required).toEqual(['name', 'instructions']);
        expect(items(['scout']).required).toEqual(['name', 'instructions', 'agent']);
    });
});

describe('fork instructions', () => {
    // The prose lives in the project, in `agents/fork-instructions.md` under
    // `requires: [fork]` — see `project.test.ts`. A host that builds agents by
    // hand gets the tool schema and nothing else, exactly as it does for
    // memory, because the runtime does not invent a replacement.
    it('are not composed by the runtime', async () => {
        const system = await systemOf({ name: 'lead', instructions: 'LEAD', fork: {} });
        expect(system).toBe('LEAD');
    });

    it('leave the prompt of an agent that cannot fork alone', async () => {
        const system = await systemOf({ name: 'solo', instructions: 'SOLO' });
        expect(system).toBe('SOLO');
    });
});

describe('flattened fork argument handling', () => {
    it('coerces a single branch passed at the root of the tool arguments', async () => {
        let branchSaw = '';
        const model: Model = {
            id: 'mock',
            generate: async (req: ModelRequest): Promise<ModelResponse> => {
                const last = req.messages.at(-1);
                if (last?.role === 'tool' && last.name === 'fork') {
                    if (last.content.includes('find the number')) {
                        branchSaw = last.content;
                        return {
                            text: 'found 42',
                            toolCalls: [],
                            stopReason: 'stop',
                            usage: zeroUsage(),
                        };
                    }
                    return {
                        text: 'delegation done',
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                return {
                    text: '',
                    toolCalls: [
                        {
                            id: 'c1',
                            name: 'fork',
                            args: JSON.stringify({
                                agent: 'specialist',
                                name: 'lookup',
                                instructions: 'find the number',
                            }),
                        },
                    ],
                    stopReason: 'tool_calls',
                    usage: zeroUsage(),
                };
            },
        };
        const runner = new AgentRunner({ model });
        runner.agent({ name: 'specialist', instructions: 'SPECIALIST' });
        runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });

        const res = await runner.run('lead', 'start');
        expect(res.output).toBe('delegation done');
        expect(branchSaw).toContain('find the number');
    });

    it('returns a diagnostic error message when branch fields are passed without instructions', async () => {
        let toolError = '';
        const model: Model = {
            id: 'mock',
            generate: async (req: ModelRequest): Promise<ModelResponse> => {
                const last = req.messages.at(-1);
                if (last?.role === 'tool' && last.name === 'fork') {
                    toolError = last.content;
                    return {
                        text: 'error seen',
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                return {
                    text: '',
                    toolCalls: [
                        {
                            id: 'c1',
                            name: 'fork',
                            args: JSON.stringify({
                                agent: 'specialist',
                                name: 'lookup',
                            }),
                        },
                    ],
                    stopReason: 'tool_calls',
                    usage: zeroUsage(),
                };
            },
        };
        const runner = new AgentRunner({ model });
        runner.agent({ name: 'specialist', instructions: 'SPECIALIST' });
        runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });

        const res = await runner.run('lead', 'start');
        expect(res.output).toBe('error seen');
        expect(toolError).toContain(
            'the "branches" argument is missing; "fork" requires an array of branches',
        );
    });
});

describe('multiple fork calls in one response', () => {
    function branchPromptFrom(req: ModelRequest): string | undefined {
        const msg = req.messages.find(
            (m) => m.role === 'tool' && m.name === 'fork' && m.content.startsWith('You are branch'),
        );
        if (msg?.role === 'tool') {
            return msg.content;
        }
        const first = req.messages[0];
        if (req.messages.length === 1 && first?.role === 'user') {
            const text = first.content
                .map((p) => (p.type === 'text' ? p.text : ''))
                .join('')
                .trim();
            if (text.startsWith('task ')) {
                return text;
            }
        }
        return undefined;
    }

    it.each(['inherit', 'compact', 'none'] as const)(
        'executes every fork call in order and preserves the first call signature (%s context)',
        async (context) => {
            const branchRequests: ModelRequest[] = [];
            let parentFollowUp: ModelRequest | undefined;
            const model: Model = {
                id: 'mock',
                generate: async (req: ModelRequest): Promise<ModelResponse> => {
                    const brief = branchPromptFrom(req);
                    if (brief) {
                        branchRequests.push(req);
                        const match = /task (\w+)/.exec(brief);
                        return {
                            text: `result-${match?.[1] ?? 'unknown'}`,
                            toolCalls: [],
                            stopReason: 'stop',
                            usage: zeroUsage(),
                        };
                    }
                    const forkTools = req.messages.filter(
                        (m) => m.role === 'tool' && m.name === 'fork',
                    );
                    if (forkTools.length > 0) {
                        parentFollowUp = req;
                        return {
                            text: 'all forks joined',
                            toolCalls: [],
                            stopReason: 'stop',
                            usage: zeroUsage(),
                        };
                    }
                    // Gemini signs only the first call of a parallel tool turn.
                    return {
                        text: '',
                        toolCalls: [
                            {
                                id: 'f1',
                                name: 'fork',
                                signature: 'sig-first',
                                args: JSON.stringify({
                                    branches: [{ name: 'alpha', instructions: 'task alpha' }],
                                    context,
                                }),
                            },
                            {
                                id: 'f2',
                                name: 'fork',
                                args: JSON.stringify({
                                    branches: [{ name: 'beta', instructions: 'task beta' }],
                                    context,
                                }),
                            },
                        ],
                        stopReason: 'tool_calls',
                        usage: zeroUsage(),
                    };
                },
            };

            const runner = new AgentRunner({ model });
            runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });

            const events: string[] = [];
            const stream = runner.run('lead', 'run both');
            for await (const e of stream) {
                if (e.type === 'before_fork' || e.type === 'after_join') {
                    events.push(`${e.type}:${e.node.callId}`);
                }
            }
            const res = await stream.final();

            expect(res.output).toBe('all forks joined');
            expect(res.state.pendingFork).toBeUndefined();
            expect(res.state.queuedForks).toBeUndefined();
            expect(events).toEqual([
                'before_fork:f1',
                'after_join:f1',
                'before_fork:f2',
                'after_join:f2',
            ]);
            expect(branchRequests).toHaveLength(2);

            if (context !== 'none') {
                for (const [idx, req] of branchRequests.entries()) {
                    const turn = req.messages.find(
                        (m) =>
                            m.role === 'assistant' && m.toolCalls?.some((c) => c.name === 'fork'),
                    );
                    expect(
                        turn?.role === 'assistant' &&
                            turn.toolCalls?.map((c) => [c.id, c.name, c.signature]),
                    ).toEqual([
                        ['f1', 'fork', 'sig-first'],
                        ['f2', 'fork', undefined],
                    ]);
                    const toolMsgs = req.messages.filter((m) => m.role === 'tool');
                    expect(toolMsgs.map((m) => m.callId)).toEqual(['f1', 'f2']);
                    expect(toolMsgs[idx]?.content).toContain('You are branch');
                    expect(toolMsgs[1 - idx]?.content).toContain('Not run in this branch');
                }
            }

            // Parent follow-up keeps both fork calls (including the signed first one) and both join results.
            expect(parentFollowUp).toBeDefined();
            const parentTurn = parentFollowUp!.messages.find(
                (m) => m.role === 'assistant' && m.toolCalls?.some((c) => c.name === 'fork'),
            );
            expect(
                parentTurn?.role === 'assistant' &&
                    parentTurn.toolCalls?.map((c) => [c.id, c.name, c.signature]),
            ).toEqual([
                ['f1', 'fork', 'sig-first'],
                ['f2', 'fork', undefined],
            ]);
            const parentResults = parentFollowUp!.messages.filter((m) => m.role === 'tool');
            expect(parentResults.map((m) => m.callId)).toEqual(['f1', 'f2']);
            expect(parentResults[0]?.content).toContain('result-alpha');
            expect(parentResults[1]?.content).toContain('result-beta');
        },
    );

    it('preserves Gemini thoughtSignature on the first fork call across the wire', async () => {
        const sent: Record<string, unknown>[] = [];
        const reply = (...parts: Part[]): Partial<GenerateContentResponse> => ({
            candidates: [{ content: { role: 'model', parts } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        });
        let callCount = 0;
        const client = {
            models: {
                generateContentStream: async (req: Record<string, unknown>) => {
                    sent.push(req);
                    const n = ++callCount;
                    const chunk =
                        n === 1
                            ? reply(
                                  {
                                      functionCall: {
                                          id: 'g1',
                                          name: 'fork',
                                          args: {
                                              branches: [{ name: 'one', instructions: 'do one' }],
                                          },
                                      },
                                      thoughtSignature: 'gemini-sig-1',
                                  },
                                  {
                                      functionCall: {
                                          id: 'g2',
                                          name: 'fork',
                                          args: {
                                              branches: [{ name: 'two', instructions: 'do two' }],
                                          },
                                      },
                                  },
                              )
                            : n === 2
                              ? reply({ text: 'answer-one' })
                              : n === 3
                                ? reply({ text: 'answer-two' })
                                : reply({ text: 'final-gemini' });
                    return (async function* () {
                        yield chunk as GenerateContentResponse;
                    })();
                },
            },
        } as unknown as GoogleGenAI;

        const model = new GeminiModel('gemini-3-pro-preview', client);
        const runner = new AgentRunner({ model });
        runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });

        const res = await runner.run('lead', 'split with gemini');
        expect(res.output).toBe('final-gemini');
        // 1 initial parent call + 2 branch calls + 1 follow-up parent call.
        expect(sent).toHaveLength(4);

        // Both branch requests and the parent follow-up replay the signed first fork call.
        for (const req of sent.slice(1)) {
            const contents = req.contents as Content[];
            const modelTurn = contents.find(
                (c) => c.role === 'model' && c.parts?.some((p) => p.functionCall),
            );
            expect(modelTurn?.parts?.map((p) => [p.functionCall?.id, p.thoughtSignature])).toEqual([
                ['g1', 'gemini-sig-1'],
                ['g2', undefined],
            ]);
            const responseTurn = contents.at(-1);
            expect(responseTurn?.parts?.map((p) => p.functionResponse?.id)).toEqual(['g1', 'g2']);
        }

        const parentFollowUpContents = sent[3].contents as Content[];
        const responseTurn = parentFollowUpContents.at(-1);
        expect(JSON.stringify(responseTurn?.parts?.[0]?.functionResponse?.response)).toContain(
            'answer-one',
        );
        expect(JSON.stringify(responseTurn?.parts?.[1]?.functionResponse?.response)).toContain(
            'answer-two',
        );
    });

    it('keeps separate forks isolated even when they reuse the same branch name', async () => {
        const ran: string[] = [];
        const model: Model = {
            id: 'mock',
            generate: async (req: ModelRequest): Promise<ModelResponse> => {
                const brief = branchPromptFrom(req);
                if (brief) {
                    const m = /job (\d)/.exec(brief);
                    ran.push(m?.[1] ?? '?');
                    return {
                        text: `done-${m?.[1] ?? '?'}`,
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                const joined = req.messages
                    .filter((m) => m.role === 'tool')
                    .filter((m) => m.name === 'fork');
                if (joined.length) {
                    return {
                        text: joined.map((m) => m.callId).join(','),
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                return {
                    text: '',
                    toolCalls: [
                        {
                            id: 'f1',
                            name: 'fork',
                            signature: 'sig-1',
                            args: JSON.stringify({
                                branches: [{ name: 'work', instructions: 'job 1' }],
                            }),
                        },
                        {
                            id: 'f2',
                            name: 'fork',
                            args: JSON.stringify({
                                branches: [{ name: 'work', instructions: 'job 2' }],
                            }),
                        },
                        {
                            id: 'f3',
                            name: 'fork',
                            args: JSON.stringify({
                                branches: [{ name: 'work', instructions: 'job 3' }],
                            }),
                        },
                    ],
                    stopReason: 'tool_calls',
                    usage: zeroUsage(),
                };
            },
        };

        const runner = new AgentRunner({ model });
        runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });

        const res = await runner.run('lead', 'three jobs');
        expect(ran).toEqual(['1', '2', '3']);
        expect(res.output).toBe('f1,f2,f3');
    });

    it('runs regular tools first, then executes every queued fork in order', async () => {
        const order: string[] = [];
        let parentFollowUp: ModelRequest | undefined;
        const peek = tool({
            name: 'peek',
            description: 'reads a value',
            parameters: { type: 'object', properties: {} },
            execute: () => {
                order.push('tool:peek');
                return 'peeked';
            },
        });
        const model: Model = {
            id: 'mock',
            generate: async (req: ModelRequest): Promise<ModelResponse> => {
                const brief = branchPromptFrom(req);
                if (brief) {
                    const m = /branch "(\w+)"/.exec(brief);
                    order.push(`branch:${m?.[1]}`);
                    return {
                        text: `out-${m?.[1]}`,
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                if (req.messages.some((m) => m.role === 'tool')) {
                    parentFollowUp = req;
                    return {
                        text: 'done-mixed',
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                return {
                    text: '',
                    toolCalls: [
                        { id: 't1', name: 'peek', args: '{}', signature: 'sig-peek' },
                        {
                            id: 'f1',
                            name: 'fork',
                            args: JSON.stringify({
                                branches: [{ name: 'first', instructions: 'do first' }],
                            }),
                        },
                        {
                            id: 'f2',
                            name: 'fork',
                            args: JSON.stringify({
                                branches: [{ name: 'second', instructions: 'do second' }],
                            }),
                        },
                    ],
                    stopReason: 'tool_calls',
                    usage: zeroUsage(),
                };
            },
        };

        const runner = new AgentRunner({ model });
        runner.agent({ name: 'lead', instructions: 'LEAD', tools: [peek], fork: {} });

        const res = await runner.run('lead', 'mixed turn');
        expect(res.output).toBe('done-mixed');
        expect(order).toEqual(['tool:peek', 'branch:first', 'branch:second']);

        const turn = parentFollowUp?.messages.find(
            (m) => m.role === 'assistant' && m.toolCalls?.length,
        );
        expect(
            turn?.role === 'assistant' && turn.toolCalls?.map((c) => [c.id, c.signature]),
        ).toEqual([
            ['t1', 'sig-peek'],
            ['f1', undefined],
            ['f2', undefined],
        ]);
        expect(
            parentFollowUp?.messages.filter((m) => m.role === 'tool').map((m) => m.callId),
        ).toEqual(['t1', 'f1', 'f2']);
    });

    it.each(['invalid-first', 'valid-first'] as const)(
        'keeps signed calls intact when a response mixes valid and invalid forks (%s)',
        async (layout) => {
            let parentFollowUp: ModelRequest | undefined;
            const branchRequests: ModelRequest[] = [];
            const validArgs = JSON.stringify({
                branches: [{ name: 'ok', instructions: 'do ok' }],
                context: 'compact',
            });
            const invalidArgs = JSON.stringify({ branches: [] });

            const model: Model = {
                id: 'mock',
                generate: async (req: ModelRequest): Promise<ModelResponse> => {
                    const brief = branchPromptFrom(req);
                    if (brief) {
                        branchRequests.push(req);
                        return {
                            text: 'ok-result',
                            toolCalls: [],
                            stopReason: 'stop',
                            usage: zeroUsage(),
                        };
                    }
                    if (req.messages.some((m) => m.role === 'tool' && m.name === 'fork')) {
                        parentFollowUp = req;
                        return {
                            text: 'handled-mix',
                            toolCalls: [],
                            stopReason: 'stop',
                            usage: zeroUsage(),
                        };
                    }
                    return {
                        text: '',
                        toolCalls:
                            layout === 'invalid-first'
                                ? [
                                      {
                                          id: 'f1',
                                          name: 'fork',
                                          signature: 'sig-first',
                                          args: invalidArgs,
                                      },
                                      { id: 'f2', name: 'fork', args: validArgs },
                                  ]
                                : [
                                      {
                                          id: 'f1',
                                          name: 'fork',
                                          signature: 'sig-first',
                                          args: validArgs,
                                      },
                                      { id: 'f2', name: 'fork', args: invalidArgs },
                                  ],
                        stopReason: 'tool_calls',
                        usage: zeroUsage(),
                    };
                },
            };

            const runner = new AgentRunner({ model });
            runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });

            const res = await runner.run('lead', 'mix valid and invalid');
            expect(res.output).toBe('handled-mix');
            expect(branchRequests).toHaveLength(1);

            // Branch keeps the signed first call even in compact mode.
            const branchTurn = branchRequests[0].messages.find(
                (m) => m.role === 'assistant' && m.toolCalls?.length,
            );
            expect(
                branchTurn?.role === 'assistant' &&
                    branchTurn.toolCalls?.map((c) => [c.id, c.signature]),
            ).toEqual([
                ['f1', 'sig-first'],
                ['f2', undefined],
            ]);

            // Parent keeps both calls and both tool messages (one error, one join).
            const parentTurn = parentFollowUp?.messages.find(
                (m) => m.role === 'assistant' && m.toolCalls?.length,
            );
            expect(
                parentTurn?.role === 'assistant' &&
                    parentTurn.toolCalls?.map((c) => [c.id, c.signature]),
            ).toEqual([
                ['f1', 'sig-first'],
                ['f2', undefined],
            ]);
            const parentTools = parentFollowUp!.messages.filter((m) => m.role === 'tool');
            expect(parentTools.map((m) => m.callId)).toEqual(['f1', 'f2']);
            if (layout === 'invalid-first') {
                expect(parentTools[0]?.isError).toBe(true);
                expect(parentTools[1]?.isError).toBeUndefined();
                expect(parentTools[1]?.content).toContain('ok-result');
            } else {
                expect(parentTools[0]?.isError).toBeUndefined();
                expect(parentTools[0]?.content).toContain('ok-result');
                expect(parentTools[1]?.isError).toBe(true);
            }
        },
    );

    it('preserves Gemini positional pairing and thoughtSignature when function calls omit wire ids', async () => {
        const sent: Record<string, unknown>[] = [];
        const reply = (...parts: Part[]): Partial<GenerateContentResponse> => ({
            candidates: [{ content: { role: 'model', parts } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
        });
        let callCount = 0;
        const client = {
            models: {
                generateContentStream: async (req: Record<string, unknown>) => {
                    sent.push(req);
                    const n = ++callCount;
                    const chunk =
                        n === 1
                            ? reply(
                                  {
                                      functionCall: {
                                          name: 'fork',
                                          args: {
                                              branches: [{ name: 'ok', instructions: 'do ok' }],
                                          },
                                      },
                                      thoughtSignature: 'gemini-sig-noid',
                                  },
                                  {
                                      functionCall: {
                                          name: 'fork',
                                          args: { branches: [] },
                                      },
                                  },
                              )
                            : n === 2
                              ? reply({ text: 'branch-ok' })
                              : reply({ text: 'done-noid' });
                    return (async function* () {
                        yield chunk as GenerateContentResponse;
                    })();
                },
            },
        } as unknown as GoogleGenAI;

        const model = new GeminiModel('gemini-3-pro-preview', client);
        const runner = new AgentRunner({ model });
        runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });

        const res = await runner.run('lead', 'no wire ids');
        expect(res.output).toBe('done-noid');
        expect(sent).toHaveLength(3);

        const followUpContents = sent[2].contents as Content[];
        const modelTurn = followUpContents.find(
            (c) => c.role === 'model' && c.parts?.some((p) => p.functionCall),
        );
        expect(modelTurn?.parts?.map((p) => [p.functionCall?.id, p.thoughtSignature])).toEqual([
            [undefined, 'gemini-sig-noid'],
            [undefined, undefined],
        ]);
        const responseTurn = followUpContents.at(-1);
        expect(responseTurn?.parts).toHaveLength(2);
        // First response matches the valid first call; second matches the invalid second call.
        expect(responseTurn?.parts?.[0]?.functionResponse?.response).toMatchObject({
            output: expect.stringContaining('branch-ok'),
        });
        expect(responseTurn?.parts?.[1]?.functionResponse?.response).toMatchObject({
            error: expect.stringContaining('branches'),
        });
    });

    it('survives JSON round-trips mid-queue and resumes legacy single-pendingFork states', async () => {
        const model: Model = {
            id: 'mock',
            generate: async (req: ModelRequest): Promise<ModelResponse> => {
                const brief = branchPromptFrom(req);
                if (brief) {
                    const m = /branch "(\w+)"/.exec(brief);
                    return {
                        text: `done-${m?.[1]}`,
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                return {
                    text: 'resumed-ok',
                    toolCalls: [],
                    stopReason: 'stop',
                    usage: zeroUsage(),
                };
            },
        };
        const runner = new AgentRunner({ model });
        runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });
        const env: Kernel.KernelEnv = { services: runner.services };

        let state = await Kernel.createState({ agent: 'lead', input: 'start' }, env);
        state = await Kernel.applyLlmResponse(
            state,
            {
                text: '',
                toolCalls: [
                    {
                        id: 'f1',
                        name: 'fork',
                        signature: 'sig-1',
                        args: JSON.stringify({ branches: [{ name: 'a', instructions: 'do a' }] }),
                    },
                    {
                        id: 'f2',
                        name: 'fork',
                        args: JSON.stringify({ branches: [{ name: 'b', instructions: 'do b' }] }),
                    },
                ],
                stopReason: 'tool_calls',
                usage: zeroUsage(),
            },
            'mock',
            env,
            { registry: runner.registry },
        );

        // Both forks are tracked right after applyLlmResponse and survive JSON serialization.
        const roundTripped = JSON.parse(JSON.stringify(state)) as AgentState;
        expect(validateState(roundTripped)).toBe(true);
        expect(roundTripped.phase).toBe('awaiting_branches');
        expect(roundTripped.pendingFork).toEqual({ callId: 'f1', branches: ['a'] });
        expect(roundTripped.queuedForks).toEqual([{ callId: 'f2', branches: ['b'] }]);
        expect(Kernel.nextAction(roundTripped)).toMatchObject({ kind: 'fork', forkId: 'f1' });

        // Resuming from the persisted state executes both forks and completes the run.
        const resumed = await runner.resume(roundTripped);
        expect(resumed.output).toBe('resumed-ok');
        expect(
            resumed.state.trajectory.filter((n) => n.type === 'join').map((n) => n.callId),
        ).toEqual(['f1', 'f2']);

        // Legacy persisted state (only `pendingFork`, no `queuedForks` key) also resumes cleanly.
        const child = await Kernel.createChildState(roundTripped, 'f1', 'a', env);
        const afterFirst = await Kernel.applyJoin(
            roundTripped,
            'f1',
            [
                {
                    name: 'a',
                    status: 'ok',
                    output: 'manual-a',
                    usage: zeroUsage(),
                    childRunId: child.runId,
                    childState: child,
                },
            ],
            env,
        );
        expect(afterFirst.pendingFork).toEqual({ callId: 'f2', branches: ['b'] });
        expect(afterFirst.queuedForks).toBeUndefined();
        const legacy = JSON.parse(JSON.stringify(afterFirst)) as AgentState;
        delete legacy.queuedForks;
        const legacyRes = await runner.resume(legacy);
        expect(legacyRes.output).toBe('resumed-ok');
        expect(
            legacyRes.state.trajectory.filter((n) => n.type === 'join').map((n) => n.callId),
        ).toEqual(['f1', 'f2']);
    });

    it('stops before starting queued forks when aborted during the first fork', async () => {
        const ac = new AbortController();
        const started: string[] = [];
        const model: Model = {
            id: 'mock',
            generate: async (req: ModelRequest): Promise<ModelResponse> => {
                const brief = branchPromptFrom(req);
                if (brief) {
                    const m = /branch "(\w+)"/.exec(brief);
                    started.push(m?.[1] ?? '?');
                    ac.abort();
                    return {
                        text: 'partial',
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                return {
                    text: '',
                    toolCalls: [
                        {
                            id: 'f1',
                            name: 'fork',
                            signature: 'sig-1',
                            args: JSON.stringify({
                                branches: [{ name: 'first', instructions: 'do first' }],
                            }),
                        },
                        {
                            id: 'f2',
                            name: 'fork',
                            args: JSON.stringify({
                                branches: [{ name: 'second', instructions: 'do second' }],
                            }),
                        },
                    ],
                    stopReason: 'tool_calls',
                    usage: zeroUsage(),
                };
            },
        };

        const runner = new AgentRunner({ model });
        runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });

        const res = await runner.run('lead', 'abort mid-queue', { signal: ac.signal });
        expect(res.stopReason).toBe('aborted');
        expect(started).toEqual(['first']);
        expect(res.state.phase).toBe('awaiting_branches');
        expect(res.state.pendingFork).toEqual({ callId: 'f2', branches: ['second'] });
        expect(res.state.queuedForks).toBeUndefined();
    });

    it('keeps queued forks intact across partial joins on the active fork', async () => {
        const runner = new AgentRunner({ model: new CaptureModel() });
        runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });
        const env: Kernel.KernelEnv = { services: runner.services };

        let state = await Kernel.createState({ agent: 'lead', input: 'partial join' }, env);
        state = await Kernel.applyLlmResponse(
            state,
            {
                text: '',
                toolCalls: [
                    {
                        id: 'f1',
                        name: 'fork',
                        signature: 'sig-1',
                        args: JSON.stringify({
                            branches: [
                                { name: 'a', instructions: 'do a' },
                                { name: 'b', instructions: 'do b' },
                            ],
                        }),
                    },
                    {
                        id: 'f2',
                        name: 'fork',
                        args: JSON.stringify({
                            branches: [{ name: 'c', instructions: 'do c' }],
                        }),
                    },
                ],
                stopReason: 'tool_calls',
                usage: zeroUsage(),
            },
            'mock',
            env,
            { registry: runner.registry },
        );

        const childA = await Kernel.createChildState(state, 'f1', 'a', env);
        const childB = await Kernel.createChildState(state, 'f1', 'b', env);
        const childC = await Kernel.createChildState(state, 'f2', 'c', env);

        // Partial join on f1 leaves branch "b" pending and keeps f2 queued behind it.
        state = await Kernel.applyJoin(
            state,
            'f1',
            [
                {
                    name: 'a',
                    status: 'ok',
                    output: 'out-a',
                    usage: zeroUsage(),
                    childRunId: childA.runId,
                    childState: childA,
                },
            ],
            env,
        );
        expect(state.phase).toBe('awaiting_branches');
        expect(state.pendingFork).toEqual({ callId: 'f1', branches: ['b'] });
        expect(state.queuedForks).toEqual([{ callId: 'f2', branches: ['c'] }]);
        expect(Kernel.nextAction(state)).toMatchObject({
            kind: 'fork',
            forkId: 'f1',
            branches: [{ name: 'b' }],
        });

        // Finishing f1 promotes f2 to pendingFork and clears queuedForks.
        state = await Kernel.applyJoin(
            state,
            'f1',
            [
                {
                    name: 'b',
                    status: 'ok',
                    output: 'out-b',
                    usage: zeroUsage(),
                    childRunId: childB.runId,
                    childState: childB,
                },
            ],
            env,
        );
        expect(state.phase).toBe('awaiting_branches');
        expect(state.pendingFork).toEqual({ callId: 'f2', branches: ['c'] });
        expect(state.queuedForks).toBeUndefined();
        expect(Kernel.nextAction(state)).toMatchObject({
            kind: 'fork',
            forkId: 'f2',
            branches: [{ name: 'c' }],
        });

        // Finishing f2 returns to awaiting_llm with both pendingFork and queuedForks cleared.
        state = await Kernel.applyJoin(
            state,
            'f2',
            [
                {
                    name: 'c',
                    status: 'ok',
                    output: 'out-c',
                    usage: zeroUsage(),
                    childRunId: childC.runId,
                    childState: childC,
                },
            ],
            env,
        );
        expect(state.phase).toBe('awaiting_llm');
        expect(state.pendingFork).toBeUndefined();
        expect(state.queuedForks).toBeUndefined();
        expect(Kernel.nextAction(state)).toEqual({ kind: 'llm' });
    });

    it('preserves queued forks when a sibling tool call suspends and resumes after JSON round-trip', async () => {
        let parentFollowUp: ModelRequest | undefined;
        const askPerson = tool({
            name: 'ask_person',
            description: 'pauses for human approval',
            parameters: { type: 'object', properties: {} },
            execute: () => suspend({ reason: 'approval', message: 'approve?' }),
        });
        const model: Model = {
            id: 'mock',
            generate: async (req: ModelRequest): Promise<ModelResponse> => {
                const brief = branchPromptFrom(req);
                if (brief) {
                    const m = /branch "(\w+)"/.exec(brief);
                    return {
                        text: `done-${m?.[1]}`,
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                if (req.messages.some((m) => m.role === 'tool')) {
                    parentFollowUp = req;
                    return {
                        text: 'resumed-after-suspend',
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                return {
                    text: '',
                    toolCalls: [
                        { id: 't1', name: 'ask_person', args: '{}', signature: 'sig-suspend' },
                        {
                            id: 'f1',
                            name: 'fork',
                            args: JSON.stringify({
                                branches: [{ name: 'left', instructions: 'do left' }],
                            }),
                        },
                        {
                            id: 'f2',
                            name: 'fork',
                            args: JSON.stringify({
                                branches: [{ name: 'right', instructions: 'do right' }],
                            }),
                        },
                    ],
                    stopReason: 'tool_calls',
                    usage: zeroUsage(),
                };
            },
        };

        const runner = new AgentRunner({ model });
        runner.agent({ name: 'lead', instructions: 'LEAD', tools: [askPerson], fork: {} });

        const paused = await runner.run('lead', 'approve and fork');
        expect(paused.stopReason).toBe('suspended');
        expect(paused.state.pendingFork).toEqual({ callId: 'f1', branches: ['left'] });
        expect(paused.state.queuedForks).toEqual([{ callId: 'f2', branches: ['right'] }]);

        const persisted = JSON.parse(JSON.stringify(paused.state)) as AgentState;
        const resumed = await runner.resume(persisted, {
            answers: { t1: { status: 'resolved', payload: 'approved' } },
        });
        expect(resumed.stopReason).toBe('final');
        expect(resumed.output).toBe('resumed-after-suspend');

        const parentTurn = parentFollowUp?.messages.find(
            (m) => m.role === 'assistant' && m.toolCalls?.length,
        );
        expect(
            parentTurn?.role === 'assistant' &&
                parentTurn.toolCalls?.map((c) => [c.id, c.signature]),
        ).toEqual([
            ['t1', 'sig-suspend'],
            ['f1', undefined],
            ['f2', undefined],
        ]);
        expect(
            parentFollowUp?.messages.filter((m) => m.role === 'tool').map((m) => m.callId),
        ).toEqual(['t1', 'f1', 'f2']);
    });

    it('handles nested multiple fork calls inside a branch without interfering with the parent queue', async () => {
        let childFollowUp: ModelRequest | undefined;
        let parentFollowUp: ModelRequest | undefined;
        const model: Model = {
            id: 'mock',
            generate: async (req: ModelRequest): Promise<ModelResponse> => {
                const toolMsgs = req.messages.filter((m) => m.role === 'tool');
                // Grandchildren (nested branches) see their own assignment in the last assistant turn.
                const nestedBrief = toolMsgs.find(
                    (m) => m.name === 'fork' && /You are branch "sub[12]"/.test(m.content),
                );
                if (nestedBrief) {
                    const m = /branch "(sub[12])"/.exec(nestedBrief.content);
                    return {
                        text: `leaf-${m?.[1]}`,
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                // Branch "outer1" after its two nested forks join.
                if (toolMsgs.some((m) => m.callId === 'nf2')) {
                    childFollowUp = req;
                    return {
                        text: 'outer1-complete',
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                // Branch "outer1" opens two nested fork calls of its own.
                if (toolMsgs.some((m) => m.content.includes('You are branch "outer1"'))) {
                    return {
                        text: '',
                        toolCalls: [
                            {
                                id: 'nf1',
                                name: 'fork',
                                signature: 'sig-child',
                                args: JSON.stringify({
                                    branches: [{ name: 'sub1', instructions: 'nested 1' }],
                                }),
                            },
                            {
                                id: 'nf2',
                                name: 'fork',
                                args: JSON.stringify({
                                    branches: [{ name: 'sub2', instructions: 'nested 2' }],
                                }),
                            },
                        ],
                        stopReason: 'tool_calls',
                        usage: zeroUsage(),
                    };
                }
                // Branch "outer2" answers directly.
                if (toolMsgs.some((m) => m.content.includes('You are branch "outer2"'))) {
                    return {
                        text: 'outer2-complete',
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                // Parent follow-up after both outer forks join.
                if (toolMsgs.some((m) => m.callId === 'pf2')) {
                    parentFollowUp = req;
                    return {
                        text: 'nested-all-done',
                        toolCalls: [],
                        stopReason: 'stop',
                        usage: zeroUsage(),
                    };
                }
                // Initial parent call opens two outer forks.
                return {
                    text: '',
                    toolCalls: [
                        {
                            id: 'pf1',
                            name: 'fork',
                            signature: 'sig-parent',
                            args: JSON.stringify({
                                branches: [{ name: 'outer1', instructions: 'first outer' }],
                            }),
                        },
                        {
                            id: 'pf2',
                            name: 'fork',
                            args: JSON.stringify({
                                branches: [{ name: 'outer2', instructions: 'second outer' }],
                            }),
                        },
                    ],
                    stopReason: 'tool_calls',
                    usage: zeroUsage(),
                };
            },
        };

        const runner = new AgentRunner({ model });
        runner.agent({ name: 'lead', instructions: 'LEAD', fork: {} });

        const res = await runner.run('lead', 'nested multi-fork', { maxForkDepth: 2 });
        expect(res.output).toBe('nested-all-done');

        // Child preserved its own signed first nested fork call and got both nested joins.
        const childTurns = childFollowUp?.messages.filter(
            (m) => m.role === 'assistant' && m.toolCalls?.length,
        );
        const lastChildTurn = childTurns?.at(-1);
        expect(
            lastChildTurn?.role === 'assistant' &&
                lastChildTurn.toolCalls?.map((c) => [c.id, c.signature]),
        ).toEqual([
            ['nf1', 'sig-child'],
            ['nf2', undefined],
        ]);
        const childNestedResults = childFollowUp?.messages
            .filter((m) => m.role === 'tool')
            .slice(-2);
        expect(childNestedResults?.map((m) => m.callId)).toEqual(['nf1', 'nf2']);
        expect(childNestedResults?.[0]?.content).toContain('leaf-sub1');
        expect(childNestedResults?.[1]?.content).toContain('leaf-sub2');

        // Parent preserved its signed first outer fork call and got both outer joins.
        const parentTurn = parentFollowUp?.messages.find(
            (m) => m.role === 'assistant' && m.toolCalls?.length,
        );
        expect(
            parentTurn?.role === 'assistant' &&
                parentTurn.toolCalls?.map((c) => [c.id, c.signature]),
        ).toEqual([
            ['pf1', 'sig-parent'],
            ['pf2', undefined],
        ]);
        const parentResults = parentFollowUp?.messages.filter((m) => m.role === 'tool');
        expect(parentResults?.map((m) => m.callId)).toEqual(['pf1', 'pf2']);
        expect(parentResults?.[0]?.content).toContain('outer1-complete');
        expect(parentResults?.[1]?.content).toContain('outer2-complete');
    });
});
