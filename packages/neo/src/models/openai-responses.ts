import type OpenAI from 'openai';
import type { StreamDelta } from '../events.ts';
import {
    ProviderError,
    callSites,
    called,
    failed,
    reading,
    type CallSites,
    type ProviderNamed,
} from '../failure.ts';
import type { Model, ModelRequest, ModelResponse, StopReason } from '../model.ts';
import {
    OPENAI_REASONING_SIGNATURE,
    zeroUsage,
    type Message,
    type TokenUsage,
    type ToolCall,
} from '../types.ts';

/** The SDK call these methods make, named as it is named in a failure. */
const API = 'responses.create';

// ---------------------------------------------------------------------------
// OpenAI responses adapter
// ---------------------------------------------------------------------------

type ResponseInputItem = OpenAI.Responses.ResponseInputItem;
type ResponseOutputItem = OpenAI.Responses.ResponseOutputItem;
type ReasoningItem = OpenAI.Responses.ResponseReasoningItem;

/**
 * Provider-specific knobs, mirroring `OpenAIModelOptions` but expressed the way
 * the responses API spells them.
 */
export interface OpenAIResponsesModelOptions extends ProviderNamed {
    reasoningEffort?: OpenAI.ReasoningEffort;
    /** ask the model for a reasoning summary — the only reasoning text this API exposes */
    reasoningSummary?: 'auto' | 'concise' | 'detailed';
    /**
     * Server-side conversation state. Off by default: the runner already owns
     * the trajectory and replays the full thread on every call, so storing it
     * again would duplicate state rather than help.
     */
    store?: boolean;
    /**
     * Ask for each turn's reasoning encrypted, keep it on the turn's tool calls,
     * and hand it back on the next call. With `store` off this is the only way
     * the model sees what it reasoned before a tool call once the result comes
     * back, so it does not reason the same ground again. Off by default because
     * a server that merely speaks this API may not serve encrypted reasoning;
     * the registry turns it on for OpenAI's own reasoning models.
     */
    carryReasoning?: boolean;
}

/**
 * Same `Model` contract as `OpenAIModel`, over `/v1/responses` instead of
 * `/v1/chat/completions`. Reasoning models are the reason to prefer it: effort
 * and summaries are first-class there.
 */
export class OpenAIResponsesModel implements Model {
    readonly id: string;
    readonly #client: OpenAI;
    readonly #reasoningEffort: OpenAI.ReasoningEffort | undefined;
    readonly #reasoningSummary: 'auto' | 'concise' | 'detailed' | undefined;
    readonly #store: boolean;
    readonly #carryReasoning: boolean;
    readonly #site: CallSites;
    /** set once the API refused reasoning summaries for this account */
    #summaryRefused = false;

    constructor(id: string, client: OpenAI, options: OpenAIResponsesModelOptions = {}) {
        this.id = id;
        this.#client = client;
        this.#reasoningEffort = options.reasoningEffort;
        this.#reasoningSummary = options.reasoningSummary;
        this.#store = options.store ?? false;
        this.#carryReasoning = options.carryReasoning ?? false;
        this.#site = callSites(id, options.provider);
    }

    async generate(req: ModelRequest): Promise<ModelResponse> {
        const res = await this.#summaryFallback(() =>
            called(this.#site('llm generation', API), () =>
                this.#client.responses.create(this.#params(req), { signal: req.signal }),
            ),
        );
        const toolCalls = this.#carried(res.output, readToolCalls(res.output));
        return {
            text: readText(res.output),
            thinking: readThinking(res.output),
            toolCalls,
            usage: toUsage(res.usage),
            stopReason: toStopReason(res, toolCalls.length > 0),
        };
    }

    async stream(req: ModelRequest, onDelta: (d: StreamDelta) => void): Promise<ModelResponse> {
        const site = this.#site('llm streaming', API);
        const open = () =>
            this.#client.responses.create(
                { ...this.#params(req), stream: true },
                {
                    signal: req.signal,
                },
            );
        const stream = await this.#summaryFallback(() => called(site, open));

        let text = '';
        let thinking = '';
        let final: OpenAI.Responses.Response | undefined;
        // Output items are addressed by their index in `response.output`, which
        // every delta event carries — that is the only stable key while the
        // items are still being assembled.
        const calls = new Map<number, ToolCall>();

        for await (const event of reading(site, stream, open)) {
            // Some models/gateways emit `response.reasoning.delta`, which the
            // SDK does not carry in its event union, so it is matched before
            // the typed switch.
            if ((event as { type: string }).type === 'response.reasoning.delta') {
                const delta = readReasoningDelta((event as { delta?: unknown }).delta);
                if (delta) {
                    thinking += delta;
                    onDelta({ type: 'thinking_delta', delta });
                }
                continue;
            }
            switch (event.type) {
                case 'response.output_text.delta': {
                    text += event.delta;
                    onDelta({ type: 'text_delta', delta: event.delta });
                    break;
                }
                case 'response.reasoning_summary_part.added': {
                    // A response carries several summary parts, each its own
                    // paragraph. Nothing separates them in the deltas, so a
                    // blank line is inserted between them here.
                    if (thinking) {
                        thinking += '\n\n';
                        onDelta({ type: 'thinking_delta', delta: '\n\n' });
                    }
                    break;
                }
                case 'response.reasoning_summary_text.delta': {
                    thinking += event.delta;
                    onDelta({ type: 'thinking_delta', delta: event.delta });
                    break;
                }
                case 'response.output_item.added': {
                    if (event.item.type === 'function_call') {
                        const call: ToolCall = {
                            id: event.item.call_id,
                            name: event.item.name,
                            args: '',
                        };
                        calls.set(event.output_index, call);
                        onDelta({
                            type: 'tool_call_detected',
                            callId: call.id,
                            name: call.name,
                        });
                    }
                    break;
                }
                case 'response.function_call_arguments.delta': {
                    const call = calls.get(event.output_index);
                    if (call) {
                        call.args += event.delta;
                        onDelta({
                            type: 'tool_args_delta',
                            callId: call.id,
                            name: call.name,
                            delta: event.delta,
                            argsSoFar: call.args,
                        });
                    }
                    break;
                }
                case 'response.failed': {
                    // The request was accepted, so the refusal arrives as an
                    // event in a 200 rather than as a status. Returning it as a
                    // response would make it an empty answer.
                    const said = event.response.error;
                    throw failed(
                        site,
                        Object.assign(new Error(said?.message ?? 'the response failed'), {
                            code: said?.code,
                        }),
                    );
                }
                case 'response.completed':
                case 'response.incomplete': {
                    final = event.response;
                    break;
                }
                default:
                    break;
            }
        }

        const toolCalls = this.#carried(
            final?.output ?? [],
            [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c),
        );
        return {
            text,
            thinking: thinking || undefined,
            toolCalls,
            usage: toUsage(final?.usage),
            stopReason: final
                ? toStopReason(final, toolCalls.length > 0)
                : toolCalls.length
                  ? 'tool_calls'
                  : 'stop',
        };
    }

    /**
     * Reasoning summaries need a verified organization, and an unverified one
     * is refused the whole request for asking. Losing the summary is better
     * than losing the turn, so the call is made again without it, and every
     * later call leaves it out.
     */
    async #summaryFallback<T>(call: () => Promise<T>): Promise<T> {
        try {
            return await call();
        } catch (err) {
            if (!this.#reasoningSummary || this.#summaryRefused || !summaryRefusal(err)) {
                throw err;
            }
            this.#summaryRefused = true;
            console.warn(
                `${this.id}: reasoning summaries refused (${(err as ProviderError).detail}); ` +
                    'continuing without them',
            );
            return call();
        }
    }

    /**
     * The response's reasoning items, each kept on the tool call it led to, so
     * they go back in the same place on the next call. Reasoning that led to no
     * call — a final answer — is not needed again: the API drops reasoning
     * across a user turn anyway.
     */
    #carried(output: ResponseOutputItem[], calls: ToolCall[]): ToolCall[] {
        if (!this.#carryReasoning) {
            return calls;
        }
        const byId = new Map(calls.map((c) => [c.id, c]));
        let pending: ReasoningItem[] = [];
        for (const item of output) {
            if (item.type === 'reasoning' && item.encrypted_content) {
                pending.push({
                    type: 'reasoning',
                    id: item.id,
                    summary: item.summary,
                    encrypted_content: item.encrypted_content,
                });
            } else if (item.type === 'function_call' && pending.length) {
                const call = byId.get(item.call_id);
                if (call) {
                    call.signature = encodeReasoning(this.id, pending);
                    pending = [];
                }
            }
        }
        return calls;
    }

    #params(req: ModelRequest): OpenAI.Responses.ResponseCreateParamsNonStreaming {
        const summary = this.#summaryRefused ? undefined : this.#reasoningSummary;
        return {
            model: this.id,
            // The responses API has a dedicated slot for the system prompt
            // instead of a leading message.
            instructions: req.system,
            input: req.messages.flatMap((m) => this.#toResponses(m)),
            store: this.#store,
            include: this.#carryReasoning ? ['reasoning.encrypted_content'] : undefined,
            reasoning:
                this.#reasoningEffort || summary
                    ? { effort: this.#reasoningEffort, summary }
                    : undefined,
            tools: req.tools.length
                ? req.tools.map((t) => ({
                      // Tools are flat here — no nested `function` object.
                      type: 'function' as const,
                      name: t.name,
                      description: t.description,
                      parameters: t.parameters as Record<string, unknown>,
                      strict: false,
                  }))
                : undefined,
            tool_choice: req.tools.length ? (req.toolChoice ?? 'auto') : undefined,
        };
    }

    /**
     * Translates one internal message into responses-API input items. Returns a
     * list because an assistant turn with tool calls becomes several items: the
     * prose message plus one `function_call` per call.
     */
    #toResponses(m: Message): ResponseInputItem[] {
        switch (m.role) {
            case 'system':
                return [{ role: 'system', content: m.content }];
            case 'user':
                return [
                    {
                        role: 'user',
                        // Only images have a first-class multimodal representation
                        // by url; other media degrade to a text reference so the
                        // thread stays valid instead of throwing.
                        content: m.content.map((p) =>
                            p.type === 'text'
                                ? { type: 'input_text' as const, text: p.text }
                                : p.type === 'image'
                                  ? {
                                        type: 'input_image' as const,
                                        image_url: p.url,
                                        detail: 'auto' as const,
                                    }
                                  : { type: 'input_text' as const, text: `[${p.type}] ${p.url}` },
                        ),
                    },
                ];
            case 'assistant': {
                const items: ResponseInputItem[] = [];
                // Reasoning from another model is encrypted for that model and
                // refused by this one, so only our own goes back. The first
                // call's came before the turn's text, and goes back there.
                const calls = (m.toolCalls ?? []).map((c) => ({
                    call: c,
                    reasoning: decodeReasoning(c.signature, this.id),
                }));
                if (calls[0]) {
                    items.push(...calls[0].reasoning);
                    calls[0].reasoning = [];
                }
                if (m.content) {
                    items.push({ role: 'assistant', content: m.content });
                }
                for (const { call: c, reasoning } of calls) {
                    items.push(...reasoning);
                    items.push({
                        type: 'function_call',
                        call_id: c.id,
                        name: c.name,
                        arguments: c.args,
                    });
                }
                return items;
            }
            case 'tool':
                return [{ type: 'function_call_output', call_id: m.callId, output: m.content }];
        }
    }
}

function encodeReasoning(model: string, items: ReasoningItem[]): string {
    return OPENAI_REASONING_SIGNATURE + JSON.stringify({ model, items });
}

/** The reasoning items a signature carries, when it is ours and was made by `model`. */
function decodeReasoning(signature: string | undefined, model: string): ReasoningItem[] {
    if (!signature?.startsWith(OPENAI_REASONING_SIGNATURE)) {
        return [];
    }
    try {
        const carried = JSON.parse(signature.slice(OPENAI_REASONING_SIGNATURE.length)) as {
            model?: unknown;
            items?: unknown;
        };
        return carried.model === model && Array.isArray(carried.items)
            ? (carried.items as ReasoningItem[])
            : [];
    } catch (err) {
        // A trace edited by hand can hold anything. The reasoning is an
        // optimisation, so the call goes ahead without it.
        console.warn(`${model}: dropping unreadable carried reasoning`, err);
        return [];
    }
}

/** OpenAI's refusal of a reasoning summary for an organization it has not verified. */
function summaryRefusal(err: unknown): boolean {
    return (
        err instanceof ProviderError &&
        err.status === 400 &&
        /verif/i.test(err.detail) &&
        /summar/i.test(err.detail)
    );
}

function readText(output: ResponseOutputItem[]): string {
    return output
        .flatMap((item) =>
            item.type === 'message'
                ? item.content.flatMap((p) => (p.type === 'output_text' ? [p.text] : []))
                : [],
        )
        .join('');
}

function readThinking(output: ResponseOutputItem[]): string | undefined {
    const parts = output.flatMap((item) =>
        item.type === 'reasoning' ? item.summary.map((s) => s.text) : [],
    );
    return parts.join('\n\n') || undefined;
}

function readToolCalls(output: ResponseOutputItem[]): ToolCall[] {
    // `call_id` — not `id` — is what a later `function_call_output` must
    // reference, so it is the identity we carry through the trajectory.
    return output.flatMap((item) =>
        item.type === 'function_call'
            ? [{ id: item.call_id, name: item.name, args: item.arguments }]
            : [],
    );
}

function toStopReason(res: OpenAI.Responses.Response, hasToolCalls: boolean): StopReason {
    if (hasToolCalls) {
        return 'tool_calls';
    }
    switch (res.incomplete_details?.reason) {
        case 'max_output_tokens':
            return 'length';
        case 'content_filter':
            return 'content_filter';
        default:
            return 'stop';
    }
}

function toUsage(u: OpenAI.Responses.ResponseUsage | undefined): TokenUsage | undefined {
    if (!u) {
        return undefined;
    }
    return {
        ...zeroUsage(),
        inputTokens: u.input_tokens,
        cachedInputTokens: u.input_tokens_details?.cached_tokens ?? 0,
        outputTokens: u.output_tokens,
        reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? 0,
    };
}

/**
 * `response.reasoning.delta` carries an untyped payload: providers send either a
 * bare string or `{ text }`.
 */
function readReasoningDelta(delta: unknown): string | undefined {
    if (typeof delta === 'string') {
        return delta || undefined;
    }
    if (delta === null || typeof delta !== 'object') {
        return undefined;
    }
    const text = (delta as { text?: unknown }).text;
    return typeof text === 'string' && text ? text : undefined;
}
