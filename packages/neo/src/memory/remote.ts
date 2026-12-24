import { randomUUID } from 'node:crypto';
import { fileRecord, storedName, type FileBytes, type RememberOptions } from './files.ts';
import { MemoryGraph } from './graph.ts';
import type { MemoryStorage } from './storage.ts';
import { MemoryStore, type MemoryEmbedding } from './store.ts';
import { MemoryError, type MemoryEdgeAttrs, type MemoryFile, type MemoryNode } from './types.ts';
import { VectorBlock } from './vectors.ts';

// ---------------------------------------------------------------------------
// A memory a host keeps
//
// The same graph `MemoryStore` keeps in SQLite, kept instead by a host behind a
// `MemoryTransport` — plain JSON rows a plugin can carry over HTTP — so runs on
// different machines share one memory. Everything that gives memory its
// meaning (recall, merging, audiences, revisions) stays in `MemoryIndex`; the
// host only stores rows and orders writes.
//
// The graph is cached here whole, as `MemoryStore` caches it. A write is
// optimistic rather than locked: catch up, run `fn`, send exactly what it
// changed together with the sequence number it was based on. A host that has
// moved on since refuses it; the cache is then reloaded and `fn` runs again
// against the newer graph — which is why `MemoryStorage.write` says `fn` may
// run more than once. Each attempt carries its own id, so a retried request
// whose answer was lost is recognised rather than applied twice.
//
// One store serves one engine, whose tool calls may run in parallel; its
// operations are taken one at a time, so a write in flight is never mixed
// with the next one's changes.
// ---------------------------------------------------------------------------

/** How often a write is tried against a host that keeps moving on, before giving up. */
export const REMOTE_WRITE_ATTEMPTS = 5;

/** An edge as rows carry it. */
export interface MemoryEdgeRow {
    source: string;
    target: string;
    attrs: MemoryEdgeAttrs;
}

/** A node's vector as rows carry it: little-endian float32, base64. */
export interface MemoryVectorRow {
    id: string;
    data: string;
}

/** The whole memory as the host keeps it. */
export interface MemorySnapshot {
    /** the last write it holds; 0 for a memory nothing has written to */
    seq: number;
    embedding?: MemoryEmbedding;
    nodes: MemoryNode[];
    edges: MemoryEdgeRow[];
    vectors: MemoryVectorRow[];
}

/** What changed after a sequence number: rows written since, and nodes forgotten since. */
export interface MemoryChanges extends MemorySnapshot {
    /** forgotten since, and not written again */
    forgotten: string[];
}

/** One write: what `fn` changed, based on the memory as of `baseSeq`. */
export interface MemoryWrite {
    /** the same for every resend of this attempt; the host answers a repeat with its first answer */
    writeId: string;
    baseSeq: number;
    embedding?: MemoryEmbedding;
    /** forgotten; their edges and vectors go with them */
    dropped: string[];
    nodes: MemoryNode[];
    edges: MemoryEdgeRow[];
    vectors: MemoryVectorRow[];
}

/** Written, as `seq`; or refused because the memory is no longer at `baseSeq` (`seq` is where it is). */
export type MemoryWriteResult = { ok: true; seq: number } | { ok: false; seq: number };

/**
 * How a host keeps a memory: the transport a plugin provides (`ZenPlugin.memory`). Errors
 * are thrown; a file that is not there reads as undefined.
 */
export interface MemoryTransport {
    /** what to call it in reports: who keeps it */
    readonly location: string;
    snapshot(): Promise<MemorySnapshot>;
    /** null when `after` is too far behind to catch up from: read a snapshot instead */
    changes(after: number): Promise<MemoryChanges | null>;
    write(write: MemoryWrite): Promise<MemoryWriteResult>;
    putFile(name: string, data: Uint8Array): Promise<void>;
    readFile(name: string): Promise<Uint8Array | undefined>;
    /** missing is success */
    dropFile(name: string): Promise<void>;
    close?(): void | Promise<void>;
}

export class RemoteMemoryStore implements MemoryStorage {
    readonly readOnly = false;
    readonly #transport: MemoryTransport;
    #graph = new MemoryGraph();
    #embedding?: MemoryEmbedding;
    #vectors?: VectorBlock;
    /** the last write this cache has caught up with */
    #seq = 0;
    /** whether the cache holds the memory at all: false until a snapshot has been read */
    #loaded = false;
    #queue: Promise<unknown> = Promise.resolve();

    private constructor(transport: MemoryTransport) {
        this.#transport = transport;
    }

    /** The memory the transport keeps, read whole. Throws when the host cannot be reached. */
    static async open(transport: MemoryTransport): Promise<RemoteMemoryStore> {
        const store = new RemoteMemoryStore(transport);
        await store.#reload();
        return store;
    }

    /**
     * The same, read on first use instead: for a host that could not be reached when the run
     * started. Until it can, the graph is empty and every operation that needs it throws.
     */
    static later(transport: MemoryTransport): RemoteMemoryStore {
        return new RemoteMemoryStore(transport);
    }

    get location(): string {
        return this.#transport.location;
    }

    get graph(): MemoryGraph {
        return this.#graph;
    }

    get embedding(): MemoryEmbedding | undefined {
        return this.#embedding;
    }

    get vectors(): VectorBlock | undefined {
        if (!this.#vectors && this.#embedding) {
            this.#vectors = new VectorBlock(this.#embedding.dimensions);
        }
        return this.#vectors;
    }

    /** The last write the cache holds, for tests and diagnostics. */
    get seq(): number {
        return this.#seq;
    }

    adopt(embedding: MemoryEmbedding): void {
        const held = this.#embedding;
        if (held) {
            assertSame(held, embedding);
            return;
        }
        this.#embedding = embedding;
    }

    refresh(): Promise<void> {
        return this.#serial(() => this.#pull());
    }

    write<T>(fn: () => T): Promise<T> {
        return this.#serial(async () => {
            for (let attempt = 0; attempt < REMOTE_WRITE_ATTEMPTS; attempt++) {
                await this.#pull();
                let out: T;
                try {
                    out = fn();
                    if (out instanceof Promise) {
                        throw new Error('RemoteMemoryStore.write takes a synchronous function');
                    }
                } catch (err) {
                    if (this.#graph.dirty) {
                        await this.#discard();
                    }
                    throw err;
                }
                const write = this.#changed();
                let result: MemoryWriteResult;
                try {
                    result = await this.#transport.write(write);
                } catch (err) {
                    // Whether it landed is unknown: the next read finds out.
                    await this.#discard();
                    throw unreachable(this.location, err);
                }
                if (result.ok) {
                    this.#graph.settle();
                    this.#seq = result.seq;
                    return out;
                }
                // Another writer went first: forget what `fn` did and do it again on top of theirs.
                await this.#discard();
            }
            throw new MemoryError(
                `the memory kept by ${this.location} is busy`,
                'other runs kept writing to it; try again when they finish',
            );
        });
    }

    async putFile(file: FileBytes, id: string, opts?: RememberOptions): Promise<MemoryFile> {
        const record = fileRecord(file, id, opts);
        try {
            await this.#transport.putFile(record.path, file.data);
        } catch (err) {
            throw unreachable(this.location, err);
        }
        return record;
    }

    /** The recorded size: the host keeps the bytes the record was made from. */
    async fileSize(file: Pick<MemoryFile, 'path' | 'bytes'>): Promise<number | undefined> {
        return file.bytes;
    }

    async readFile(file: Pick<MemoryFile, 'path'>): Promise<Buffer> {
        const data = await this.#transport.readFile(storedName(file));
        if (!data) {
            throw Object.assign(new Error(`${storedName(file)} is not kept by ${this.location}`), {
                code: 'ENOENT',
            });
        }
        return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    }

    dropFile(file: Pick<MemoryFile, 'path'>): Promise<void> {
        return this.#transport.dropFile(storedName(file));
    }

    release(): void {
        void Promise.resolve(this.#transport.close?.()).catch((err) =>
            console.warn(`memory ${this.location}: closing the transport failed`, err),
        );
    }

    // --- one at a time ---

    #serial<T>(fn: () => Promise<T>): Promise<T> {
        const next = this.#queue.then(fn, fn);
        this.#queue = next.catch(() => undefined);
        return next;
    }

    // --- reading ---

    /** Drops what the cache holds that the host may not: read again now if it can be, else on next use. */
    async #discard(): Promise<void> {
        this.#loaded = false;
        await this.#reload().catch(() => undefined);
    }

    async #reload(): Promise<void> {
        let snapshot: MemorySnapshot;
        try {
            snapshot = await this.#transport.snapshot();
        } catch (err) {
            throw unreachable(this.location, err);
        }
        const graph = new MemoryGraph();
        for (const node of snapshot.nodes) {
            graph.adopt(node);
        }
        for (const e of snapshot.edges) {
            if (graph.has(e.source) && graph.has(e.target)) {
                graph.adoptEdge(e.source, e.target, e.attrs);
            }
        }
        graph.settle();
        this.#graph = graph;
        if (snapshot.embedding) {
            this.#embedding = snapshot.embedding;
        }
        this.#vectors = this.#embedding ? new VectorBlock(this.#embedding.dimensions) : undefined;
        for (const row of snapshot.vectors) {
            this.#setVector(row);
        }
        this.#seq = snapshot.seq;
        this.#loaded = true;
    }

    async #pull(): Promise<void> {
        if (!this.#loaded) {
            await this.#reload();
            return;
        }
        let changes: MemoryChanges | null;
        try {
            changes = await this.#transport.changes(this.#seq);
        } catch (err) {
            throw unreachable(this.location, err);
        }
        if (!changes) {
            await this.#reload();
            return;
        }
        if (changes.seq === this.#seq) {
            return;
        }
        if (changes.embedding && !this.#embedding) {
            this.#embedding = changes.embedding;
        }
        const graph = this.#graph;
        graph.untracked(() => {
            for (const id of changes.forgotten) {
                graph.forget(id);
                this.#vectors?.remove(id);
            }
            for (const node of changes.nodes) {
                graph.adopt(node);
            }
            for (const e of changes.edges) {
                if (graph.has(e.source) && graph.has(e.target)) {
                    graph.adoptEdge(e.source, e.target, e.attrs);
                }
            }
        });
        for (const row of changes.vectors) {
            this.#setVector(row);
        }
        this.#seq = changes.seq;
    }

    #setVector(row: MemoryVectorRow): void {
        const block = this.vectors;
        const bytes = Buffer.from(row.data, 'base64');
        const data = new Float32Array(bytes.byteLength / 4);
        new Uint8Array(data.buffer).set(bytes);
        if (block && data.length === block.dims) {
            block.set(row.id, data);
        }
    }

    // --- writing ---

    /** Exactly what the graph says changed, as one write based on this cache. */
    #changed(): MemoryWrite {
        const changes = this.#graph.changes();
        const vectors = this.#vectors;
        const nodes: MemoryNode[] = [];
        const vectorRows: MemoryVectorRow[] = [];
        for (const id of changes.nodes) {
            const node = this.#graph.get(id);
            if (!node) {
                continue;
            }
            nodes.push({ ...node });
            const v = vectors?.get(id);
            if (v) {
                vectorRows.push({
                    id,
                    data: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64'),
                });
            }
        }
        const edges: MemoryEdgeRow[] = [];
        for (const key of changes.edges) {
            const e = this.#graph.edge(key);
            if (e) {
                edges.push({ source: e.source, target: e.target, attrs: { ...e.attrs } });
            }
        }
        return {
            writeId: randomUUID(),
            baseSeq: this.#seq,
            ...(this.#embedding ? { embedding: this.#embedding } : {}),
            dropped: [...changes.dropped],
            nodes,
            edges,
            vectors: vectorRows,
        };
    }
}

/**
 * Starts an empty memory from a seed: the graph, its vectors and its files, as they are.
 * Nothing happens when the target already holds anything, or the seed holds nothing;
 * two runs seeding at once make one copy. Whether it seeded.
 */
export async function seedMemory(target: MemoryStorage, seedDir: string): Promise<boolean> {
    await target.refresh();
    if (target.graph.order > 0) {
        return false;
    }
    const seed = await MemoryStore.open(seedDir, { readOnly: true });
    try {
        const nodes = seed.graph.nodes();
        if (!nodes.length) {
            return false;
        }
        for (const node of nodes) {
            if (node.file) {
                const data = await seed.readFile(node.file);
                await target.putFile({ name: storedName(node.file), data }, node.id);
            }
        }
        if (seed.embedding) {
            target.adopt(seed.embedding);
        }
        const links = seed.graph.links();
        return await target.write(() => {
            if (target.graph.order > 0) {
                return false;
            }
            for (const node of nodes) {
                target.graph.adopt(node);
                const v = seed.vectors?.get(node.id);
                if (v) {
                    target.vectors?.set(node.id, v);
                }
            }
            for (const link of links) {
                target.graph.adoptEdge(link.source, link.target, link.attrs);
            }
            return true;
        });
    } finally {
        seed.release();
    }
}

function assertSame(held: MemoryEmbedding, wanted: MemoryEmbedding): void {
    if (held.model !== wanted.model || held.dimensions !== wanted.dimensions) {
        throw new MemoryError(
            `this memory was embedded with ${held.model} (${held.dimensions}d), ` +
                `but ${wanted.model} (${wanted.dimensions}d) is configured`,
            'restore the original model, or start a new memory',
        );
    }
}

function unreachable(location: string, err: unknown): Error {
    if (err instanceof MemoryError) {
        return err;
    }
    return Object.assign(
        new MemoryError(
            `the memory kept by ${location} could not be reached: ${err instanceof Error ? err.message : String(err)}`,
            'try again shortly',
        ),
        { cause: err },
    );
}
