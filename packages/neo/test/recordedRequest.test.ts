import { describe, expect, it } from 'vitest';
import {
    InMemoryPayloadStore,
    isRequestManifest,
    Kernel,
    loadRecordedRequest,
    PayloadResolver,
    putRequest,
    type ModelRequest,
} from '../src/index.ts';

const tools = [{ name: 'read_file', description: 'reads', parameters: { type: 'object' } }];
const msg = (n: number) => ({ role: 'user' as const, content: `message ${n}` });

function request(messages: number, extra: Partial<ModelRequest> = {}): ModelRequest {
    return {
        system: 'You are helpful.',
        messages: Array.from({ length: messages }, (_, i) => msg(i)),
        tools,
        toolChoice: 'auto',
        ...extra,
    } as ModelRequest;
}

function setup() {
    const store = new InMemoryPayloadStore();
    const payloads = new PayloadResolver(store);
    return { store, payloads, put: (v: string) => payloads.put(v) };
}

describe('recorded requests', () => {
    it('reads back exactly what serializeRequest gave', async () => {
        const { payloads, put } = setup();
        for (const req of [
            request(3, { signal: new AbortController().signal }),
            request(1, { system: undefined, toolChoice: undefined }),
        ]) {
            const ref = await putRequest(put, req);
            expect(await loadRecordedRequest(payloads, ref)).toBe(Kernel.serializeRequest(req));
        }
    });

    it('keeps the system prompt, the tools and each message once across requests', async () => {
        const { store, put } = setup();
        const first = await putRequest(put, request(2));
        // system + tools + 2 messages + manifest
        expect(store.size).toBe(5);
        const second = await putRequest(put, request(3));
        // one new message + its manifest
        expect(store.size).toBe(7);
        expect(second.size).toBeLessThan(1000);
        expect(isRequestManifest(first.preview ?? '')).toBe(true);
    });

    it('returns a request recorded whole as it is', async () => {
        const { payloads, put } = setup();
        const whole = Kernel.serializeRequest(request(2));
        expect(await loadRecordedRequest(payloads, await put(whole))).toBe(whole);
        expect(isRequestManifest(whole)).toBe(false);
    });
});
