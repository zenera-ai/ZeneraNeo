// AG-UI for a @zenera/neo run. neo streams bare deltas plus a checkpoint per model call, tool
// call, hand-off and branch; AG-UI wants every text, reasoning and tool-call stream opened and
// closed around them. One translator per run keeps that bookkeeping, per branch.
//   AguiTranslator  - neo AgentEvent -> AG-UI events, in order (await each call before the next)
//   clip            - the cap on tool output sent to a browser
//   interruptsOf    - what a suspended run waits for, as AG-UI interrupts (RUN_FINISHED outcome)
//   errorCode       - a RUN_ERROR's code for a failure: out_of_credits, else error; a run that
//                     stalled at a model call ends model_unavailable (retryable)
//   RETRY_EVENT     - CUSTOM zenera.retry: a model call is made again ({ attempt, error, retryAt })
//   DISCARD_EVENT   - CUSTOM zenera.discard: the messages and tool calls a broken model stream
//                     opened are not the answer ({ messageIds, toolCallIds }); drop them
import {
    EventType,
    type AGUIEvent,
    type Interrupt,
    type TokenUsage as AguiUsage,
    type RunAgentInput,
} from '@ag-ui/core';
import {
    isOutOfCredits,
    type AgentEvent,
    type AgentState,
    type Payload,
    type RunResult,
    type TokenUsage,
} from '@zenera/neo';
import { randomUUID } from 'node:crypto';

export const MAX_TOOL_OUTPUT = 8000;

export function clip(text: string, max = MAX_TOOL_OUTPUT): string {
    return text.length > max
        ? `${text.slice(0, max)}\n… ${text.length - max} more characters`
        : text;
}

export type Resolve = (payload: Payload) => Promise<string>;

/** The CUSTOM event saying a model call is being made again (see `model_retry`). */
export const RETRY_EVENT = 'zenera.retry';

/**
 * The CUSTOM event saying what a model call streamed is not the answer (see
 * `model_output_discarded`): the stream broke and the call is made again, or the run stalled.
 */
export const DISCARD_EVENT = 'zenera.discard';

/** RUN_ERROR's code for a run that stopped at a model call it may retry (POST runs { retry }). */
export const MODEL_UNAVAILABLE = 'model_unavailable';

/**
 * The RUN_ERROR code for a run that failed with `err`: `out_of_credits` when the gateway's
 * spending limit refused the model call (the host shows a top-up rather than an error), else
 * `error`.
 */
export function errorCode(err: unknown): string {
    return isOutOfCredits(err) ? 'out_of_credits' : 'error';
}

// What a tool put in suspend({ data }): zenera-app's interrupt id, and what the browser shows.
interface SuspendData {
    interruptId?: unknown;
    [key: string]: unknown;
}

/**
 * The calls a suspended run waits on, as AG-UI interrupts. The id is zenera-app's interrupt id
 * when the tool got one (it resumes the run by it), else the call id; `toolCallId` ties it to the
 * tool card, and is absent when the run waits at a model call (`site: 'llm'`, e.g. out of
 * credits); `metadata` is what the tool said about it (server, icon, ...), for that card.
 */
export function interruptsOf(state: AgentState): Interrupt[] {
    // `suspended` is newer than some @zenera/neo typings this compiles against.
    const suspended = (state as { suspended?: unknown[] }).suspended ?? [];
    return suspended.map((raw) => {
        const s = raw as {
            callId: string;
            reason: string;
            message?: string;
            data?: SuspendData;
            responseSchema?: Record<string, unknown>;
            site?: string;
        };
        const data = s.data && typeof s.data === 'object' ? s.data : undefined;
        return {
            id: typeof data?.interruptId === 'string' ? data.interruptId : s.callId,
            reason: s.reason,
            ...(s.message ? { message: s.message } : {}),
            ...(s.site === 'llm' ? {} : { toolCallId: s.callId }),
            ...(s.responseSchema ? { responseSchema: s.responseSchema } : {}),
            ...(data ? { metadata: data } : {}),
        };
    });
}

// The trunk, or one fork branch: AG-UI attributes a branch's events by its subagentRunId.
interface Lane {
    subagentRunId?: string;
    text?: string;
    reasoning?: string;
    streamedText: boolean;
    tools: Map<string, { name: string }>;
    /** what the model call in flight opened: text and reasoning message ids, tool call ids */
    opened: { messageIds: string[]; toolCallIds: string[] };
}

export interface TranslatorOptions {
    threadId: string;
    runId: string;
    resolve: Resolve;
    newId?: () => string;
}

export class AguiTranslator {
    readonly #threadId: string;
    readonly #runId: string;
    readonly #resolve: Resolve;
    readonly #newId: () => string;
    readonly #lanes = new Map<string, Lane>();
    // fork node id -> the tool call that asked for it
    readonly #forks = new Map<string, string>();
    #agent?: string;
    #done = false;

    constructor(opts: TranslatorOptions) {
        this.#threadId = opts.threadId;
        this.#runId = opts.runId;
        this.#resolve = opts.resolve;
        this.#newId = opts.newId ?? randomUUID;
    }

    get done(): boolean {
        return this.#done;
    }

    /** The run's input goes with it: a replayed run then shows what it answered. */
    started(input?: RunAgentInput): AGUIEvent[] {
        return [
            {
                type: EventType.RUN_STARTED,
                threadId: this.#threadId,
                runId: this.#runId,
                ...(input ? { input } : {}),
            },
        ];
    }

    async translate(ev: AgentEvent): Promise<AGUIEvent[]> {
        if (this.#done) return [];
        const out: AGUIEvent[] = [];
        const lane = this.#lane(ev.branch?.runId);
        const sub = lane.subagentRunId ? { subagentRunId: lane.subagentRunId } : {};
        // A continued session sends no run_created, so the first trunk event opens the step.
        if (!ev.branch && !this.#agent) {
            this.#agent = ev.agent;
            out.push({ type: EventType.STEP_STARTED, stepName: ev.agent });
        }

        switch (ev.type) {
            case 'thinking_delta': {
                if (!ev.delta) break;
                this.#endText(lane, out);
                if (!lane.reasoning) {
                    lane.reasoning = this.#newId();
                    lane.opened.messageIds.push(lane.reasoning);
                    out.push(
                        { type: EventType.REASONING_START, messageId: lane.reasoning, ...sub },
                        {
                            type: EventType.REASONING_MESSAGE_START,
                            messageId: lane.reasoning,
                            role: 'reasoning',
                            ...sub,
                        },
                    );
                }
                out.push({
                    type: EventType.REASONING_MESSAGE_CONTENT,
                    messageId: lane.reasoning,
                    delta: ev.delta,
                    ...sub,
                });
                break;
            }
            case 'text_delta':
                if (!ev.delta) break;
                this.#endReasoning(lane, out);
                this.#text(lane, ev.agent, ev.delta, out);
                lane.streamedText = true;
                break;
            case 'tool_call_detected':
                this.#endReasoning(lane, out);
                this.#startTool(lane, ev.callId, ev.name, out);
                break;
            case 'tool_args_delta':
                if (!lane.tools.has(ev.callId)) this.#startTool(lane, ev.callId, ev.name, out);
                if (ev.delta) {
                    out.push({
                        type: EventType.TOOL_CALL_ARGS,
                        toolCallId: ev.callId,
                        delta: ev.delta,
                        ...sub,
                    });
                }
                break;
            case 'before_llm_call':
                lane.streamedText = false;
                lane.tools.clear();
                lane.opened = { messageIds: [], toolCallIds: [] };
                break;
            case 'after_llm_call': {
                this.#endReasoning(lane, out);
                // A model that does not stream says everything here, at once.
                if (!lane.streamedText) {
                    const text = await this.#resolve(ev.node.text);
                    if (text.trim()) this.#text(lane, ev.agent, text, out);
                }
                this.#endText(lane, out, { model: ev.node.model, usage: ev.node.usage });
                for (const call of ev.node.toolCalls) {
                    if (!lane.tools.has(call.callId)) {
                        this.#startTool(lane, call.callId, call.name, out);
                        const args = await this.#resolve(call.args);
                        if (args) {
                            out.push({
                                type: EventType.TOOL_CALL_ARGS,
                                toolCallId: call.callId,
                                delta: args,
                                ...sub,
                            });
                        }
                    }
                    out.push({ type: EventType.TOOL_CALL_END, toolCallId: call.callId, ...sub });
                }
                lane.tools.clear();
                break;
            }
            case 'after_tool_call': {
                const content = clip(await this.#resolve(ev.node.result));
                out.push({
                    type: EventType.TOOL_CALL_RESULT,
                    messageId: this.#newId(),
                    toolCallId: ev.node.callId,
                    content,
                    role: 'tool',
                    ...sub,
                    ...(ev.node.isError ? { metadata: { isError: true } } : {}),
                });
                break;
            }
            case 'handoff':
                this.#endReasoning(lane, out);
                this.#endText(lane, out);
                out.push(
                    { type: EventType.STEP_FINISHED, stepName: ev.from, ...sub },
                    { type: EventType.STEP_STARTED, stepName: ev.to, ...sub },
                );
                if (!ev.branch) this.#agent = ev.to;
                break;
            case 'before_fork':
                this.#forks.set(ev.node.id, ev.node.callId);
                break;
            case 'branch_started': {
                const parentToolCallId = this.#forks.get(ev.child.forkId);
                out.push({
                    type: EventType.SUBAGENT_STARTED,
                    subagentRunId: ev.child.runId,
                    name: ev.child.name,
                    description: ev.childState.agentName,
                    ...(lane.subagentRunId ? { parentSubagentRunId: lane.subagentRunId } : {}),
                    ...(parentToolCallId ? { parentToolCallId } : {}),
                });
                break;
            }
            case 'branch_finished': {
                const child = this.#lane(ev.child.runId);
                this.#endReasoning(child, out);
                this.#endText(child, out);
                this.#lanes.delete(ev.child.runId);
                if (ev.status === 'ok') {
                    out.push({ type: EventType.SUBAGENT_FINISHED, subagentRunId: ev.child.runId });
                } else {
                    out.push({
                        type: EventType.SUBAGENT_ERROR,
                        subagentRunId: ev.child.runId,
                        message: ev.childState.error ?? `branch ${ev.child.name} ${ev.status}`,
                        code: ev.status,
                    });
                }
                break;
            }
            // zenera.retry: the provider keeps failing and the call goes again at retryAt;
            // { recovered } once it answered. A chat shows it until the answer comes.
            case 'model_retry':
                out.push({
                    type: EventType.CUSTOM,
                    name: RETRY_EVENT,
                    value: {
                        attempt: ev.attempt,
                        error: ev.error,
                        ...(ev.status !== undefined ? { status: ev.status } : {}),
                        retryAt: ev.retryAt,
                        model: ev.model,
                        ...(ev.restart ? { restart: true } : {}),
                        ...sub,
                    },
                });
                break;
            case 'model_retry_recovered':
                out.push({
                    type: EventType.CUSTOM,
                    name: RETRY_EVENT,
                    value: { recovered: true, attempts: ev.attempts, ...sub },
                });
                break;
            // zenera.discard: the call's stream broke; what it opened is closed, then dropped.
            case 'model_output_discarded': {
                const opened = lane.opened;
                this.#close(lane, out);
                lane.streamedText = false;
                lane.opened = { messageIds: [], toolCallIds: [] };
                if (opened.messageIds.length || opened.toolCallIds.length) {
                    out.push({
                        type: EventType.CUSTOM,
                        name: DISCARD_EVENT,
                        value: { ...opened, ...sub },
                    });
                }
                break;
            }
            case 'run_finished':
                // A branch's own end is reported by branch_finished on its parent.
                if (!ev.branch) out.push(...this.#finish(ev.result));
                break;
            default:
                break;
        }
        return out;
    }

    /** The end of a run that stopped without a run_finished: an exception or a cancel. */
    fail(err: unknown, code = errorCode(err)): AGUIEvent[] {
        if (this.#done) return [];
        const out = this.#closeAll();
        this.#done = true;
        if (this.#agent) out.push({ type: EventType.STEP_FINISHED, stepName: this.#agent });
        const message = err instanceof Error ? err.message : String(err);
        out.push({ type: EventType.RUN_ERROR, message, code });
        return out;
    }

    #finish(result: RunResult<unknown>): AGUIEvent[] {
        const out = this.#closeAll();
        this.#done = true;
        if (this.#agent) out.push({ type: EventType.STEP_FINISHED, stepName: this.#agent });
        const usage = [toAguiUsage(result.usage)];
        if (result.stopReason === 'failed') {
            out.push({
                type: EventType.RUN_ERROR,
                message: result.state.error ?? 'the run failed',
                // Stalled at a model call its provider kept refusing: `retry` continues it.
                code: result.state.stalled ? MODEL_UNAVAILABLE : 'failed',
                usage,
            });
            return out;
        }
        out.push({
            type: EventType.RUN_FINISHED,
            threadId: this.#threadId,
            runId: this.#runId,
            outcome:
                result.stopReason === 'aborted'
                    ? { type: 'cancelled' }
                    : // 'suspended' is newer than some @zenera/neo typings this compiles against.
                      (result.stopReason as string) === 'suspended'
                      ? { type: 'interrupt', interrupts: interruptsOf(result.state) }
                      : { type: 'success' },
            result: { agent: result.agent },
            usage,
        });
        return out;
    }

    #closeAll(): AGUIEvent[] {
        const out: AGUIEvent[] = [];
        for (const lane of this.#lanes.values()) this.#close(lane, out);
        return out;
    }

    /** Ends whatever a lane has open: its text, its reasoning, its tool calls. */
    #close(lane: Lane, out: AGUIEvent[]): void {
        this.#endReasoning(lane, out);
        this.#endText(lane, out);
        const sub = lane.subagentRunId ? { subagentRunId: lane.subagentRunId } : {};
        for (const callId of lane.tools.keys()) {
            out.push({ type: EventType.TOOL_CALL_END, toolCallId: callId, ...sub });
        }
        lane.tools.clear();
    }

    #lane(subagentRunId: string | undefined): Lane {
        const key = subagentRunId ?? '';
        let lane = this.#lanes.get(key);
        if (!lane) {
            lane = {
                subagentRunId,
                streamedText: false,
                tools: new Map(),
                opened: { messageIds: [], toolCallIds: [] },
            };
            this.#lanes.set(key, lane);
        }
        return lane;
    }

    #text(lane: Lane, agent: string, delta: string, out: AGUIEvent[]): void {
        const sub = lane.subagentRunId ? { subagentRunId: lane.subagentRunId } : {};
        if (!lane.text) {
            lane.text = this.#newId();
            lane.opened.messageIds.push(lane.text);
            out.push({
                type: EventType.TEXT_MESSAGE_START,
                messageId: lane.text,
                role: 'assistant',
                name: agent,
                ...sub,
            });
        }
        out.push({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: lane.text, delta, ...sub });
    }

    #endText(lane: Lane, out: AGUIEvent[], call?: { model: string; usage: TokenUsage }): void {
        if (!lane.text) return;
        const sub = lane.subagentRunId ? { subagentRunId: lane.subagentRunId } : {};
        out.push({
            type: EventType.TEXT_MESSAGE_END,
            messageId: lane.text,
            ...sub,
            ...(call ? { metadata: { model: call.model, usage: toAguiUsage(call.usage) } } : {}),
        });
        lane.text = undefined;
    }

    #endReasoning(lane: Lane, out: AGUIEvent[]): void {
        if (!lane.reasoning) return;
        const sub = lane.subagentRunId ? { subagentRunId: lane.subagentRunId } : {};
        out.push(
            { type: EventType.REASONING_MESSAGE_END, messageId: lane.reasoning, ...sub },
            { type: EventType.REASONING_END, messageId: lane.reasoning, ...sub },
        );
        lane.reasoning = undefined;
    }

    #startTool(lane: Lane, callId: string, name: string, out: AGUIEvent[]): void {
        lane.tools.set(callId, { name });
        lane.opened.toolCallIds.push(callId);
        out.push({
            type: EventType.TOOL_CALL_START,
            toolCallId: callId,
            toolCallName: name,
            ...(lane.text ? { parentMessageId: lane.text } : {}),
            ...(lane.subagentRunId ? { subagentRunId: lane.subagentRunId } : {}),
        });
    }
}

export function toAguiUsage(u: TokenUsage): AguiUsage {
    return {
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        totalTokens: u.inputTokens + u.outputTokens,
        reasoningTokens: u.reasoningTokens,
        cachedInputTokens: u.cachedInputTokens,
    };
}
