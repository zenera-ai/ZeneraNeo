// A chat session read for a search index, from wherever its files are: this disk, or a host's
// copy of them in object storage (ZeneraLite indexes the checkpoints its `state` store saves, so
// sleeping pods are never woken to be read). The layout (session.json, run logs, workspace) stays
// this package's business: a host gets a versioned, plain-text view and never parses the files.
//   SESSION_INDEX_VERSION  - the version of what readSessionForIndex returns
//   SessionFiles           - what a host gives: a session's files listed, and read by path
//   sessionFilesAt         - SessionFiles over a session folder on this disk
//   readSessionForIndex    - the session's metadata, each run's user and agent messages, the
//                            text of its workspace pages, and its workspace files
//   pageText               - an HTML page's title, description, og:image and visible text
// Used by hosts that index chats (ZeneraLite's zenera-app search indexer).
import { EventType, type AGUIEvent } from '@ag-ui/core';
import type { SessionMeta } from '@zenera/engine';
import { WORKSPACE_MOUNT, type AgentState, type Payload } from '@zenera/neo';
import type { Dirent } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseRunLog, RUN_LOG_DIR, runLogName } from './runLog.ts';

export const SESSION_INDEX_VERSION = 1;

/** Inside a session folder ('/' separated): where the index reads from. */
const META = '.data/session.json';
const STATE = '.data/state.json';
const BLOBS = '.data/blobs';
const WORKSPACE = 'workspace';
/** Workspace folders that are tooling, not the agent's work: never listed. */
const SKIPPED_DIRS = new Set(['node_modules', '__pycache__']);
const PAGE = /\.html?$/i;
const ADDRESS = /^[0-9a-f]{64}$/;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_TEXT = 200_000;

export interface SessionFile {
    /** relative to the session folder, '/' separated: `agui/1764…-r1.ndjson`, `workspace/a.html` */
    path: string;
    /** bytes, when known: pages over the limit are listed but not read */
    size?: number;
}

/** A session's files, wherever they are kept. */
export interface SessionFiles {
    list(): Promise<SessionFile[]>;
    /** one listed path's content */
    read(path: string): Promise<Buffer>;
}

export interface SessionIndexOptions {
    /** false: the caller has this file indexed already (unchanged); default: read everything */
    want?: (path: string) => boolean;
    /** where the agent sees its workspace (the project's sandbox.workdir); `/workspace` by default */
    workspaceMount?: string;
    /** pages bigger than this are listed as files only; 2 MiB by default */
    maxPageBytes?: number;
}

export interface IndexedMessage {
    /** the message id the chat shows it under (AG-UI messageId; a trajectory node for old chats) */
    id: string;
    role: 'user' | 'assistant';
    /** the agent that wrote it */
    agent?: string;
    text: string;
    /** what the user attached: names and the agent's paths */
    files?: { name: string; path: string }[];
    /** when it was written; missing in logs from before events had times: use its run's `startedAt` */
    at?: string;
}

/**
 * finished  - answered; waiting - suspended on an interrupt (a question, credit, a timer);
 * cancelled - stopped by the user; failed - ended with an error (`error`);
 * open      - no end yet: still going, or cut off by a restart
 */
export type IndexedRunStatus = 'finished' | 'waiting' | 'cancelled' | 'failed' | 'open';

export interface IndexedRun {
    /** the file it was read from; replace everything indexed from it when it changes */
    source: string;
    runId: string;
    startedAt: string;
    status: IndexedRunStatus;
    error?: { code: string; message: string };
    /** the user's and the main agent's messages, in order; subagents, reasoning and tools left out */
    messages: IndexedMessage[];
}

export interface IndexedPage {
    source: string;
    /** the agent's path: /workspace/report/index.html */
    path: string;
    title?: string;
    description?: string;
    /** og:image as the page wrote it, relative to the page */
    image?: string;
    text: string;
}

export interface IndexedFile {
    source: string;
    /** the agent's path: /workspace/data/report.pdf */
    path: string;
    size?: number;
}

export interface SessionIndex {
    version: typeof SESSION_INDEX_VERSION;
    /** null: no metadata (a session never run) */
    meta: {
        title?: string;
        createdAt?: string;
        lastRunAt?: string;
        lastFailure?: SessionMeta['lastFailure'];
        failureSeenAt?: string;
    } | null;
    /** the wanted runs, oldest first; a chat from before run logs is one run read from its state */
    runs: IndexedRun[];
    /** the wanted pages */
    pages: IndexedPage[];
    /** every workspace file, pages included, wanted or not: what the session has now */
    files: IndexedFile[];
    /** files that could not be read or understood; the rest of the index is still good */
    problems: { source: string; error: string }[];
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A session folder on this disk; tooling folders and dot folders in the workspace are skipped. */
export function sessionFilesAt(dir: string): SessionFiles {
    async function walk(rel: string, out: SessionFile[]): Promise<void> {
        let entries: Dirent[];
        try {
            entries = await readdir(join(dir, rel), { withFileTypes: true });
        } catch (err) {
            // A session that is not there (yet) has no files.
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw err;
        }
        const inWorkspace = rel === WORKSPACE || rel.startsWith(`${WORKSPACE}/`);
        for (const e of entries) {
            const path = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) {
                if (inWorkspace && (e.name.startsWith('.') || SKIPPED_DIRS.has(e.name))) continue;
                await walk(path, out);
            } else if (e.isFile()) {
                out.push(
                    inWorkspace ? { path, size: (await stat(join(dir, path))).size } : { path },
                );
            }
        }
    }
    return {
        async list() {
            const out: SessionFile[] = [];
            await walk('', out);
            return out;
        },
        read(path) {
            const parts = path.split('/');
            if (parts.some((p) => p === '..' || p === '')) {
                throw new Error(`not a session path: ${JSON.stringify(path)}`);
            }
            return readFile(join(dir, ...parts));
        },
    };
}

export async function readSessionForIndex(
    files: SessionFiles,
    opts: SessionIndexOptions = {},
): Promise<SessionIndex> {
    const want = opts.want ?? (() => true);
    const mount = (opts.workspaceMount ?? WORKSPACE_MOUNT).replace(/\/+$/, '');
    const maxPage = opts.maxPageBytes ?? MAX_PAGE_BYTES;
    const listed = await files.list();
    const has = new Set(listed.map((f) => f.path));
    const index: SessionIndex = {
        version: SESSION_INDEX_VERSION,
        meta: null,
        runs: [],
        pages: [],
        files: [],
        problems: [],
    };
    const attempt = async (source: string, work: () => Promise<void>) => {
        try {
            await work();
        } catch (err) {
            index.problems.push({ source, error: messageOf(err) });
        }
    };

    if (has.has(META)) {
        await attempt(META, async () => {
            const meta = JSON.parse(
                (await files.read(META)).toString('utf8'),
            ) as Partial<SessionMeta>;
            index.meta = {
                ...(meta.title ? { title: meta.title } : {}),
                ...(meta.createdAt ? { createdAt: meta.createdAt } : {}),
                ...(meta.lastRunAt ? { lastRunAt: meta.lastRunAt } : {}),
                ...(meta.lastFailure ? { lastFailure: meta.lastFailure } : {}),
                ...(meta.failureSeenAt ? { failureSeenAt: meta.failureSeenAt } : {}),
            };
        });
    }

    const logs = listed
        .flatMap((f) => {
            const [dir, name, ...rest] = f.path.split('/');
            const run = dir === RUN_LOG_DIR && name && !rest.length ? runLogName(name) : null;
            return run ? [{ source: f.path, ...run }] : [];
        })
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (const log of logs) {
        if (!want(log.source)) continue;
        await attempt(log.source, async () => {
            const events = parseRunLog((await files.read(log.source)).toString('utf8'));
            index.runs.push({
                source: log.source,
                runId: log.runId,
                startedAt: log.startedAt,
                ...runStatus(events.at(-1)),
                messages: runMessages(events),
            });
        });
    }
    // As history.ts shows it: a chat with run logs is its logs; one from before them, its state.
    if (!logs.length && has.has(STATE) && want(STATE)) {
        await attempt(STATE, async () => {
            index.runs.push({
                source: STATE,
                runId: 'state',
                startedAt: index.meta?.createdAt ?? new Date(0).toISOString(),
                status: 'finished',
                messages: await stateMessages(files, has),
            });
        });
    }

    for (const f of listed) {
        if (!f.path.startsWith(`${WORKSPACE}/`)) continue;
        const path = `${mount}/${f.path.slice(WORKSPACE.length + 1)}`;
        index.files.push({
            source: f.path,
            path,
            ...(f.size !== undefined ? { size: f.size } : {}),
        });
        if (!PAGE.test(f.path) || !want(f.path) || (f.size ?? 0) > maxPage) continue;
        await attempt(f.path, async () => {
            const bytes = await files.read(f.path);
            if (bytes.length > maxPage) return;
            index.pages.push({ source: f.path, path, ...pageText(bytes.toString('utf8')) });
        });
    }
    return index;
}

function runStatus(last: AGUIEvent | undefined): Pick<IndexedRun, 'status' | 'error'> {
    if (last?.type === EventType.RUN_ERROR) {
        const e = last as { code?: string; message?: string };
        return {
            status: 'failed',
            error: { code: e.code ?? 'error', message: e.message ?? 'the run failed' },
        };
    }
    if (last?.type === EventType.RUN_FINISHED) {
        const outcome = (last as { outcome?: { type?: string } }).outcome?.type;
        return {
            status:
                outcome === 'interrupt'
                    ? 'waiting'
                    : outcome === 'cancelled'
                      ? 'cancelled'
                      : 'finished',
        };
    }
    return { status: 'open' };
}

/** The user's message (the run's input) and the main agent's texts; deltas are compacted already. */
function runMessages(events: AGUIEvent[]): IndexedMessage[] {
    const out: IndexedMessage[] = [];
    const texts = new Map<string, IndexedMessage>();
    // Logs written before RunLog stamped events have no times: their messages take the run's.
    const at = (e: AGUIEvent) =>
        typeof e.timestamp === 'number' ? { at: new Date(e.timestamp).toISOString() } : {};
    for (const e of events) {
        if (e.type === EventType.RUN_STARTED) {
            const input = (e as { input?: { messages?: unknown[] } }).input;
            for (const m of input?.messages ?? []) {
                const msg = m as { id?: string; role?: string; content?: unknown };
                if (msg.role !== 'user' || typeof msg.id !== 'string') continue;
                const { text, files } = contentText(msg.content);
                if (text || files.length) {
                    out.push({
                        id: msg.id,
                        role: 'user',
                        text,
                        ...(files.length ? { files } : {}),
                        ...at(e),
                    });
                }
            }
        } else if (e.type === EventType.TEXT_MESSAGE_START) {
            const s = e as { messageId: string; name?: string; subagentRunId?: string };
            if (s.subagentRunId) continue;
            const msg: IndexedMessage = {
                id: s.messageId,
                role: 'assistant',
                ...(s.name ? { agent: s.name } : {}),
                text: '',
                ...at(e),
            };
            texts.set(s.messageId, msg);
            out.push(msg);
        } else if (e.type === EventType.TEXT_MESSAGE_CONTENT) {
            const msg = texts.get(e.messageId);
            if (msg) msg.text += e.delta;
        }
    }
    return out.map((m) => ({ ...m, text: m.text.trim() })).filter((m) => m.text || m.files?.length);
}

/** A message's content as uploads.ts's contentOf builds it: a string, or text and file parts. */
function contentText(content: unknown): { text: string; files: { name: string; path: string }[] } {
    if (typeof content === 'string') return { text: content.trim(), files: [] };
    const texts: string[] = [];
    const files: { name: string; path: string }[] = [];
    for (const part of Array.isArray(content) ? content : []) {
        const p = part as {
            type?: string;
            text?: string;
            source?: { value?: string };
            metadata?: { name?: string };
        };
        if (p.type === 'text' && typeof p.text === 'string') texts.push(p.text);
        else if (typeof p.source?.value === 'string') {
            const path = p.source.value;
            files.push({ name: p.metadata?.name ?? path.split('/').pop() ?? path, path });
        }
    }
    return { text: texts.join('\n').trim(), files };
}

/** A chat from before run logs: its trajectory's user inputs and model texts, as history.ts did. */
async function stateMessages(files: SessionFiles, has: Set<string>): Promise<IndexedMessage[]> {
    const state = JSON.parse((await files.read(STATE)).toString('utf8')) as AgentState;
    const resolve = async (p: Payload): Promise<string> => {
        const path = ADDRESS.test(p.sha256)
            ? `${BLOBS}/${p.sha256.slice(0, 2)}/${p.sha256.slice(2, 4)}/${p.sha256}`
            : '';
        if (!has.has(path)) throw new Error(`payload ${p.sha256} is not in the session`);
        return (await files.read(path)).toString('utf8');
    };
    const out: IndexedMessage[] = [];
    for (const node of state.trajectory ?? []) {
        if (node.type === 'user_input' && !node.synthetic) {
            const texts: string[] = [];
            for (const part of node.content) {
                if (part.type === 'text') texts.push(await resolve(part.text));
            }
            const text = texts.join('\n').trim();
            if (text) out.push({ id: node.id, role: 'user', text, at: node.ts });
        } else if (node.type === 'llm_call') {
            const text = (await resolve(node.text)).trim();
            if (text) {
                out.push({ id: node.id, role: 'assistant', agent: node.agent, text, at: node.ts });
            }
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Page text
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '–',
    mdash: '—',
    hellip: '…',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”',
    laquo: '«',
    raquo: '»',
    bull: '•',
    middot: '·',
    times: '×',
    copy: '©',
    reg: '®',
    trade: '™',
    euro: '€',
    pound: '£',
    deg: '°',
};

function decode(s: string): string {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, name: string) => {
        if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole;
        const code =
            name[1] === 'x' || name[1] === 'X'
                ? parseInt(name.slice(2), 16)
                : Number(name.slice(1));
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
}

const oneLine = (s: string) => decode(s).replace(/\s+/g, ' ').trim();

function attr(tag: string, name: string): string | undefined {
    const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
    return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

const BLOCK =
    /<\/?(?:p|div|section|article|header|footer|main|nav|aside|h[1-6]|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|caption|br|hr|blockquote|pre|figure|figcaption|form|fieldset|legend|label|button|details|summary|option)\b[^>]*>/gi;
const HIDDEN = /<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1\s*>/gi;

/** What a page says: its <title>, meta description, og:image and the text a reader sees. */
export function pageText(html: string): {
    title?: string;
    description?: string;
    image?: string;
    text: string;
} {
    const meta = new Map<string, string>();
    for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
        const key = (attr(tag, 'property') ?? attr(tag, 'name'))?.toLowerCase();
        const content = attr(tag, 'content');
        if (key && content !== undefined && !meta.has(key)) meta.set(key, oneLine(content));
    }
    const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1];
    const title = (titleTag && oneLine(titleTag)) || meta.get('og:title');
    const description = meta.get('description') || meta.get('og:description');
    const image = meta.get('og:image');

    const body = html
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(HIDDEN, ' ')
        // an element left open swallows the rest, as a browser would not show it either
        .replace(/<(script|style|noscript|template|svg)\b[\s\S]*$/i, ' ')
        .replace(/<img\b[^>]*>/gi, (tag) => ` ${attr(tag, 'alt') ?? ''} `)
        .replace(BLOCK, '\n')
        .replace(/<[^>]*>/g, ' ');
    const text = decode(body)
        .split('\n')
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
        .slice(0, MAX_PAGE_TEXT);
    return {
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(image ? { image } : {}),
        text,
    };
}
