import type { FileBytes, RememberOptions } from './files.ts';
import type { MemoryGraph } from './graph.ts';
import type { MemoryEmbedding } from './store.ts';
import type { MemoryFile } from './types.ts';
import type { VectorBlock } from './vectors.ts';

// ---------------------------------------------------------------------------
// Where a memory is kept, as `MemoryIndex` sees it
//
// The index knows what memory operations mean; a storage knows how to keep the
// graph, its vectors and its remembered files. Two exist: `MemoryStore`, one
// SQLite database and a `files/` directory on this machine, and
// `RemoteMemoryStore`, the same graph kept by a host behind a `MemoryTransport`
// (remote.ts) — which is how a host such as ZeneraLite lets runs on different
// machines share one memory.
//
// Both hold the whole graph in memory as a cache and persist only what a write
// changed (`MemoryGraph.changes()`). `refresh` catches the cache up with what
// others committed; `write(fn)` catches up, runs `fn` against the graph as it
// now stands, and persists exactly what `fn` changed — or nothing, if `fn`
// throws. `fn` is synchronous and may run more than once: a remote write that
// loses a race to another writer runs it again against the newer graph.
// ---------------------------------------------------------------------------

export interface MemoryStorage {
    /** what to call it in reports and errors: a directory, or the host keeping it */
    readonly location: string;
    readonly readOnly: boolean;
    readonly graph: MemoryGraph;
    readonly embedding: MemoryEmbedding | undefined;
    /** absent when no embedder is configured; recall then falls back to term overlap */
    readonly vectors: VectorBlock | undefined;
    /** records the vectoriser in use; a mismatch with the one already kept is fatal */
    adopt(embedding: MemoryEmbedding): void;
    /** catches the cache up with what others committed */
    refresh(): void | Promise<void>;
    /** catches up, runs `fn`, persists what it changed; `fn` may run again after a lost race */
    write<T>(fn: () => T): T | Promise<T>;
    /** keeps a remembered file's bytes under `id`, before the node naming it is written */
    putFile(file: FileBytes, id: string, opts?: RememberOptions): Promise<MemoryFile>;
    /** a remembered file's size as kept, or undefined when it is missing */
    fileSize(file: Pick<MemoryFile, 'path' | 'bytes'>): Promise<number | undefined>;
    /** a remembered file's bytes; missing throws with `code: 'ENOENT'` */
    readFile(file: Pick<MemoryFile, 'path'>): Promise<Buffer>;
    /** drops a remembered file's bytes; missing is success */
    dropFile(file: Pick<MemoryFile, 'path'>): Promise<void>;
    /** lets go of whatever it holds; the storage is not used again */
    release(): void;
}
