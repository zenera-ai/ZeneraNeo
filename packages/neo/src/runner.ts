/** @zenera/neo execution driver for SDK and engine. AgentRunner.run and send start
 * turns, resume continues saved work, and modelSummarizer compresses handoffs. */
import type { z } from 'zod';
import type { OutputContract } from './contract.ts';
import { Agent, AgentRegistry, type AgentOptions } from './agent.ts';
import { describeArchitecture, type Architecture } from './architecture.ts';
import { classify, retryAfterMs, statusOf } from './embeddings/rate-limit.ts';
import {
    EventQueue,
    RunStream,
    type AgentEvent,
    type BranchRef,
    type CheckpointEvent,
    type EventBase,
    type PendingToolCall,
    type RetryNotice,
    type StreamDelta,
} from './events.ts';
import { ProviderError } from './failure.ts';
import { systemClock, type IdClock } from './ids.ts';
import * as Kernel from './kernel.ts';
import type { AgentFiles } from './tools/workspace.ts';
import type { MemoryIndex } from './memory/index.ts';
import { renderRecollection } from './memory/render.ts';
import type { Model, ModelRequest, ModelResponse } from './model.ts';
import { PayloadResolver, type Payload, type PayloadStore } from './payload.ts';
import { Services } from './services.ts';
import { activeSkillNames, type SkillProvider } from './skills.ts';
import { lastText, turns, type AgentState, type RunResult } from './state.ts';
import {
    lastOfType,
    projectMessages,
    type ForkNode,
    type HandoffNode,
    type TrajectoryNode,
} from './trajectory.ts';
import {
    isToolReturn,
    isToolSuspend,
    stringify,
    zeroUsage,
    type AnyTool,
    type Input,
    type ResumeAnswer,
    type SuspendSpec,
    type TokenUsage,
    type ToolEffect,
    type ToolOutcome,
} from './types.ts';

// ---------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------

/**
 * Collapsing history is two decisions, and they belong on different sides of
 * the I/O line: *which* nodes go (pure, so the kernel can stay pure) and *how*
 * they are rendered (a model call, so the driver owns it).
 */
export interface HandoffPolicy {
    /** nodes the outgoing agent leaves behind, or null to keep everything */
    select(state: AgentState, handoff: HandoffNode): TrajectoryNode[] | null;
}

export type Summary = string | { text: string; usage?: TokenUsage };

export interface Summarizer {
    summarize(nodes: TrajectoryNode[], reason: string, services: Services): Promise<Summary>;
}

export interface JoinPolicy {
    /** what the parent sees for this branch */
    summarize(child: AgentState, services: Services): Promise<string>;
    /** whether one branch's failure aborts the others */
    onBranchError?: 'continue' | 'abort_siblings';
}

const defaultJoinPolicy: JoinPolicy = {
    summarize: (child, services) => lastText(child, services.payloads),
    onBranchError: 'continue',
};

/** Used when no summarizer is configured: says what went, spends no tokens. */
const structuralSummarizer: Summarizer = {
    summarize(nodes, reason) {
        const counts = new Map<string, number>();
        for (const n of nodes) {
            counts.set(n.type, (counts.get(n.type) ?? 0) + 1);
        }
        const what = [...counts].map(([type, n]) => `${n}\u00d7 ${type}`).join(', ');
        return Promise.resolve(`[${reason}] ${nodes.length} earlier steps were dropped: ${what}.`);
    },
};

const SUMMARY_INSTRUCTIONS =
    'You compress an agent transcript. Rewrite the excerpt below as a short plain-text ' +
    'briefing that preserves every decision, fact and open question a successor would ' +
    'need. Do not add commentary and do not invent detail.';

/** A summarizer that asks a model, so the compaction node holds real prose. */
export function modelSummarizer(model: Model, instructions = SUMMARY_INSTRUCTIONS): Summarizer {
    return {
        async summarize(nodes, reason, services): Promise<Summary> {
            // The summarizer reads exactly what the model read.
            const { messages } = await projectMessages(nodes, services.payloads);
            const req: ModelRequest = {
                system: instructions,
                messages: [
                    ...messages,
                    {
                        role: 'user',
                        content: [{ type: 'text', text: `Summarize the above (${reason}).` }],
                    },
                ],
                tools: [],
                toolChoice: 'auto',
            };
            const res = await model.generate(req);
            return { text: res.text, usage: res.usage };
        },
    };
}

export interface RunnerOptions<TCtx = unknown> {
    /** default model for agents that do not pin their own */
    model?: Model;
    context?: TCtx;
    services?: Services;
    payloads?: PayloadStore | PayloadResolver;
    memory?: MemoryIndex;
    /** the agent's workspace, so files can be remembered and copied back */
    files?: AgentFiles;
    skills?: SkillProvider[];
    handoffPolicy?: HandoffPolicy;
    /** renders the nodes a policy selected; defaults to a structural note */
    summarizer?: Summarizer;
    joinPolicy?: JoinPolicy;
    /** use `Model.stream` when the model implements it (default: true) */
    stream?: boolean;
    /**
     * Store the exact request behind every `llm_call` node, so a finished run
     * can be inspected (see `renderRunReport`) instead of guessed at. Off by
     * default: it re-stores the whole projected transcript once per turn, which
     * is quadratic in run length and defeats the point of a compact state.
     */
    recordRequests?: boolean;
    clock?: IdClock;
    /**
     * Asked when a model call fails, before the run fails with it. Returning a
     * `SuspendSpec` suspends the run at that call instead (`site: 'llm'` in
     * `state.suspended`); resuming makes the call again. For refusals that
     * something outside the run can cure — a spending limit topped up. Also
     * asked when the auto-recall before a model call fails with a provider
     * error (its embedding is refused first); a suspension then waits at that
     * model call and resuming recalls again. Only asked on the trunk, never in
     * a fork branch, and only when nothing of the answer was streamed yet; an
     * abort is never offered.
     */
    onModelError?: ModelErrorHandler;
    /**
     * Asked before each tool call runs, after its `before_tool_call` event: a
     * guardrail. Nothing runs the call; `{ deny }` records the message as the
     * call's failed result without running it, so the model reads why;
     * `{ suspend }` suspends the run at the call as a tool's own `suspend` does,
     * and resuming with `rerun` runs it again — and asks again. In a fork branch
     * a suspend becomes a deny, as it does for tools. A hook that throws denies
     * the call: a check that could not be made must not let it through.
     */
    onToolCall?: ToolCallHook;
    /**
     * Told about each tool result once it is recorded, including answers to
     * suspended calls and denied calls. Not awaited: it cannot slow the run, and
     * what it throws or rejects with is dropped (the host's hook logs its own).
     */
    onToolResult?: ToolResultHook;
    /**
     * How long a model call that keeps failing for a reason that may pass (a
     * 5xx, a dropped connection, a 429) is made again before the run stops.
     * Each wait is announced with a `model_retry` event. A run that runs out of
     * patience stops `failed` with `state.stalled` set, at that call, so
     * `runner.resume` makes it again.
     */
    modelRetry?: ModelRetryPolicy;
    /**
     * Text the host adds to every agent's system prompt, after the derived parts (skill index),
     * e.g. what the platform lets the run reach. Part of the rendered prompt, so a change makes
     * a new `system_prompt` node the same way a config edit does.
     */
    hostInstructions?: readonly string[];
}

/** See `RunnerOptions.modelRetry`. */
export interface ModelRetryPolicy {
    /**
     * how long a call may keep failing, from its first attempt (default 15
     * minutes); 0: neither retried nor stalled, the error ends the run
     */
    windowMs?: number;
    /** the wait after the first failure, doubling after each (default 5 s) */
    initialMs?: number;
    /** the longest wait between attempts (default 60 s) */
    maxMs?: number;
}

const DEFAULT_MODEL_RETRY: Required<ModelRetryPolicy> = {
    windowMs: 15 * 60_000,
    initialMs: 5_000,
    maxMs: 60_000,
};

/** What `onModelError` is told about the call that failed. */
export interface ModelErrorContext {
    /** the suspension's id if it suspends: `llm:<n>`, `n` being the model calls made so far */
    callId: string;
    /** the refused model's id: the model call's, or the recall embedding's */
    model: string;
    state: AgentState;
}

export type ModelErrorHandler = (
    err: unknown,
    ctx: ModelErrorContext,
) => SuspendSpec | undefined | Promise<SuspendSpec | undefined>;

/** A tool call as a guardrail sees it: its arguments as the model wrote them. */
export interface ToolCallInfo {
    callId: string;
    name: string;
    /** the arguments' JSON text, unparsed (it may not be valid JSON) */
    args: string;
}

/** What `onToolCall` is told. */
export interface ToolCallContext {
    call: ToolCallInfo;
    /**
     * Every call of the model answer this one belongs to that has not run yet,
     * this one included, in order: a guardrail can judge them together.
     */
    answerCalls: ToolCallInfo[];
    state: AgentState;
    /** set inside a fork branch, where a suspend becomes a deny */
    branch?: BranchRef;
    /** the text of a payload in `state` (a node's prompt, content, result or summary) */
    text(p: Payload): Promise<string>;
    /**
     * The editor's guardrails files that hold for the current agent (`agents/*-guardrails.md`,
     * `AgentProject.guardrails`), when the host loaded a project; the engine fills it in.
     */
    guardrails?: readonly { file: string; tools: string[]; levels: string[]; text: string }[];
}

/** Nothing: run it. */
export type ToolCallVerdict = undefined | { suspend: SuspendSpec } | { deny: string };

export type ToolCallHook = (ctx: ToolCallContext) => ToolCallVerdict | Promise<ToolCallVerdict>;

/** A recorded tool result as a guardrail sees it. */
export interface ToolResultInfo {
    /** the `tool_result` node's id */
    nodeId: string;
    callId: string;
    name: string;
    output: string;
    isError: boolean;
}

export type ToolResultHook = (
    result: ToolResultInfo,
    ctx: { state: AgentState; branch?: BranchRef },
) => void | Promise<void>;

/** What the model is told when a guardrail check itself failed. */
export const GUARD_FAILED_MESSAGE =
    'error: the guardrail check for this call failed, so it did not run; try again later';

export interface RunOptions<T = string, TCtx = unknown> {
    /** New work items only. The validated envelope is in state.work.outcome. */
    contract?: OutputContract;
    context?: TCtx;
    /** typed result: the schema drives both validation and `RunResult<T>` */
    output?: z.ZodType<T>;
    signal?: AbortSignal;
    maxForkDepth?: number;
}

export interface ResumeOptions<T = string, TCtx = unknown> extends RunOptions<T, TCtx> {
    /**
     * Answers to the calls the run is suspended on, by call id. A suspended call
     * without an answer stays suspended: the run stops again at once.
     */
    answers?: Record<string, ResumeAnswer>;
    /** See `SendOptions.interrupted`. */
    interrupted?: readonly string[];
}

export interface SendOptions<T = string, TCtx = unknown> extends RunOptions<T, TCtx> {
    /**
     * Pending calls of a run that stopped part-way (`stoppedMidRun`) which must
     * not run again: each gets `INTERRUPTED_MESSAGE` as an error result before
     * the run goes on. Ids that are not pending, or wait on a person, are ignored.
     */
    interrupted?: readonly string[];
}

/** What a new message says to a call still waiting for a person. */
export const SUPERSEDED_MESSAGE =
    'cancelled: the user sent a new message instead of answering this; continue without it';

/** The result of a call that a stopped run cut off (`SendOptions.interrupted`). */
export const INTERRUPTED_MESSAGE =
    'error: the run stopped (a restart) before this call returned; it may or may not have ' +
    'taken effect. Check before doing it again.';

/** Internal: what a branch driver needs on top of the caller's options. */
interface DriveOptions<T, TCtx> extends RunOptions<T, TCtx> {
    branch?: BranchRef;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/**
 * The driver: it owns all nondeterminism and all I/O, and calls the kernel to
 * advance the state. Every checkpoint event carries a complete snapshot, so a
 * consumer can persist it and later `resume()` from exactly that point.
 *
 * Only work items have a model-call and output-repair budget.
 */
export class AgentRunner<TCtx = unknown> {
    readonly registry = new AgentRegistry<TCtx>();
    readonly services: Services;
    readonly #model?: Model;
    readonly #context?: TCtx;
    readonly #handoffPolicy?: HandoffPolicy;
    readonly #summarizer: Summarizer;
    readonly #joinPolicy: JoinPolicy;
    readonly #stream: boolean;
    readonly #recordRequests: boolean;
    readonly #clock: IdClock;
    readonly #onModelError?: ModelErrorHandler;
    readonly #onToolCall?: ToolCallHook;
    readonly #onToolResult?: ToolResultHook;
    readonly #retry: Required<ModelRetryPolicy>;
    readonly #hostInstructions: readonly string[];

    constructor(opts: RunnerOptions<TCtx> = {}) {
        this.#model = opts.model;
        this.#context = opts.context;
        this.#clock = opts.clock ?? systemClock;
        this.#onModelError = opts.onModelError;
        this.#onToolCall = opts.onToolCall;
        this.#onToolResult = opts.onToolResult;
        this.#retry = { ...DEFAULT_MODEL_RETRY, ...opts.modelRetry };
        this.#hostInstructions = (opts.hostInstructions ?? []).filter(Boolean);
        this.services =
            opts.services ??
            new Services({
                payloads: opts.payloads,
                memory: opts.memory,
                files: opts.files,
                skills: opts.skills,
                clock: this.#clock,
            });
        this.#handoffPolicy = opts.handoffPolicy;
        this.#summarizer = opts.summarizer ?? structuralSummarizer;
        this.#joinPolicy = opts.joinPolicy ?? defaultJoinPolicy;
        this.#stream = opts.stream ?? true;
        this.#recordRequests = opts.recordRequests ?? false;
    }

    /** Registers agents; chainable. */
    add(...agents: Agent<TCtx>[]): this {
        this.registry.add(...agents);
        return this;
    }

    /** Creates + registers + returns an agent in one call. */
    agent(opts: AgentOptions<TCtx>): Agent<TCtx> {
        return this.registry.agent(opts);
    }

    get(name: string): Agent<TCtx> {
        return this.registry.get(name);
    }

    /**
     * The declared wiring as plain JSON: agents, their tools, skills, memory
     * and hand-offs. It lives here rather than on the registry because three
     * of those answers are the runner's: the fallback model, the skill
     * catalogs behind `services`, and the context that resolves memory scopes.
     */
    describe(): Promise<Architecture> {
        return describeArchitecture(this.registry, {
            services: this.services,
            defaultModel: this.#model,
            context: this.#context,
        });
    }

    /**
     * Starts a new run. State creation is explicit inside, so the first event a
     * consumer sees (`run_created`) already carries a persistable snapshot.
     */
    run<T = string>(
        agent: Agent<TCtx> | string,
        input?: Input,
        opts: RunOptions<T, TCtx> = {},
    ): RunStream<T> {
        // Generators are lazy: nothing executes until the stream is iterated or
        // awaited, so building a RunStream costs nothing.
        return new RunStream<T>(this.#start(agent, input, opts));
    }

    /**
     * Continues a persisted run from its own snapshot. A run that stopped
     * `suspended` continues once `answers` answer its suspended calls; one that
     * stalled at a model call (`state.stalled`) makes that call again.
     */
    resume<T = string>(state: AgentState, opts: ResumeOptions<T, TCtx> = {}): RunStream<T> {
        return new RunStream<T>(this.#resumeAndDrive(state, opts));
    }

    /**
     * Adds a follow-up message to a finished (or paused) run and continues it.
     * Calls still suspended are cancelled first: the person chose to say
     * something else rather than answer them.
     */
    send<T = string>(
        state: AgentState,
        input: Input,
        opts: SendOptions<T, TCtx> = {},
    ): RunStream<T> {
        return new RunStream<T>(this.#sendAndDrive(state, input, opts));
    }

    async *#resumeAndDrive<T>(
        state: AgentState,
        opts: ResumeOptions<T, TCtx>,
    ): AsyncGenerator<AgentEvent, RunResult<T>> {
        if (opts.contract !== undefined) throw new Error('cannot replace a contract on resume');
        if (state.work || state.spec.contract) Kernel.checkOutputSchema(state, this.#env(opts));
        // Declining to wait for the model ends the run: there is no call result
        // to hand the model, and the next message continues the conversation.
        const declined = (state.suspended ?? []).some(
            (s) => s.site === 'llm' && opts.answers?.[s.callId]?.status === 'cancelled',
        );
        const closed = yield* this.#interrupt(state, opts.interrupted ?? [], opts);
        const answered = yield* this.#answer(closed, opts.answers ?? {}, opts);
        if (declined) {
            return yield* this.#finish(answered, undefined, 'aborted');
        }
        return yield* this.#drive(answered, opts);
    }

    async *#sendAndDrive<T>(
        state: AgentState,
        input: Input,
        opts: SendOptions<T, TCtx>,
    ): AsyncGenerator<AgentEvent, RunResult<T>> {
        if (state.work || opts.contract) {
            if (
                !opts.contract ||
                opts.output ||
                (state.phase !== 'done' && state.phase !== 'failed')
            ) {
                throw new Error('a work item requires a new contract and a finished prior turn');
            }
        }
        const closed = yield* this.#interrupt(state, opts.interrupted ?? [], opts);
        const cancel: Record<string, ResumeAnswer> = {};
        for (const s of closed.suspended ?? []) {
            cancel[s.callId] = { status: 'cancelled', message: SUPERSEDED_MESSAGE };
        }
        const answered = yield* this.#answer(closed, cancel, opts);
        const next = await Kernel.applyUserInput(
            answered,
            input,
            this.#env(opts),
            false,
            opts.contract,
        );
        if (opts.contract) yield tag(next, undefined, { type: 'run_created', state: next });
        return yield* this.#drive(next, opts);
    }

    /** Gives each cut-off call (`SendOptions.interrupted`) its error result. */
    async *#interrupt<T>(
        initial: AgentState,
        callIds: readonly string[],
        opts: RunOptions<T, TCtx>,
    ): AsyncGenerator<AgentEvent, AgentState> {
        const env = this.#env(opts);
        const waiting = new Set((initial.suspended ?? []).map((s) => s.callId));
        let state = initial;
        for (const callId of callIds) {
            if (!state.pendingToolCalls.includes(callId) || waiting.has(callId)) {
                continue;
            }
            const was = state;
            state = await Kernel.applyToolResult(
                state,
                callId,
                { output: INTERRUPTED_MESSAGE, isError: true },
                env,
            );
            const node = appended(was, state).find((n) => n.type === 'tool_result');
            if (node) {
                yield tag(state, undefined, { type: 'after_tool_call', state, node });
                this.#toolResult(node, state, undefined);
            }
        }
        return state;
    }

    /** Applies answers to suspended calls; answers to anything else are ignored. */
    async *#answer<T>(
        initial: AgentState,
        answers: Record<string, ResumeAnswer>,
        opts: RunOptions<T, TCtx>,
    ): AsyncGenerator<AgentEvent, AgentState> {
        const env = this.#env(opts);
        let state = initial;
        for (const s of initial.suspended ?? []) {
            const answer = answers[s.callId];
            if (!answer) {
                continue;
            }
            // A model call has no result to give: any answer lets it be made again
            // (a cancel then ends the run, in #resumeAndDrive; a new message is
            // simply what the call now answers).
            if (s.site === 'llm' || (answer.status === 'resolved' && 'rerun' in answer)) {
                state = Kernel.releaseSuspension(state, s.callId);
                continue;
            }
            const outcome: ToolOutcome =
                answer.status === 'resolved'
                    ? { output: stringify(answer.payload), isError: false }
                    : { output: answer.message ?? 'cancelled: nobody answered', isError: true };
            const was = state;
            state = await Kernel.applyToolResult(state, s.callId, outcome, env);
            const node = appended(was, state).find((n) => n.type === 'tool_result');
            if (node) {
                yield tag(state, undefined, { type: 'after_tool_call', state, node });
                this.#toolResult(node, state, undefined);
            }
        }
        return state;
    }

    /** Asks the `onToolCall` hook about `call`; nothing when there is no hook. */
    async #checkToolCall(
        state: AgentState,
        call: PendingToolCall,
        answer: readonly PendingToolCall[],
        branch: BranchRef | undefined,
    ): Promise<ToolCallVerdict> {
        const hook = this.#onToolCall;
        if (!hook) {
            return undefined;
        }
        let verdict: ToolCallVerdict;
        try {
            const infos = await Promise.all(
                answer.map(async (c) => ({
                    callId: c.callId,
                    name: c.name,
                    args: await this.services.payloads.get(c.args),
                })),
            );
            const info = infos.find((c) => c.callId === call.callId) ?? {
                callId: call.callId,
                name: call.name,
                args: await this.services.payloads.get(call.args),
            };
            verdict = await hook({
                call: info,
                answerCalls: infos,
                state,
                branch,
                text: (p) => this.services.payloads.get(p),
            });
        } catch (e) {
            return {
                deny: `${GUARD_FAILED_MESSAGE} (${e instanceof Error ? e.message : String(e)})`,
            };
        }
        if (verdict && 'suspend' in verdict && branch) {
            return {
                deny:
                    `error: ${call.name} needs a person and cannot wait inside a fork branch` +
                    (verdict.suspend.message ? `: ${verdict.suspend.message}` : ''),
            };
        }
        return verdict;
    }

    /** Tells the `onToolResult` hook about a recorded result, without waiting for it. */
    #toolResult(node: TrajectoryNode, state: AgentState, branch: BranchRef | undefined): void {
        const hook = this.#onToolResult;
        if (!hook || node.type !== 'tool_result') {
            return;
        }
        void (async () => {
            const output = await this.services.payloads.get(node.result);
            await hook(
                {
                    nodeId: node.id,
                    callId: node.callId,
                    name: node.name,
                    output,
                    isError: node.isError,
                },
                { state, branch },
            );
        })().catch(() => {
            // Dropped on purpose (see RunnerOptions.onToolResult): the host's hook logs its own.
        });
    }

    #env<T>(opts: RunOptions<T, TCtx>): Kernel.KernelEnv {
        return {
            services: this.services,
            output: opts.output as z.ZodType | undefined,
            clock: this.#clock,
            ...(this.#hostInstructions.length ? { hostInstructions: this.#hostInstructions } : {}),
        };
    }

    async *#start<T>(
        agent: Agent<TCtx> | string,
        input: Input | undefined,
        opts: RunOptions<T, TCtx>,
    ): AsyncGenerator<AgentEvent, RunResult<T>> {
        const name = typeof agent === 'string' ? agent : agent.name;
        this.registry.get(name);
        const state = await Kernel.createState<T, TCtx>(
            {
                agent: name,
                input,
                context: (opts.context ?? this.#context) as TCtx,
                output: opts.output,
                contract: opts.contract,
                maxForkDepth: opts.maxForkDepth,
            },
            this.#env(opts),
        );
        yield tag(state, undefined, { type: 'run_created', state });
        return yield* this.#drive(state, opts);
    }

    /**
     * The loop. `state` is reassigned rather than mutated: every kernel call
     * returns a fresh object, so the snapshot inside an already-emitted event
     * stays valid.
     */
    async *#drive<T>(
        initial: AgentState,
        opts: DriveOptions<T, TCtx>,
    ): AsyncGenerator<AgentEvent, RunResult<T>> {
        const env = this.#env(opts);
        Kernel.checkOutputSchema(initial, env);
        const branch = opts.branch;
        const signal = opts.signal;
        // A run that stalled at a model call goes on from it (a retry, or a new message).
        let state = Kernel.clearStall(initial);

        for (;;) {
            if (signal?.aborted) {
                return yield* this.#finish(state, branch, 'aborted');
            }
            if (state.work && state.phase === 'failed')
                return yield* this.#finish(state, branch, 'failed');
            const action = Kernel.nextAction(state);

            switch (action.kind) {
                case 'done':
                    return yield* this.#finish(state, branch, 'final');

                case 'llm': {
                    // Waiting on this very call (a resume that did not answer it).
                    if (state.suspended?.some((s) => s.site === 'llm')) {
                        return yield* this.#finish(state, branch, 'suspended');
                    }
                    state = await Kernel.applySystemPrompt(state, this.registry, env);
                    state = await this.#preload(state, env);
                    try {
                        state = await this.#autoRecall(state, env);
                    } catch (err) {
                        // The recall's embedding is the turn's first provider call, so a
                        // spending limit refuses it before the model call: it may wait like
                        // that call. A failed recall leaves no node, so resuming recalls again.
                        const spec =
                            branch || signal?.aborted || !(err instanceof ProviderError)
                                ? undefined
                                : await this.#onModelError?.(err, {
                                      callId: modelCallId(state),
                                      model: err.site.model,
                                      state,
                                  });
                        if (!spec) {
                            throw err;
                        }
                        state = Kernel.applyModelSuspension(
                            state,
                            { callId: modelCallId(state), name: this.#modelFor(state).id },
                            spec,
                            this.#clock.now(),
                        );
                        return yield* this.#finish(state, branch, 'suspended');
                    }
                    if (!state.work) yield tag(state, branch, { type: 'before_llm_call', state });

                    const req = await Kernel.buildRequest(state, this.registry, env);
                    const digest = Kernel.requestDigest(req);
                    const model = this.#modelFor(state);

                    const firstTry = Date.now();
                    let attempt = 1;
                    let res: ModelResponse | undefined;
                    while (!res) {
                        // Reserve every provider attempt before I/O, including automatic retries.
                        if (state.work && state.spec.contract) {
                            if (state.work.modelCalls >= state.spec.contract.maxModelCalls) {
                                return yield* this.#finish(
                                    Kernel.applyFailure(
                                        state,
                                        'output contract model-call budget exhausted',
                                    ),
                                    branch,
                                    'failed',
                                );
                            }
                            state = {
                                ...state,
                                work: { ...state.work, modelCalls: state.work.modelCalls + 1 },
                            };
                            yield tag(state, branch, { type: 'before_llm_call', state });
                        }
                        const deltas = new EventQueue<AgentEvent>();
                        let streamed = 0;
                        const call = (
                            this.#stream && model.stream
                                ? model.stream({ ...req, signal }, (d: StreamDelta) => {
                                      streamed++;
                                      deltas.push(tag(state, branch, d));
                                  })
                                : model.generate({ ...req, signal })
                        ).finally(() => deltas.close());
                        // Deltas arrive in a callback, which a generator cannot
                        // yield from; draining the queue while the call is in
                        // flight bridges the two.
                        yield* deltas.drain();
                        try {
                            res = await call;
                        } catch (err) {
                            // The provider may be back soon: the same call
                            // again, after telling whoever watches. A stream
                            // that broke mid-answer is made again from the
                            // start, under the same policy: nothing of it
                            // reached the state (no tool ran, nothing was
                            // recorded), so only the screen has to forget it.
                            // Each restart bills the tokens again; the window
                            // bounds how many there are.
                            const transient = !signal?.aborted && classify(err) !== 'fatal';
                            const delay = transient
                                ? nextRetryDelay(this.#retry, attempt, err)
                                : undefined;
                            const again =
                                delay !== undefined &&
                                Date.now() - firstTry + delay <= this.#retry.windowMs;
                            const stall =
                                !again && transient && !branch && this.#retry.windowMs > 0;
                            if (streamed && (again || stall)) {
                                yield tag(state, branch, {
                                    type: 'model_output_discarded',
                                    error: errorText(err),
                                    model: model.id,
                                });
                            }
                            if (again) {
                                yield tag(state, branch, {
                                    type: 'model_retry',
                                    attempt,
                                    error: errorText(err),
                                    status: statusOf(err),
                                    retryAt: new Date(Date.now() + delay).toISOString(),
                                    model: model.id,
                                    ...(streamed ? { restart: true } : {}),
                                });
                                await pause(delay, signal);
                                if (signal?.aborted) {
                                    return yield* this.#finish(state, branch, 'aborted');
                                }
                                attempt++;
                                continue;
                            }
                            // Waiting is only sound while nothing of the answer is
                            // on screen; otherwise the call would be shown twice.
                            const spec =
                                branch || streamed || signal?.aborted
                                    ? undefined
                                    : await this.#onModelError?.(err, {
                                          callId: modelCallId(state),
                                          model: model.id,
                                          state,
                                      });
                            if (spec) {
                                state = Kernel.applyModelSuspension(
                                    state,
                                    { callId: modelCallId(state), name: model.id },
                                    spec,
                                    this.#clock.now(),
                                );
                                return yield* this.#finish(state, branch, 'suspended');
                            }
                            // Out of patience with a provider that may yet come
                            // back: the run stops at this call, kept, so `retry`
                            // makes it again rather than the message being lost.
                            if (stall) {
                                state = Kernel.applyStall(state, {
                                    callId: modelCallId(state),
                                    model: model.id,
                                    at: this.#clock.now(),
                                    attempts: attempt,
                                    error: `${errorText(err)} (gave up after ${attempt} attempt${attempt === 1 ? '' : 's'} in ${elapsed(Date.now() - firstTry)})`,
                                });
                                return yield* this.#finish(state, branch, 'failed');
                            }
                            throw err;
                        }
                    }
                    if (attempt > 1) {
                        yield tag(state, branch, {
                            type: 'model_retry_recovered',
                            attempts: attempt,
                        });
                    }

                    const before = state;
                    state = await Kernel.applyLlmResponse(state, res, model.id, env, {
                        digest,
                        request: this.#recordRequests ? req : undefined,
                        registry: this.registry,
                        ref: model.ref,
                    });
                    const node = appended(before, state).find((n) => n.type === 'llm_call');
                    if (node) {
                        yield tag(state, branch, { type: 'after_llm_call', state, node });
                    }
                    break;
                }

                case 'tools': {
                    // A suspended call waits for `resume`; when nothing else is left
                    // to run, the run stops here and says what it waits for.
                    const waiting = new Set((state.suspended ?? []).map((x) => x.callId));
                    const runnable = action.calls.filter((c) => !waiting.has(c.callId));
                    if (!runnable.length) {
                        return yield* this.#finish(state, branch, 'suspended');
                    }
                    const tools = await Kernel.resolveTools(state, this.registry, env);
                    for (const call of runnable) {
                        yield tag(state, branch, { type: 'before_tool_call', state, call });
                        const was = state;
                        const verdict = await this.#checkToolCall(
                            state,
                            call,
                            runnable.slice(runnable.indexOf(call)),
                            branch,
                        );
                        const ran =
                            verdict && 'deny' in verdict
                                ? { output: verdict.deny, isError: true }
                                : verdict && 'suspend' in verdict
                                  ? verdict
                                  : await this.#runTool(state, tools, call, opts);
                        if ('suspend' in ran) {
                            state = Kernel.applySuspension(
                                state,
                                call,
                                ran.suspend,
                                this.#clock.now(),
                            );
                            continue;
                        }
                        const outcome = ran;
                        state = await Kernel.applyToolResult(state, call.callId, outcome, env);
                        const added = appended(was, state);
                        const node = added.find((n) => n.type === 'tool_result');
                        if (node) {
                            yield tag(state, branch, { type: 'after_tool_call', state, node });
                            this.#toolResult(node, state, branch);
                        }
                        const handoff = added.find((n) => n.type === 'handoff');
                        if (handoff) {
                            if (!state.work)
                                state = await this.#compactHandoff(state, handoff, env);
                            yield tag(state, branch, {
                                type: 'handoff',
                                state,
                                from: handoff.from,
                                to: handoff.to,
                            });
                        }
                    }
                    break;
                }

                case 'fork': {
                    const fork = state.trajectory.find(
                        (n): n is ForkNode => n.type === 'fork' && n.callId === action.forkId,
                    );
                    if (fork) {
                        yield tag(state, branch, { type: 'before_fork', state, node: fork });
                    }
                    const results = yield* this.#runBranches(state, action, opts);
                    const before = state;
                    state = await Kernel.applyJoin(state, action.forkId, results, env);
                    const node = appended(before, state).find((n) => n.type === 'join');
                    if (node) {
                        yield tag(state, branch, { type: 'after_join', state, node });
                    }
                    break;
                }
            }
        }
    }

    /**
     * Branches really run in parallel — each has its own model calls and its own
     * tool executions. Their events are interleaved into the parent stream but
     * stay demultiplexable through the `branch` tag, while their trajectories
     * remain separate and ordered.
     */
    async *#runBranches<T>(
        parent: AgentState,
        action: Extract<Kernel.NextAction, { kind: 'fork' }>,
        opts: DriveOptions<T, TCtx>,
    ): AsyncGenerator<AgentEvent, Kernel.BranchResult[]> {
        const env = this.#env(opts);
        const queue = new EventQueue<AgentEvent>();
        const siblings = new AbortController();
        const signal =
            this.#joinPolicy.onBranchError === 'abort_siblings'
                ? anySignal(opts.signal, siblings.signal)
                : opts.signal;

        const tasks = action.branches.map(async (plan): Promise<Kernel.BranchResult> => {
            const child = await Kernel.createChildState(parent, action.forkId, plan.name, env);
            const ref: BranchRef = {
                forkId: action.forkId,
                name: plan.name,
                runId: child.runId,
                depth: child.spec.forkDepth,
            };
            queue.push(
                tag(parent, opts.branch, {
                    type: 'branch_started',
                    state: parent,
                    child: ref,
                    childState: child,
                }),
            );
            // Branches are plain runs: tools, handoffs, memory, skills and even
            // nested forks work inside them exactly as on the trunk.
            const gen = this.#drive(child, {
                ...opts,
                output: undefined,
                signal,
                branch: ref,
            } as DriveOptions<string, TCtx>);

            let result: RunResult<string> | undefined;
            let error: string | undefined;
            try {
                for (;;) {
                    const step = await gen.next();
                    if (step.done) {
                        result = step.value;
                        break;
                    }
                    queue.push(step.value);
                }
            } catch (e) {
                error = e instanceof Error ? e.message : String(e);
                if (this.#joinPolicy.onBranchError === 'abort_siblings') {
                    siblings.abort();
                }
            }

            const childState = result?.state ?? child;
            const status: Kernel.BranchResult['status'] = error
                ? 'error'
                : result?.stopReason === 'aborted'
                  ? 'aborted'
                  : 'ok';
            queue.push(
                tag(parent, opts.branch, {
                    type: 'branch_finished',
                    state: parent,
                    child: ref,
                    childState,
                    status,
                }),
            );
            return {
                name: plan.name,
                status,
                output:
                    status === 'ok'
                        ? await this.#joinPolicy.summarize(childState, this.services)
                        : (error ?? ''),
                error,
                usage: childState.usage ?? zeroUsage(),
                childRunId: child.runId,
                childState,
            };
        });

        const all = Promise.all(tasks).finally(() => queue.close());
        yield* queue.drain();
        return await all;
    }

    /**
     * Collapses what the outgoing agent left behind. The nodes stay in the
     * trajectory; only the projection replaces them with the summary.
     */
    async #compactHandoff(
        state: AgentState,
        handoff: HandoffNode,
        env: Kernel.KernelEnv,
    ): Promise<AgentState> {
        const nodes = this.#handoffPolicy?.select(state, handoff);
        if (!nodes?.length) {
            return state;
        }
        const summary = await this.#summarizer.summarize(nodes, 'handoff_noise', this.services);
        const { text, usage } =
            typeof summary === 'string' ? { text: summary, usage: undefined } : summary;
        return Kernel.applyCompaction(
            state,
            { covers: nodes.map((n) => n.id), summary: text, reason: 'handoff_noise', usage },
            env,
        );
    }

    /**
     * Activates the current agent's `preload` skills, if they are not active
     * already.
     *
     * Preloading is not a second mechanism: it appends the same `load_skills`
     * node the `skill_load` tool does, so a preloaded skill and a
     * model-loaded one are indistinguishable downstream — same projection,
     * same unlocked tools.
     *
     * Checked before every call rather than once at `createState`, because
     * `activeSkillNames` is scoped to the *current* agent. That one placement
     * buys four behaviours: loaded before the first call; skipped with no I/O
     * on every later turn; applied afresh when a hand-off makes another agent
     * current, without inheriting the outgoing agent's set; and re-applied if
     * compaction drops the activation. Self-healing for the same reason the
     * tool gate is — both read the projected trajectory rather than a snapshot
     * taken once.
     *
     * The node lands at the head of the transcript and never moves, so it sits
     * inside the cached prefix from turn 0 — strictly cheaper than the model
     * reaching for `skill_load` after its first reply.
     *
     * A name the catalog does not know throws. That is a configuration error,
     * and callers that build agents from a file are expected to have validated
     * it at load time rather than discovering it mid-run.
     */
    async #preload(state: AgentState, env: Kernel.KernelEnv): Promise<AgentState> {
        const binding = this.registry.get(state.agentName).skills;
        if (!binding?.preload?.length) {
            return state;
        }
        const active = activeSkillNames(state);
        const missing = binding.preload.filter((n) => !active.has(n));
        if (!missing.length) {
            return state;
        }
        const provider = this.services.skillProvider(binding.provider);
        const skills = await Promise.all(missing.map((n) => provider.load(n)));
        return Kernel.applySkillLoad(state, binding.provider, skills, env);
    }

    /**
     * Auto-recall runs after new user input and after a hand-off, not before
     * every call: recalling on every turn costs tokens and defeats prompt
     * caching for a marginal gain.
     */
    async #autoRecall(state: AgentState, env: Kernel.KernelEnv): Promise<AgentState> {
        const memory = this.services.memory;
        const binding = this.registry.get(state.agentName).memoryBinding(state.context as TCtx);
        if (!memory || !binding?.autoRecall || binding.autoRecall.query === 'none') {
            return state;
        }
        if (!shouldRecall(state)) {
            return state;
        }
        const input = Kernel.lastUserInput(state);
        if (!input) {
            return state;
        }
        const parts = await Promise.all(
            input.content.map((p) =>
                p.type === 'text' ? this.services.payloads.get(p.text) : Promise.resolve(''),
            ),
        );
        const text = parts.filter(Boolean).join('\n');
        if (!text) {
            return state;
        }

        const query = { text, limit: binding.autoRecall.limit };
        const rec = await memory.search(query, binding.sees);
        const content = renderRecollection(rec);
        if (!content) {
            return state;
        }
        return Kernel.applyMemoryEffect(
            state,
            {
                kind: 'recall',
                query,
                seeds: [...rec.seeds],
                nodes: rec.nodes.map((n) => ({
                    id: n.node.id,
                    kind: n.node.kind,
                    score: n.score,
                })),
                edges: [...rec.edges],
                content,
            },
            env,
        );
    }

    /**
     * Failure-tolerant on purpose: an unknown tool, malformed arguments or a
     * throwing implementation are all reported back to the model as ordinary
     * tool output, so an otherwise recoverable run continues.
     */
    async #runTool<T>(
        state: AgentState,
        tools: AnyTool<TCtx>[],
        call: PendingToolCall,
        opts: DriveOptions<T, TCtx>,
    ): Promise<ToolOutcome | { suspend: SuspendSpec }> {
        const started = Date.now();
        const fail = (output: string): ToolOutcome => ({
            output,
            isError: true,
            durationMs: Date.now() - started,
        });

        const def = tools.find((t) => t.name === call.name);
        if (!def) {
            return fail(`error: unknown tool "${call.name}"`);
        }
        const raw = await this.services.payloads.get(call.args);
        let args: unknown;
        try {
            args = JSON.parse(raw || '{}');
        } catch (e) {
            return fail(`error: arguments are not valid JSON: ${String(e)}`);
        }
        if (typeof args !== 'object' || args === null || Array.isArray(args)) {
            return fail(`error: arguments to ${def.name} must be a JSON object`);
        }
        const missing = (def.parameters.required ?? []).filter(
            (k) => (args as Record<string, unknown>)[k] == null,
        );
        if (missing.length) {
            return fail(`error: ${def.name} is missing required arguments: ${missing.join(', ')}`);
        }
        try {
            const out = await def.execute(args, {
                ctx: state.context as TCtx,
                state,
                agent: this.registry.get(state.agentName),
                callId: call.callId,
                services: this.services,
                signal: opts.signal,
            });
            if (isToolSuspend(out)) {
                // A branch runs alongside its siblings and is joined when all end:
                // there is no run of its own to stop and resume.
                // Its message still reaches the model, which can pass it on.
                return opts.branch
                    ? fail(
                          `error: ${def.name} needs a person and cannot wait inside a fork branch` +
                              (out.spec.message ? `: ${out.spec.message}` : ''),
                      )
                    : { suspend: out.spec };
            }
            const effects: ToolEffect[] = isToolReturn(out) ? out.effects : [];
            const value = isToolReturn(out) ? out.output : out;
            return {
                output: stringify(value),
                isError: false,
                durationMs: Date.now() - started,
                effects: effects.length ? effects : undefined,
                media: isToolReturn(out) ? out.media : undefined,
            };
        } catch (e) {
            return fail(`error: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    #modelFor(state: AgentState): Model {
        const model = this.registry.get(state.agentName).model ?? this.#model;
        if (!model) {
            throw new Error(`no model configured for agent "${state.agentName}"`);
        }
        return model;
    }

    async *#finish<T>(
        state: AgentState,
        branch: BranchRef | undefined,
        stopReason: RunResult<T>['stopReason'],
    ): AsyncGenerator<AgentEvent, RunResult<T>> {
        const final = lastOfType(state.trajectory, 'final_output');
        const output = (
            state.work
                ? state.work.outcome
                    ? await lastText(state, this.services.payloads)
                    : ''
                : state.spec.outputSchema && final && 'parsed' in final
                  ? final.parsed
                  : await lastText(state, this.services.payloads)
        ) as T;
        const result: RunResult<T> = {
            output,
            agent: state.agentName,
            state,
            usage: state.usage,
            stopReason,
        };
        yield tag(state, branch, {
            type: 'run_finished',
            state,
            result: result as RunResult<unknown>,
        });
        return result;
    }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function tag<E extends StreamDelta | RetryNotice | Omit<CheckpointEvent, keyof EventBase>>(
    state: AgentState,
    branch: BranchRef | undefined,
    event: E,
): AgentEvent {
    return { runId: state.runId, agent: state.agentName, branch, ...event } as AgentEvent;
}

/**
 * What a kernel call just appended. The trajectory is append-only and `apply*`
 * only ever appends, so the tail is exactly the new nodes — no backwards scan.
 */
function appended(before: AgentState, after: AgentState): TrajectoryNode[] {
    return after.trajectory.slice(before.trajectory.length);
}

/**
 * The wait before attempt `attempt + 1`: doubling from `initialMs` up to
 * `maxMs`, ±20 % so runs that failed together do not come back together. A
 * provider's own `Retry-After` wins when it asks for longer.
 */
function nextRetryDelay(
    policy: Required<ModelRetryPolicy>,
    attempt: number,
    err: unknown,
): number | undefined {
    if (policy.windowMs <= 0) {
        return undefined;
    }
    const base = Math.min(policy.initialMs * 2 ** (attempt - 1), policy.maxMs);
    const jittered = Math.round(base * (0.8 + Math.random() * 0.4));
    return Math.max(jittered, retryAfterMs(err) ?? 0);
}

/** Sleeps `ms`, or less when `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done, { once: true });
    });
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function elapsed(ms: number): string {
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

/** The id a suspended model call goes by: stable until that call is made. */
function modelCallId(state: AgentState): string {
    return `llm:${turns(state)}`;
}

/** Recall after new user input or a hand-off, and never twice in a row. */
function shouldRecall(state: AgentState): boolean {
    const nodes = state.trajectory;
    for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        if (n.type === 'system_prompt') {
            continue;
        }
        if (n.type === 'memory_recall') {
            return false;
        }
        return n.type === 'handoff' || (n.type === 'user_input' && !n.synthetic);
    }
    return false;
}

function anySignal(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
    const present = signals.filter((s): s is AbortSignal => Boolean(s));
    if (!present.length) {
        return undefined;
    }
    return present.length === 1 ? present[0] : AbortSignal.any(present);
}
