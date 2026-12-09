import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelRequest, ModelResponse } from '../src/model.ts';
import { ModelRegistry } from '../src/models/factory.ts';
import { OpenAIModel } from '../src/models/openai-chat.ts';
import { OpenAIResponsesModel } from '../src/models/openai-responses.ts';
import { OPENAI_REASONING_SIGNATURE, text, type Message, type ToolSchema } from '../src/types.ts';

// ---------------------------------------------------------------------------
// OpenAI's default api, against the real thing: which endpoint a bare ref
// reaches, and whether the reasoning carried from a tool call is accepted when
// it goes back. Run with BIFROST_BASE_URL/BIFROST_API_KEY set and the same
// cases go through the gateway, which is how Zenera Lite reaches OpenAI.
// ---------------------------------------------------------------------------

const live = process.env.OPENAI_API_KEY || process.env.BIFROST_BASE_URL ? describe : describe.skip;

const MODEL = 'gpt-5.4-nano';

const forecast: ToolSchema = {
    name: 'forecast',
    description: 'The weather for one city.',
    parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
        additionalProperties: false,
    },
};

// Needs a little thought before the call, so a reasoning model reasons.
const QUESTION: Message = {
    role: 'user',
    content: [
        text(
            'Which of Paris, Oslo or Cairo is the capital whose name has the most letters? ' +
                'Call the forecast tool for exactly that city, then answer in one short sentence.',
        ),
    ],
};

interface Sent {
    url: string;
    body: Record<string, unknown>;
}

/** Every request the SDKs make, recorded and passed on unchanged. */
function recordFetch(): Sent[] {
    const sent: Sent[] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as object) : {};
        sent.push({ url, body: body as Record<string, unknown> });
        return real(input, init);
    });
    return sent;
}

const SAY_OK: ModelRequest = {
    messages: [{ role: 'user', content: [text('Say ok.')] }],
    tools: [],
};

const ask = (messages: Message[]): ModelRequest => ({
    messages,
    tools: [forecast],
    toolChoice: 'required',
});

/** The thread after the first call: its tool calls answered. */
function answered(first: ModelResponse): Message[] {
    const messages: Message[] = [
        QUESTION,
        { role: 'assistant', content: first.text, toolCalls: first.toolCalls },
    ];
    for (const c of first.toolCalls) {
        messages.push({ role: 'tool', callId: c.id, name: c.name, content: 'Sunny, 21C' });
    }
    return messages;
}

live('openai live default api', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('reaches /responses for a bare ref and /chat/completions for api: chat', async () => {
        const sent = recordFetch();
        const models = new ModelRegistry();

        const responses = models.model(`openai/${MODEL}`);
        expect(responses).toBeInstanceOf(OpenAIResponsesModel);
        const a = await responses.generate(SAY_OK);
        expect(a.text.toLowerCase()).toContain('ok');

        const chat = models.model({ provider: 'openai', api: 'chat', model: MODEL });
        expect(chat).toBeInstanceOf(OpenAIModel);
        const b = await chat.generate(SAY_OK);
        expect(b.text.toLowerCase()).toContain('ok');

        expect(sent.map((s) => new URL(s.url).pathname)).toEqual([
            expect.stringMatching(/\/responses$/),
            expect.stringMatching(/\/chat\/completions$/),
        ]);
        expect(sent[0]!.body.include).toEqual(['reasoning.encrypted_content']);
    }, 60_000);

    it('carries the reasoning of a tool call back, and the model accepts it', async () => {
        const sent = recordFetch();
        const model = new ModelRegistry().model({
            provider: 'openai',
            model: MODEL,
            reasoningEffort: 'medium',
        });

        const first = await model.generate(ask([QUESTION]));
        expect(first.usage?.reasoningTokens).toBeGreaterThan(0);
        expect(first.toolCalls.length).toBeGreaterThanOrEqual(1);
        expect(first.toolCalls[0]!.signature?.startsWith(OPENAI_REASONING_SIGNATURE)).toBe(true);

        // Streamed this time, so both read paths are covered; a refused
        // reasoning item would fail the request here.
        const second = await model.stream!(
            { messages: answered(first), tools: [forecast] },
            () => {},
        );
        expect(second.text.trim()).not.toBe('');

        const input = sent[1]!.body.input as { type?: string; encrypted_content?: string }[];
        const reasoning = input.filter((i) => i.type === 'reasoning');
        expect(reasoning.length).toBeGreaterThanOrEqual(1);
        expect(reasoning.every((i) => typeof i.encrypted_content === 'string')).toBe(true);
    }, 120_000);

    it("leaves another model's reasoning out, so a model switch mid-run works", async () => {
        const sent = recordFetch();
        const models = new ModelRegistry();
        const first = await models
            .model({ provider: 'openai', model: MODEL, reasoningEffort: 'medium' })
            .generate(ask([QUESTION]));
        expect(first.toolCalls[0]!.signature?.startsWith(OPENAI_REASONING_SIGNATURE)).toBe(true);

        const other = models.model({ provider: 'openai', model: 'gpt-5.4-mini' });
        const second = await other.generate({ messages: answered(first), tools: [forecast] });
        expect(second.text.trim()).not.toBe('');

        const input = sent[1]!.body.input as { type?: string }[];
        expect(input.some((i) => i.type === 'reasoning')).toBe(false);
    }, 120_000);
});
