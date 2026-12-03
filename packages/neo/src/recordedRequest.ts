import type { ModelRequest } from './model.ts';
import type { Payload, PayloadResolver } from './payload.ts';

// ---------------------------------------------------------------------------
// Recorded requests — what an `llm_call` node's `request` points at
//
// A request repeats the whole conversation, so storing each one whole makes a
// session grow with the square of its length. Stored instead as a manifest of
// references, the system prompt, the tool schemas and every message are blobs
// of their own, each kept once however many requests send it: a request costs
// its new messages and a list of addresses. Context that is rewritten before it
// is sent (compaction, summaries) is just a new message blob.
//
// Readers get back exactly the text `serializeRequest` gave, so a request
// recorded whole (before this format) and one recorded as references read the
// same.
//   putRequest            - stores a request as a manifest, returns its ref
//   loadRecordedRequest   - a recorded request's text, from its ref
//   expandRecordedRequest - the same, from the blob already read
//   isRequestManifest     - whether a blob is a manifest rather than a request
// Used by kernel.ts (llm_call nodes) and by everything that shows a request:
// inspect/report.ts, the server's trace, the CLI's trace and `zen inspect`.
// ---------------------------------------------------------------------------

export const REQUEST_MANIFEST_FORMAT = 'refs/1';

/** A request with its parts replaced by their addresses in the payload store. */
interface RequestManifest {
    format: typeof REQUEST_MANIFEST_FORMAT;
    /** the system prompt's text */
    system?: string;
    /** one per message, its JSON */
    messages: string[];
    /** the tool schemas' JSON */
    tools: string;
    toolChoice?: ModelRequest['toolChoice'];
}

// Unambiguous: a request recorded whole is pretty-printed, so it starts `{\n`.
const MANIFEST_PREFIX = `{"format":"${REQUEST_MANIFEST_FORMAT}"`;

export function isRequestManifest(value: string): boolean {
    return value.startsWith(MANIFEST_PREFIX);
}

export async function putRequest(
    put: (value: string) => Promise<Payload>,
    req: ModelRequest,
): Promise<Payload> {
    const { signal: _signal, system, messages, tools, toolChoice, ...unrecorded } = req;
    // A field added to ModelRequest has to be recorded here too, or it is lost.
    unrecorded satisfies Record<string, never>;
    const [systemRef, toolsRef, messageRefs] = await Promise.all([
        system === undefined ? undefined : put(system),
        put(JSON.stringify(tools)),
        Promise.all(messages.map((m) => put(JSON.stringify(m)))),
    ]);
    const manifest: RequestManifest = {
        format: REQUEST_MANIFEST_FORMAT,
        ...(systemRef ? { system: systemRef.sha256 } : {}),
        messages: messageRefs.map((r) => r.sha256),
        tools: toolsRef.sha256,
        ...(toolChoice === undefined ? {} : { toolChoice }),
    };
    return put(JSON.stringify(manifest));
}

export async function loadRecordedRequest(
    payloads: PayloadResolver,
    ref: Payload,
): Promise<string> {
    return expandRecordedRequest(await payloads.get(ref), ref.store, payloads);
}

/**
 * `value` as `serializeRequest` wrote it: a manifest is rebuilt from its parts
 * (read from `store`), anything else is returned as it is.
 */
export async function expandRecordedRequest(
    value: string,
    store: string,
    payloads: PayloadResolver,
): Promise<string> {
    if (!isRequestManifest(value)) return value;
    const m = JSON.parse(value) as RequestManifest;
    const addresses = [...(m.system ? [m.system] : []), m.tools, ...m.messages];
    const parts = await payloads.getMany(addresses.map((sha256) => ({ store, sha256, size: 0 })));
    const part = (sha256: string): string => {
        const text = parts.get(sha256);
        if (text === undefined) throw new Error(`recorded request part ${sha256} is missing`);
        return text;
    };
    // The order Kernel.buildRequest gives a request, which serializeRequest kept.
    const request = {
        system: m.system ? part(m.system) : undefined,
        messages: m.messages.map((sha) => JSON.parse(part(sha)) as unknown),
        tools: JSON.parse(part(m.tools)) as unknown,
        toolChoice: m.toolChoice,
    };
    return JSON.stringify(request, null, 2);
}
