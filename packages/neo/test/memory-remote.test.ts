// Tests for remote.ts: a memory kept by a host behind a MemoryTransport, used through MemoryIndex as a
// local one is. `TestHost` is the reference for what a host must do (ZeneraLite's memory routes keep
// to it): rows with sequence numbers, tombstones, writes refused when not based on the latest
// sequence, and a write id answered once however often it is sent.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Embedder, EmbeddingRequest, EmbeddingResponse } from '../src/embedding.ts';
import type { IdClock } from '../src/ids.ts';
import { RevisionMismatch } from '../src/memory/graph.ts';
import { MemoryIndex } from '../src/memory/index.ts';
import {
    RemoteMemoryStore,
    seedMemory,
    type MemoryChanges,
    type MemoryEdgeRow,
    type MemorySnapshot,
    type MemoryTransport,
    type MemoryWrite,
    type MemoryWriteResult,
} from '../src/memory/remote.ts';
import { MemoryStore, type MemoryEmbedding } from '../src/memory/store.ts';
import { MemoryError, type MemoryNode } from '../src/memory/types.ts';

const DIMS = 16;
const SEES = ['*'];

class StubEmbedder implements Embedder {
    readonly id = 'stub';
    async embed(req: EmbeddingRequest): Promise<EmbeddingResponse> {
        return { vectors: req.input.map((t) => vector(t)), dimensions: DIMS };
    }
}

/** One dimension per term, so identical text is a perfect match and other text is not. */
function vector(text: string): number[] {
    const v = new Array(DIMS).fill(0);
    for (const term of text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean)) {
        let h = 0;
        for (const c of term) h = (h * 31 + c.charCodeAt(0)) % DIMS;
        v[h] += 1;
    }
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
}

function clock(prefix: string): IdClock {
    let n = 1;
    return { newId: () => `${prefix}${n++}`, now: () => '2026-01-01T00:00:00.000Z' };
}

/** A host keeping one memory in plain maps, as a real one keeps it in tables. */
class TestHost implements MemoryTransport {
    readonly location = 'test-host';
    seq = 0;
    embedding?: MemoryEmbedding;
    readonly nodes = new Map<string, { node: MemoryNode; seq: number }>();
    readonly edges = new Map<string, { row: MemoryEdgeRow; seq: number }>();
    readonly vectors = new Map<string, { data: string; seq: number }>();
    readonly forgotten: { id: string; seq: number }[] = [];
    readonly files = new Map<string, Uint8Array>();
    readonly receipts = new Map<string, number>();
    writes = 0;
    refused = 0;
    /** `after`: apply the next write, then fail as if the answer were lost; `down`: fail everything */
    fail?: 'after' | 'down';

    async snapshot(): Promise<MemorySnapshot> {
        this.#up();
        return structuredClone({
            seq: this.seq,
            ...(this.embedding ? { embedding: this.embedding } : {}),
            nodes: [...this.nodes.values()].map((n) => n.node),
            edges: [...this.edges.values()].map((e) => e.row),
            vectors: [...this.vectors.entries()].map(([id, v]) => ({ id, data: v.data })),
        });
    }

    async changes(after: number): Promise<MemoryChanges | null> {
        this.#up();
        return structuredClone({
            seq: this.seq,
            ...(this.embedding ? { embedding: this.embedding } : {}),
            forgotten: this.forgotten
                .filter((f) => f.seq > after && !this.nodes.has(f.id))
                .map((f) => f.id),
            nodes: [...this.nodes.values()].filter((n) => n.seq > after).map((n) => n.node),
            edges: [...this.edges.values()].filter((e) => e.seq > after).map((e) => e.row),
            vectors: [...this.vectors.entries()]
                .filter(([, v]) => v.seq > after)
                .map(([id, v]) => ({ id, data: v.data })),
        });
    }

    async write(w: MemoryWrite): Promise<MemoryWriteResult> {
        this.#up();
        const known = this.receipts.get(w.writeId);
        if (known !== undefined) {
            return { ok: true, seq: known };
        }
        if (w.baseSeq !== this.seq) {
            this.refused++;
            return { ok: false, seq: this.seq };
        }
        if (w.embedding && !this.embedding) {
            this.embedding = w.embedding;
        }
        const seq = ++this.seq;
        for (const id of w.dropped) {
            this.nodes.delete(id);
            this.vectors.delete(id);
            for (const [key, e] of this.edges) {
                if (e.row.source === id || e.row.target === id) this.edges.delete(key);
            }
            this.forgotten.push({ id, seq });
        }
        for (const node of w.nodes) this.nodes.set(node.id, { node: structuredClone(node), seq });
        for (const row of w.edges) {
            const key = `${row.source}|${row.attrs.relation}|${row.target}`;
            this.edges.set(key, { row: structuredClone(row), seq });
        }
        for (const v of w.vectors) this.vectors.set(v.id, { data: v.data, seq });
        this.receipts.set(w.writeId, seq);
        this.writes++;
        if (this.fail === 'after') {
            this.fail = undefined;
            throw new Error('connection reset');
        }
        return { ok: true, seq };
    }

    async putFile(name: string, data: Uint8Array): Promise<void> {
        this.#up();
        this.files.set(name, new Uint8Array(data));
    }

    async readFile(name: string): Promise<Uint8Array | undefined> {
        this.#up();
        return this.files.get(name);
    }

    async dropFile(name: string): Promise<void> {
        this.#up();
        this.files.delete(name);
    }

    #up(): void {
        if (this.fail === 'down') throw new Error('host unreachable');
    }
}

const indexOn = (store: RemoteMemoryStore | MemoryStore) =>
    new MemoryIndex({ store, embedder: new StubEmbedder() });

describe('a memory kept by a host', () => {
    let host: TestHost;

    beforeEach(() => {
        host = new TestHost();
    });

    it('remembers through the host, and another store over it recalls what was committed', async () => {
        const a = indexOn(await RemoteMemoryStore.open(host));
        const res = await a.commit(
            {
                nodes: [
                    { ref: 'task', kind: 'task', text: 'rotate the database credentials' },
                    { ref: 'fact', kind: 'fact', text: 'credentials live in the vault' },
                ],
                edges: [{ from: 'task', to: 'fact', relation: 'INFORMED' }],
            },
            { writes: SEES, sees: SEES, clock: clock('a') },
        );
        expect(res.created).toBe(2);
        expect(host.nodes.size).toBe(2);
        expect(host.edges.size).toBe(1);
        expect(host.vectors.size).toBe(2);
        expect(host.embedding).toEqual({ model: 'stub', dimensions: DIMS });

        const b = indexOn(await RemoteMemoryStore.open(host));
        const found = await b.search({ text: 'database credentials', limit: 5 }, SEES);
        expect(found.seeds).toContain(res.ids.task);
        expect(b.graph.between([res.ids.task, res.ids.fact])).toHaveLength(1);
    });

    it('two runs writing on the same memory at once: the later one runs again, nothing is lost', async () => {
        const a = indexOn(await RemoteMemoryStore.open(host));
        const b = indexOn(await RemoteMemoryStore.open(host));
        await a.commit(
            { nodes: [{ ref: 'x', kind: 'fact', text: 'the staging cluster is in europe' }] },
            { writes: SEES, sees: SEES, clock: clock('a') },
        );
        // b still holds the memory as it was before a's write, and has to catch up first.
        await b.commit(
            { nodes: [{ ref: 'y', kind: 'fact', text: 'backups run every night at two' }] },
            { writes: SEES, sees: SEES, clock: clock('b') },
        );
        expect(host.nodes.size).toBe(2);
        expect(b.graph.order).toBe(2);
        await a.refresh();
        expect(a.graph.order).toBe(2);
    });

    it('a run that catches up folds a duplicate onto what another run wrote', async () => {
        const a = indexOn(await RemoteMemoryStore.open(host));
        const b = indexOn(await RemoteMemoryStore.open(host));
        const stale = b.store as RemoteMemoryStore;
        const first = await a.commit(
            { nodes: [{ ref: 'n', kind: 'fact', text: 'deploys are frozen on fridays' }] },
            { writes: SEES, sees: SEES, clock: clock('a') },
        );
        // b's cache is from before a's write: the commit catches up first, then sees the twin.
        const before = host.refused;
        const second = await b.commit(
            { nodes: [{ ref: 'n', kind: 'fact', text: 'deploys are frozen on fridays' }] },
            { writes: SEES, sees: SEES, clock: clock('b') },
        );
        expect(second.merged).toBe(1);
        expect(second.ids.n).toBe(first.ids.n);
        expect(host.nodes.size).toBe(1);
        expect(host.refused).toBe(before);
        expect(stale.seq).toBe(host.seq);
    });

    it('retries against a host that moved on between catching up and writing', async () => {
        const store = await RemoteMemoryStore.open(host);
        const index = indexOn(store);
        let interfere = true;
        const write = host.write.bind(host);
        host.write = async (w) => {
            if (interfere) {
                interfere = false;
                // Someone else's write lands first.
                await write({
                    writeId: 'other',
                    baseSeq: host.seq,
                    dropped: [],
                    nodes: [
                        {
                            id: 'other-1',
                            kind: 'fact',
                            text: 'written elsewhere',
                            audience: ['*'],
                            createdAt: '2026-01-01T00:00:00.000Z',
                            updatedAt: '2026-01-01T00:00:00.000Z',
                            lastUsedAt: '2026-01-01T00:00:00.000Z',
                            useCount: 0,
                            revision: 1,
                        },
                    ],
                    edges: [],
                    vectors: [],
                });
            }
            return write(w);
        };
        await index.commit(
            { nodes: [{ ref: 'mine', kind: 'fact', text: 'written here' }] },
            { writes: SEES, sees: SEES, clock: clock('c') },
        );
        expect(host.refused).toBe(1);
        expect(host.nodes.size).toBe(2);
        expect(store.graph.has('other-1')).toBe(true);
        expect(store.graph.dirty).toBe(false);
    });

    it('a write whose answer was lost is not applied twice, and the next read finds it', async () => {
        const index = indexOn(await RemoteMemoryStore.open(host));
        host.fail = 'after';
        await expect(
            index.commit(
                { nodes: [{ ref: 'n', kind: 'fact', text: 'the answer to this was lost' }] },
                { writes: SEES, sees: SEES, clock: clock('d') },
            ),
        ).rejects.toThrow(MemoryError);
        expect(host.nodes.size).toBe(1);
        await index.refresh();
        expect(index.graph.order).toBe(1);
        expect(index.store.graph.dirty).toBe(false);
    });

    it('a refused change sends nothing and leaves the cache clean', async () => {
        const index = indexOn(await RemoteMemoryStore.open(host));
        const opts = { writes: SEES, sees: SEES, clock: clock('e') };
        const res = await index.commit(
            { nodes: [{ ref: 'n', kind: 'fact', text: 'first version' }] },
            opts,
        );
        const writes = host.writes;
        await expect(
            index.commit(
                { nodes: [{ id: res.ids.n, text: 'second version', expectedRevision: 7 }] },
                opts,
            ),
        ).rejects.toThrow(RevisionMismatch);
        expect(host.writes).toBe(writes);
        expect(index.store.graph.dirty).toBe(false);
        expect(index.graph.get(res.ids.n)?.text).toBe('first version');
    });

    it('keeps remembered files with the host, reads them back, and drops them on forget', async () => {
        const index = indexOn(await RemoteMemoryStore.open(host));
        const data = new TextEncoder().encode('print("rotate")\n');
        const res = await index.commit(
            {
                nodes: [
                    {
                        ref: 'script',
                        kind: 'file',
                        text: 'the rotation script',
                        file: { name: 'rotate.py', data },
                    },
                ],
            },
            { writes: SEES, sees: SEES, clock: clock('f') },
        );
        const name = `${res.ids.script}.py`;
        expect(host.files.get(name)).toEqual(data);
        const [loaded] = await index.load([res.ids.script], SEES, clock('f'));
        expect(loaded.content).toBe('print("rotate")\n');
        expect(host.nodes.get(res.ids.script)?.node.useCount).toBe(1);
        await index.forget([res.ids.script], SEES);
        expect(host.files.has(name)).toBe(false);
        expect(host.nodes.size).toBe(0);
        const other = indexOn(await RemoteMemoryStore.open(host));
        expect(other.graph.order).toBe(0);
    });

    it('a host that cannot be reached at the start is read on first use; until then nothing works', async () => {
        host.fail = 'down';
        await expect(RemoteMemoryStore.open(host)).rejects.toThrow(MemoryError);
        const store = RemoteMemoryStore.later(host);
        const index = indexOn(store);
        await expect(index.refresh()).rejects.toThrow(/could not be reached/);
        host.fail = undefined;
        await index.commit(
            { nodes: [{ ref: 'n', kind: 'fact', text: 'back again' }] },
            { writes: SEES, sees: SEES, clock: clock('g') },
        );
        expect(host.nodes.size).toBe(1);
    });
});

describe('seeding a memory a host keeps', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'neo-seed-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it('copies the seed into an empty memory once: nodes, edges, vectors and files', async () => {
        const seed = indexOn(await MemoryStore.open(dir));
        await seed.commit(
            {
                nodes: [
                    { ref: 'rule', kind: 'preference', text: 'answer in short sentences' },
                    {
                        ref: 'doc',
                        kind: 'file',
                        text: 'the style guide',
                        file: { name: 'style.md', data: new TextEncoder().encode('# Style\n') },
                    },
                ],
                edges: [{ from: 'rule', to: 'doc', relation: 'INFORMED' }],
            },
            { writes: SEES, sees: SEES, clock: clock('s') },
        );
        seed.store.release();

        const host = new TestHost();
        const target = await RemoteMemoryStore.open(host);
        expect(await seedMemory(target, dir)).toBe(true);
        expect(host.nodes.size).toBe(2);
        expect(host.edges.size).toBe(1);
        expect(host.vectors.size).toBe(2);
        expect(host.files.size).toBe(1);
        expect(host.embedding).toEqual({ model: 'stub', dimensions: DIMS });

        const again = await RemoteMemoryStore.open(host);
        expect(await seedMemory(again, dir)).toBe(false);
        expect(host.seq).toBe(1);
        const index = indexOn(again);
        expect(index.preferences(SEES).map((n) => n.text)).toEqual(['answer in short sentences']);
    });
});
