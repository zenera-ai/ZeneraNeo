/**
 * Channel file transport for @zenera/server, used by runs.ts around engine execution.
 * prepareInputs copies authenticated broker files into the run's workspace.
 * snapshotResult replaces typed workspace paths with uploaded file references.
 */
import { contentTypeOf, type Engine } from '@zenera/engine';
import {
    CHANNEL_FILE_BYTES,
    CHANNEL_FILE_COUNT,
    CHANNEL_FILE_ID,
    type OutputContract,
    type WorkOutcome,
} from '@zenera/neo';
import { posix } from 'node:path';

type Schema = Record<string, unknown>;
type Files = NonNullable<OutputContract['files']>;
type Transfer = {
    workspace: Engine['files'];
    token?: string | null;
    signal: AbortSignal;
};

async function broker(
    { token, signal }: Transfer,
    request: { id: string } | { name: string; type: string; data: Uint8Array },
): Promise<Buffer> {
    const base = process.env.ZEN_MCP_BROKER_URL;
    if (!base || !token || !/^[\x21-\x7e]+$/.test(token))
        throw new Error('worker files require a configured broker and run token');
    const url = URL.parse(base);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new Error('invalid worker file broker configuration');
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/internal/channels/files`;
    url.search = '';
    url.hash = '';
    const method = 'id' in request ? 'GET' : 'PUT';
    if ('id' in request) url.pathname += `/${request.id}`;
    else url.search = new URLSearchParams({ name: request.name, type: request.type }).toString();
    const response = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
        ...('data' in request ? { body: Buffer.from(request.data) } : {}),
        redirect: 'manual',
        signal,
    });
    // Never echo a response body: it is arbitrary binary data or may include credentials.
    if (response.status !== 200 && !(method === 'PUT' && response.status === 201)) {
        await response.body?.cancel();
        throw new Error(`${method} ${url.pathname} failed: HTTP ${response.status}`);
    }
    const limit = method === 'PUT' ? 16384 : CHANNEL_FILE_BYTES;
    const chunks: Buffer[] = [];
    let size = 0;
    if (!response.body) throw new Error(`missing ${method} response body`);
    for await (const bytes of response.body) {
        size += bytes.byteLength;
        if (size > limit) throw new Error(`${method} ${url.pathname} exceeds ${limit} bytes`);
        chunks.push(Buffer.from(bytes));
    }
    return Buffer.concat(chunks);
}

// A workspace may also expose other mounts. Do not follow links into them or
// through a pre-existing alias of an input directory.
async function existing(workspace: Engine['files'], path: string): Promise<boolean> {
    const at = await workspace.within(path);
    if (!workspace.isInside(at, workspace.root)) throw new Error('not a workspace file');
    let dir = workspace.root;
    for (const part of posix.relative(dir, at).split('/')) {
        const entry = (await workspace.fs.readdir(dir)).find((e) => e.name === part);
        if (!entry) return false;
        if (entry.isSymbolicLink()) throw new Error('worker files cannot follow symbolic links');
        dir = posix.join(dir, part);
    }
    return true;
}

export async function prepareInputs(transfer: Transfer, inputs: NonNullable<Files['inputs']>) {
    const { workspace } = transfer;
    for (const { id, path } of inputs) {
        const bytes = await broker(transfer, { id });
        if (await existing(workspace, path)) {
            // Another attempt of this item may already have copied this immutable file.
            const file = await workspace.read(path, { maxBytes: CHANNEL_FILE_BYTES });
            if (!bytes.equals(file.data)) throw new Error(`worker input already exists: ${path}`);
        } else await workspace.write(path, bytes, { overwrite: false });
    }
}

export async function snapshotResult(
    transfer: Transfer,
    schema: Schema,
    result: Extract<WorkOutcome, { kind: 'result' }>,
): Promise<WorkOutcome> {
    const pending: {
        path: string;
        name: string;
        type: string;
        maxBytes: number;
        ref: { $file: string };
    }[] = [];
    const { workspace } = transfer;
    function visit(s: Schema, value: unknown): unknown {
        if (s.type === 'array') {
            return (value as unknown[]).map((child) => visit(s.items as Schema, child));
        }
        if (s.type === 'object') {
            const props = s.properties as Record<string, Schema>;
            const out: Schema = {};
            for (const [key, v] of Object.entries(value as Schema)) out[key] = visit(props[key], v);
            return out;
        }
        if (s.type !== 'file') return value;
        if (pending.length >= CHANNEL_FILE_COUNT) throw new Error('too many worker output files');
        if (
            typeof value !== 'string' ||
            !value.trim() ||
            value.length > 4096 ||
            /[\\:\x00-\x1f\x7f]/.test(value) ||
            value.startsWith('//') ||
            value.endsWith('/.') ||
            value.split('/').includes('..') ||
            value.endsWith('/')
        )
            throw new Error('invalid worker output path');
        const name = posix.basename(value);
        const type = contentTypeOf(name).split(';')[0];
        if (Array.isArray(s.accept) && !s.accept.includes(type))
            throw new Error(`worker output type ${type} is not accepted`);
        const maxBytes = typeof s.maxSize === 'number' ? s.maxSize : CHANNEL_FILE_BYTES;
        const ref = { $file: '' };
        pending.push({ path: value, name, type, maxBytes, ref });
        return ref;
    }
    // Check the entire manifest (including the count) before making any uploads.
    const value = visit(schema, result.value);
    for (const { path, name, type, maxBytes, ref } of pending) {
        if (!(await existing(workspace, path))) throw new Error(`missing worker output: ${path}`);
        const { data } = await workspace.read(path, { maxBytes });
        const response = await broker(transfer, { name, type, data });
        let id: unknown;
        try {
            id = JSON.parse(response.toString())?.file_id;
        } catch (err) {
            // A non-JSON broker reply must fail without exposing any of its contents.
            if (!(err instanceof SyntaxError)) throw err;
        }
        if (typeof id !== 'string' || !CHANNEL_FILE_ID.test(id))
            throw new Error('invalid file id returned by worker file broker');
        ref.$file = id;
    }
    return { kind: 'result', value, files: pending.map(({ ref }) => ref.$file) };
}
