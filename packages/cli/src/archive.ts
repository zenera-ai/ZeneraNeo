import { ENV_FILE } from '@zenera/engine';
import { MEMORY_DB } from '@zenera/neo';
import { createWriteStream, lstatSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { chmod, mkdir, rm, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as yauzl from 'yauzl';
import * as yazl from 'yazl';
import { CliError, invalidError, usageError } from './term.ts';

// ---------------------------------------------------------------------------
// Archives
//
// A project is a directory, so sharing one is a question about which of its
// files are the project and which are the machine it happened to run on. The
// answer is the same one `.gitignore` gives — sessions, scratch and the `.env`
// are local; `agents.yaml`, the spec, the assets and what the agents learned
// are the project — with one difference that matters: the vectors travel. A
// clone rebuilds a rag index from the documents it carries, but nothing
// rebuilds memory from its graph, and an archive is not a clone with a setup
// step waiting for it. It is the whole thing, or it is not worth sending.
//
// The format is a zip because every machine already opens one, and because a
// person who is handed an archive should be able to look inside it without
// this tool. There is one file at the root that this tool wrote — the manifest
// — and one directory beside it holding the project verbatim. Nothing else.
//
// Everything here is streaming. An assets tree with vectors in it runs to
// hundreds of megabytes, and a reader that has to hold the archive in memory
// to open it is a reader that fails on the archives worth sending.
// ---------------------------------------------------------------------------

/** Bumped when the layout below changes in a way an older `zen` cannot read. */
export const ARCHIVE_FORMAT = 1;

/** The one file at the root of the archive, outside the project directory. */
export const MANIFEST_FILE = 'zenera-export.json';

/** Written in place of `.env`: the names it declared, with no values. */
export const ENV_EXAMPLE = '.env.example';

/**
 * What the archive says about itself.
 *
 * `root` is the single directory every other entry sits under, and `import`
 * refuses anything outside it — so this is a security boundary as much as a
 * convenience, and it is checked rather than trusted.
 */
export interface ArchiveManifest {
    format: number;
    /** the project's name, which is what it is registered as on arrival */
    name: string;
    /** the directory inside the archive holding the project */
    root: string;
    exportedAt: string;
    /** the `zen` that wrote it, for a bug report that starts "it won't open" */
    cli: string;
    /** whether `assets/**\/lance/` travelled */
    vectors: boolean;
    /** whether `memory/` travelled */
    memory: boolean;
    files: number;
    bytes: number;
}

/** A file the archive will carry, found by `collect`. */
export interface ArchiveEntry {
    /** project-relative, always `/`-separated, whatever the platform uses */
    rel: string;
    abs: string;
    bytes: number;
    mode: number;
}

export interface CollectOptions {
    /** carry `assets/**\/lance/`; default true */
    vectors?: boolean;
    /** carry `memory/`; default true */
    memory?: boolean;
}

export interface Collected {
    files: ArchiveEntry[];
    bytes: number;
    /** how many paths each rule turned away, so the report can say so */
    skipped: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Choosing what travels
// ---------------------------------------------------------------------------

/**
 * Why a path was left out. These are the words the report prints, so they are
 * the ones a person reads when they wonder where something went.
 */
export type Skip =
    | 'sessions'
    | 'scratch'
    | 'git'
    | 'modules'
    | 'env'
    | 'locks'
    | 'noise'
    | 'archives'
    | 'vectors'
    | 'memory'
    | 'links';

/**
 * The rule, stated once. `rel` is project-relative and `/`-separated, and the
 * answer is the reason to skip it or `undefined` to carry it — for a directory
 * that means the whole subtree.
 *
 * The top-level anchors are deliberate: `sessions/` is run state only when it
 * is *the* sessions directory, and an asset called `sessions` five levels down
 * inside a corpus is a document like any other.
 */
export function excluded(rel: string, isDir: boolean, opts: CollectOptions = {}): Skip | undefined {
    const name = rel.slice(rel.lastIndexOf('/') + 1);
    if (isDir) {
        if (rel === 'sessions') {
            return 'sessions';
        }
        if (rel === '.tmp') {
            return 'scratch';
        }
        if (name === '.git') {
            return 'git';
        }
        if (name === 'node_modules') {
            return 'modules';
        }
        if (rel === 'memory' && opts.memory === false) {
            return 'memory';
        }
        if (name === 'lance' && rel.startsWith('assets/') && opts.vectors === false) {
            return 'vectors';
        }
        return undefined;
    }
    // The credentials never travel, in any form and behind no flag. What the
    // project needs is described by `.env.example`, which `export` synthesizes
    // from the names in this file. Its variants (`.env.test`, `.env.local`, what
    // `ZEN_ENV_FILE` names) are credentials just the same.
    if (rel === ENV_FILE || (rel.startsWith(`${ENV_FILE}.`) && rel !== ENV_EXAMPLE)) {
        return 'env';
    }
    // The memory's write-ahead log: `export` carries a snapshot of the database instead.
    if (name === '.lock' || name === `${MEMORY_DB}-wal` || name === `${MEMORY_DB}-shm`) {
        return 'locks';
    }
    if (name === '.DS_Store') {
        return 'noise';
    }
    // An archive at the top of the project is one of these, and the default
    // destination puts it there: `zen export` run twice from inside a project
    // would otherwise pack the first archive into the second. Project material
    // that happens to be a zip lives under `assets/`, where this does not look.
    if (!rel.includes('/') && name.toLowerCase().endsWith('.zip')) {
        return 'archives';
    }
    return undefined;
}

/**
 * Walks the project and returns the files that travel, in a deterministic
 * order: two exports of an unchanged tree list the same files in the same
 * sequence, which is what makes a diff of two archives mean anything.
 *
 * Symbolic links are counted and never followed. A link out of the tree is not
 * part of it, and a link back into it would be carried twice — and an archive
 * is extracted by a `zen` that refuses link entries anyway, so writing one
 * would only produce something the other end declines to open.
 */
export function collect(dir: string, opts: CollectOptions = {}): Collected {
    const root = resolve(dir);
    const files: ArchiveEntry[] = [];
    const skipped: Record<string, number> = {};

    const drop = (reason: Skip): void => {
        skipped[reason] = (skipped[reason] ?? 0) + 1;
    };

    const walk = (at: string): void => {
        const entries = readdirSync(at, { withFileTypes: true });
        // Codepoint order, not locale order: the answer must not depend on
        // which machine ran the export.
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        for (const entry of entries) {
            const abs = join(at, entry.name);
            const rel = relative(root, abs).split(sep).join('/');
            if (entry.isSymbolicLink()) {
                drop('links');
                continue;
            }
            const reason = excluded(rel, entry.isDirectory(), opts);
            if (reason) {
                drop(reason);
                continue;
            }
            if (entry.isDirectory()) {
                walk(abs);
                continue;
            }
            if (!entry.isFile()) {
                // A socket or a fifo left behind by something. Not a file.
                drop('noise');
                continue;
            }
            let stat;
            try {
                stat = lstatSync(abs);
            } catch {
                // Gone between the listing and the stat. Nothing to carry.
                continue;
            }
            files.push({ rel, abs, bytes: stat.size, mode: stat.mode & 0o777 });
        }
    };

    walk(root);
    return { files, bytes: files.reduce((n, f) => n + f.bytes, 0), skipped };
}

/**
 * A `.env` with every value removed.
 *
 * Comments and blank lines survive, because in the file `zen init` writes they
 * are the documentation of what each variable is for, and that is exactly what
 * the person on the other end needs. Anything that is neither a comment nor an
 * assignment is dropped rather than passed through: the only thing it can be
 * is the continuation of a quoted value, and a value is the one thing that
 * must not leave.
 */
export function envExample(text: string): string {
    const lines: string[] = [];
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trimStart();
        if (trimmed === '' || trimmed.startsWith('#')) {
            lines.push(line.trimEnd());
            continue;
        }
        const assigned = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
        if (assigned) {
            lines.push(`${assigned[1]}=`);
        }
    }
    return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * What a name may be once this tool turns it into a path segment or a registry
 * key. Deliberately permissive — a project is whatever someone called their
 * directory — and closed on the three things that are not names: a traversal,
 * a separator, and a leading dash that some later command would read as a flag.
 */
export function safeName(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
        return undefined;
    }
    if (value === '.' || value === '..' || value.startsWith('-')) {
        return undefined;
    }
    return /[/\\\0]/.test(value) ? undefined : value;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export interface WriteOptions {
    /** where the archive goes */
    out: string;
    /** the directory inside it that every project file sits under */
    root: string;
    entries: readonly ArchiveEntry[];
    /** files this tool makes up, keyed by their path inside `root` */
    extra?: ReadonlyMap<string, string>;
    manifest: ArchiveManifest;
    onFile?: (rel: string) => void;
}

/** Writes the archive and answers with its size on disk. */
export async function writeArchive(opts: WriteOptions): Promise<number> {
    const zip = new yazl.ZipFile();
    const out = resolve(opts.out);
    mkdirSync(dirname(out), { recursive: true });

    // Piped before anything is added: yazl reads eagerly, and an unread
    // outputStream is the whole archive held in memory.
    const sink = createWriteStream(out);
    const finished = pipeline(zip.outputStream as unknown as Readable, sink);

    zip.addBuffer(
        Buffer.from(`${JSON.stringify(opts.manifest, null, 4)}\n`, 'utf8'),
        MANIFEST_FILE,
        {
            mode: 0o644,
        },
    );
    for (const entry of opts.entries) {
        zip.addFile(entry.abs, `${opts.root}/${entry.rel}`, { mode: entry.mode });
        opts.onFile?.(entry.rel);
    }
    for (const [rel, text] of opts.extra ?? []) {
        zip.addBuffer(Buffer.from(text, 'utf8'), `${opts.root}/${rel}`, { mode: 0o644 });
    }
    zip.end();

    await finished;
    return statSync(out).size;
}

// ---------------------------------------------------------------------------
// Reading
//
// Everything below treats the archive as something a stranger sent, because
// that is the only reason it exists. A zip entry carries its own path, its own
// size and its own unix mode, and all three are claims: the path can walk out
// of the directory it was extracted into, the size can be a lie that unpacks
// to more than the disk holds, and the mode can say "this is a symbolic link",
// which is how an unpacker is talked into writing outside the tree it checked.
// ---------------------------------------------------------------------------

/** No project has this many files, and no archive this tool wrote does. */
const MAX_ENTRIES = 200_000;

/** Nor this many bytes once unpacked. Both bounds exist to stop a zip bomb. */
const MAX_BYTES = 8 * 1024 ** 3;

/** A manifest is a small json file; anything larger is not one. */
const MAX_MANIFEST = 64 * 1024;

/** The file-type bits of a unix mode, and the values we recognise. */
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

/**
 * The absolute path an entry may be written to, or `undefined` to refuse it.
 *
 * Exported because it is the guard, and a guard that is not tested directly is
 * a guard nobody knows the shape of.
 */
export function safePath(name: string, root: string, into: string): string | undefined {
    if (name.length === 0 || name.includes('\\') || name.includes('\0')) {
        return undefined;
    }
    if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
        return undefined;
    }
    const parts = name.split('/');
    if (parts.some((part) => part === '' || part === '.' || part === '..')) {
        return undefined;
    }
    if (parts.length < 2 || parts[0] !== root) {
        return undefined;
    }
    // Every segment has been checked, so this cannot fail — which is the point
    // of asking. A guard whose last step is redundant is one that still holds
    // when an earlier step is changed by someone who missed the reason for it.
    const base = resolve(into);
    const at = resolve(base, ...parts.slice(1));
    return at.startsWith(base + sep) ? at : undefined;
}

/**
 * Refuses symlinks and non-regular unix file types (FIFOs, device nodes,
 * sockets). Archives written on DOS/Windows carry 0 in the type bits and are
 * allowed through.
 */
function checkUnixType(fileName: string, externalFileAttributes: number, isDir: boolean): void {
    const kind = (externalFileAttributes >>> 16) & S_IFMT;
    if (kind === S_IFLNK) {
        throw invalidError(
            `${fileName} is a symbolic link`,
            'a link can point out of the directory being written to',
        );
    }
    if (kind === 0) {
        return;
    }
    if (isDir && kind !== S_IFDIR) {
        throw invalidError(
            `${fileName} is not a directory`,
            'this archive was not written by `zen export`',
        );
    }
    if (!isDir && kind !== S_IFREG) {
        throw invalidError(
            `${fileName} is not a regular file`,
            'this archive was not written by `zen export`',
        );
    }
}

/** Folds case and Unicode composition (macOS APFS/HFS+ NFC/NFD equivalence). */
const foldPath = (p: string): string => p.normalize('NFC').toLowerCase();

/**
 * Registers every directory prefix of `dirRel` and rejects collisions against
 * already-seen files or directories that differ only in case or Unicode form.
 */
function checkDirChain(
    dirRel: string,
    root: string,
    sourceName: string,
    seenFiles: Map<string, string>,
    seenDirs: Map<string, string>,
): void {
    const parts = dirRel.split('/');
    for (let i = 1; i <= parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        const dirKey = foldPath(dir);
        const conflictingFile = seenFiles.get(dirKey);
        if (conflictingFile !== undefined) {
            throw invalidError(
                `${sourceName} collides with file ${root}/${conflictingFile}`,
                'this archive was not written by `zen export`',
            );
        }
        const prevDir = seenDirs.get(dirKey);
        if (prevDir !== undefined && prevDir !== dir) {
            throw invalidError(
                `${root}/${dir}/ collides with ${root}/${prevDir}/ on case-insensitive or normalizing filesystems`,
                'archives must not contain names that collide after case/Unicode folding',
            );
        }
        seenDirs.set(dirKey, dir);
    }
}

/**
 * Refuses duplicate paths, paths that collide on case-insensitive or
 * Unicode-normalizing filesystems (macOS / Windows), and file-vs-directory
 * collisions before anything lands on disk.
 */
function checkCollision(
    fileName: string,
    root: string,
    seenFiles: Map<string, string>,
    seenDirs: Map<string, string>,
): void {
    const rel = fileName.slice(root.length + 1);
    const key = foldPath(rel);
    const existing = seenFiles.get(key);
    if (existing !== undefined) {
        if (existing === rel) {
            throw invalidError(
                `duplicate entry ${fileName}`,
                'this archive was not written by `zen export`',
            );
        }
        throw invalidError(
            `${fileName} collides with ${root}/${existing} on case-insensitive or normalizing filesystems`,
            'archives must not contain names that collide after case/Unicode folding',
        );
    }
    const existingDir = seenDirs.get(key);
    if (existingDir !== undefined) {
        throw invalidError(
            `${fileName} collides with directory ${root}/${existingDir}/`,
            'this archive was not written by `zen export`',
        );
    }
    const slash = rel.lastIndexOf('/');
    if (slash > 0) {
        checkDirChain(rel.slice(0, slash), root, fileName, seenFiles, seenDirs);
    }
    seenFiles.set(key, rel);
}

/**
 * Refuses to unpack through a pre-existing symbolic link at or inside `into`
 * (for example under `--force`). Ancestors above `into` (such as `/var` ->
 * `/private/var` on macOS) are intentionally not checked.
 */
function assertNoSymlinkInside(into: string, to: string): void {
    const base = resolve(into);
    const check = (path: string): boolean => {
        try {
            if (lstatSync(path).isSymbolicLink()) {
                throw invalidError(
                    `${path} is a symbolic link`,
                    'refusing to unpack through an existing symbolic link',
                );
            }
            return true;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                return false;
            }
            throw err;
        }
    };
    if (!check(base)) {
        return;
    }
    let current = base;
    for (const part of relative(base, to).split(sep)) {
        current = join(current, part);
        if (!check(current)) {
            return;
        }
    }
}

/** Turns raw yauzl structural/stream errors into user-facing invalid archive errors. */
function asArchiveError(err: unknown, file: string): Error {
    if (err instanceof CliError) {
        return err;
    }
    // Preserve real host I/O errors (EACCES, ENOSPC, EROFS, ...) rather than
    // mislabeling a filesystem failure as a corrupt archive, while still
    // wrapping Node stream errors like ERR_STREAM_PREMATURE_CLOSE.
    const errnoErr = err as NodeJS.ErrnoException | null;
    if (
        typeof errnoErr?.errno === 'number' &&
        typeof errnoErr.code === 'string' &&
        /^E[A-Z]+$/.test(errnoErr.code)
    ) {
        return err as Error;
    }
    const detail = err instanceof Error ? err.message : String(err);
    return invalidError(`${file} is not a valid archive`, detail);
}

/**
 * Reads the manifest, and nothing else. Opening is cheap — it reads the
 * central directory and no file data — so `import` can describe what it is
 * about to do, and decide where to put it, before it writes anything.
 */
export async function readManifest(file: string): Promise<ArchiveManifest> {
    const zip = await yauzl
        .openPromise(file, { lazyEntries: true, validateEntrySizes: true })
        .catch((err: unknown) => {
            throw usageError(
                `${file} is not a readable zip archive`,
                err instanceof Error ? err.message : undefined,
            );
        });
    let found: string | undefined;
    let drained = false;
    try {
        if (zip.entryCount > MAX_ENTRIES) {
            throw invalidError(`this archive holds more than ${MAX_ENTRIES} entries`);
        }
        let scanned = 0;
        for await (const entry of zip.eachEntry()) {
            if (++scanned > MAX_ENTRIES) {
                throw invalidError(`this archive holds more than ${MAX_ENTRIES} entries`);
            }
            if (entry.fileName !== MANIFEST_FILE) {
                continue;
            }
            if (entry.isEncrypted()) {
                throw invalidError(`${MANIFEST_FILE} is encrypted`, 'zen does not write those');
            }
            checkUnixType(entry.fileName, entry.externalFileAttributes, false);
            if (entry.uncompressedSize > MAX_MANIFEST) {
                throw invalidError(`${MANIFEST_FILE} is implausibly large`);
            }
            found = await readLimited(await zip.openReadStreamPromise(entry), MAX_MANIFEST);
            break;
        }
        drained = found === undefined;
    } catch (err) {
        throw asArchiveError(err, file);
    } finally {
        if (!drained) {
            zip.close();
        }
    }
    if (found === undefined) {
        throw usageError(
            `${file} has no ${MANIFEST_FILE}`,
            'only an archive written by `zen export` can be imported',
        );
    }
    return parseManifest(found);
}

/** Checked rather than trusted: every field here arrives from the archive. */
function parseManifest(text: string): ArchiveManifest {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw invalidError(`${MANIFEST_FILE} is not valid json`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw invalidError(`${MANIFEST_FILE} must be a json object`);
    }
    const raw = parsed as Record<string, unknown>;
    const format = typeof raw.format === 'number' ? raw.format : 0;
    if (format > ARCHIVE_FORMAT) {
        throw invalidError(
            `this archive is format ${format}, and this zen reads ${ARCHIVE_FORMAT}`,
            'upgrade: npm i -g @zenera/cli',
        );
    }
    const name = safeName(raw.name);
    const root = safeName(raw.root);
    if (!name || !root) {
        throw invalidError(`${MANIFEST_FILE} names the project in a way zen will not write`);
    }
    return {
        format,
        name,
        root,
        exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : '',
        cli: typeof raw.cli === 'string' ? raw.cli : 'unknown',
        vectors: raw.vectors !== false,
        memory: raw.memory !== false,
        files: typeof raw.files === 'number' ? raw.files : 0,
        bytes: typeof raw.bytes === 'number' ? raw.bytes : 0,
    };
}

export interface ExtractOptions {
    file: string;
    /** the directory the project's own files land in */
    into: string;
    /** the directory inside the archive they are expected to come from */
    root: string;
    onFile?: (rel: string) => void;
}

export interface Extracted {
    files: number;
    bytes: number;
}

/**
 * Validates the archive's central directory before anything is created on disk:
 * entry counts (including directories), file types, paths, collisions, and
 * declared total size. No file payload is decompressed here, so streaming stays
 * cheap even for large archives.
 */
async function preflight(opts: ExtractOptions): Promise<void> {
    const zip = await yauzl
        .openPromise(opts.file, { lazyEntries: true, validateEntrySizes: true })
        .catch((err: unknown) => {
            throw usageError(
                `${opts.file} is not a readable zip archive`,
                err instanceof Error ? err.message : undefined,
            );
        });
    let drained = false;
    try {
        if (zip.entryCount > MAX_ENTRIES) {
            throw invalidError(`this archive holds more than ${MAX_ENTRIES} entries`);
        }
        let entries = 0;
        let manifests = 0;
        let declaredBytes = 0;
        const seenFiles = new Map<string, string>();
        const seenDirs = new Map<string, string>();

        for await (const entry of zip.eachEntry()) {
            if (++entries > MAX_ENTRIES) {
                throw invalidError(`this archive holds more than ${MAX_ENTRIES} entries`);
            }
            if (entry.fileName === MANIFEST_FILE) {
                if (++manifests > 1) {
                    throw invalidError(
                        `duplicate ${MANIFEST_FILE} entry`,
                        'this archive was not written by `zen export`',
                    );
                }
                if (entry.isEncrypted()) {
                    throw invalidError(`${MANIFEST_FILE} is encrypted`, 'zen does not write those');
                }
                checkUnixType(entry.fileName, entry.externalFileAttributes, false);
                continue;
            }
            if (entry.fileName.endsWith('/')) {
                checkUnixType(entry.fileName, entry.externalFileAttributes, true);
                const dirName = entry.fileName.slice(0, -1);
                if (dirName !== opts.root) {
                    if (!safePath(dirName, opts.root, opts.into)) {
                        throw invalidError(
                            `${entry.fileName} does not belong under ${opts.root}/`,
                            'this archive was not written by `zen export`',
                        );
                    }
                    checkDirChain(
                        dirName.slice(opts.root.length + 1),
                        opts.root,
                        entry.fileName,
                        seenFiles,
                        seenDirs,
                    );
                }
                continue;
            }
            if (entry.isEncrypted()) {
                throw invalidError(`${entry.fileName} is encrypted`, 'zen does not write those');
            }
            checkUnixType(entry.fileName, entry.externalFileAttributes, false);
            declaredBytes += entry.uncompressedSize;
            if (declaredBytes > MAX_BYTES) {
                throw invalidError('this archive unpacks to more than 8 GiB');
            }
            const to = safePath(entry.fileName, opts.root, opts.into);
            if (!to) {
                throw invalidError(
                    `${entry.fileName} does not belong under ${opts.root}/`,
                    'this archive was not written by `zen export`',
                );
            }
            checkCollision(entry.fileName, opts.root, seenFiles, seenDirs);
            assertNoSymlinkInside(opts.into, to);
        }
        drained = true;
    } catch (err) {
        throw asArchiveError(err, opts.file);
    } finally {
        if (!drained) {
            zip.close();
        }
    }
}

/**
 * Unpacks the project into `into`, refusing anything the archive claims that
 * this tool would not have written. Nothing is executed, then or afterwards:
 * an archive carries `scripts/` and a `.github/` tree, and the only safe thing
 * to do with a stranger's script is to leave it on disk and say where it is.
 */
export async function extractArchive(opts: ExtractOptions): Promise<Extracted> {
    await preflight(opts);

    const zip = await yauzl
        .openPromise(opts.file, { lazyEntries: true, validateEntrySizes: true })
        .catch((err: unknown) => {
            throw usageError(
                `${opts.file} is not a readable zip archive`,
                err instanceof Error ? err.message : undefined,
            );
        });
    const base = resolve(opts.into);
    const intoExisted = lstatSync(base, { throwIfNoEntry: false }) !== undefined;
    const createdFiles: string[] = [];
    const createdDirs = new Set<string>();
    let files = 0;
    let bytes = 0;
    let drained = false;
    try {
        for await (const entry of zip.eachEntry()) {
            // Directories arrive as their own entries; the tree is made from
            // the file paths instead, so an empty one simply does not travel.
            if (entry.fileName === MANIFEST_FILE || entry.fileName.endsWith('/')) {
                continue;
            }
            const to = safePath(entry.fileName, opts.root, opts.into);
            if (!to) {
                throw invalidError(
                    `${entry.fileName} does not belong under ${opts.root}/`,
                    'this archive was not written by `zen export`',
                );
            }
            assertNoSymlinkInside(opts.into, to);
            if (intoExisted) {
                const missing: string[] = [];
                let cur = dirname(to);
                while (cur !== base && cur.startsWith(base + sep)) {
                    if (lstatSync(cur, { throwIfNoEntry: false }) !== undefined) {
                        break;
                    }
                    missing.push(cur);
                    cur = dirname(cur);
                }
                for (let i = missing.length - 1; i >= 0; i--) {
                    createdDirs.add(missing[i]);
                }
            }
            const existedBefore = lstatSync(to, { throwIfNoEntry: false }) !== undefined;
            await mkdir(dirname(to), { recursive: true });
            const stream = await zip.openReadStreamPromise(entry);
            // The mode is the archive's claim, so it is replaced rather than
            // honoured. A shell script has to be runnable to be useful; there
            // is no other reason for anything here to carry a bit.
            const mode = entry.fileName.endsWith('.sh') ? 0o755 : 0o644;
            let entryBytes = 0;
            const guard = new Transform({
                transform(chunk: Buffer, _enc, cb) {
                    entryBytes += chunk.length;
                    bytes += chunk.length;
                    if (entryBytes > entry.uncompressedSize) {
                        cb(
                            invalidError(
                                `${entry.fileName} expands beyond its declared size`,
                                'the archive header does not match its compressed stream',
                            ),
                        );
                        return;
                    }
                    if (bytes > MAX_BYTES) {
                        cb(invalidError('this archive unpacks to more than 8 GiB'));
                        return;
                    }
                    cb(null, chunk);
                },
            });
            let opened = false;
            const sink = createWriteStream(to, { mode });
            sink.once('open', () => {
                opened = true;
            });
            try {
                await pipeline(stream, guard, sink);
                await chmod(to, mode);
                if (!existedBefore) {
                    createdFiles.push(to);
                }
            } catch (err) {
                if (opened) {
                    createdFiles.push(to);
                }
                throw asArchiveError(err, opts.file);
            }
            files += 1;
            opts.onFile?.(entry.fileName.slice(opts.root.length + 1));
        }
        drained = true;
    } catch (err) {
        if (!intoExisted) {
            await rm(base, { recursive: true, force: true }).catch(() => {});
        } else {
            for (const created of createdFiles) {
                await unlink(created).catch(() => {});
            }
            for (const dir of [...createdDirs].reverse()) {
                await rmdir(dir).catch(() => {});
            }
        }
        throw asArchiveError(err, opts.file);
    } finally {
        // Reaching the end closes it; leaving early does not.
        if (!drained) {
            zip.close();
        }
    }
    return { files, bytes };
}

async function readLimited(stream: Readable, maxBytes: number): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
        const buf = chunk as Buffer;
        total += buf.length;
        if (total > maxBytes) {
            stream.destroy();
            throw invalidError(`${MANIFEST_FILE} is implausibly large`);
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
}
