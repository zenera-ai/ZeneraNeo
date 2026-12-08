// ---------------------------------------------------------------------------
// The zen socket: how a run's own sandbox commands reach the host, as that run
//
// Part of @zenera/engine. Code the agent writes runs in a sandbox that holds no credential of the
// run's - no broker token, no key. Some of what that code needs is only the host's to do as the
// run's user: call the user's MCP tools, get a token for a connected account. A plugin offers
// that as routes (`ZenPlugin.routes`), and the engine serves them here: HTTP with JSON bodies
// over a Unix socket in a folder bound read-only into the session's sandbox at
// /run/zenera/zen (`ZEN_SOCKET` on every command). Who is asking is never read from a request:
// the socket belongs to one session, and is served only while one of its runs is open, by that
// run's plugins - which hold whatever the host gave the run.
//
// The folder is the session's, so a sandbox that outlives a run (a kept podman container, a
// page's call) keeps the same mount; the socket in it comes and goes with the runs. Between
// runs a command finds no socket, which the libraries report as "unavailable here".
//
// Main functions:
//   socketDir       - the host folder of a session's socket (under the temp dir, so it is shared
//                     with a podman engine that sees TMPDIR, and covered by bwrap's own /tmp)
//   prepareSocketDir - creates it: private parent, the session's folder only traversable
//   checkRoutes     - the routes of a run's plugins, by prefix; refuses bad or duplicate prefixes
//   openZenSocket   - serves routes on the session's socket until closed
//
// Used by: sandbox.ts (buildSandbox mounts the folder and sets ZEN_SOCKET); engine.ts (opens the
// socket for a run whose plugins have routes, closes it with the engine); plugins.ts (the
// types of ZenPlugin.routes). The clients: runtime/python/zenera/_socket.py (zenera.mcp, ...).
// ---------------------------------------------------------------------------
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Logger } from './errors.ts';

/** Where a session's socket folder appears in its sandbox. */
export const ZEN_SOCKET_DIR = '/run/zenera/zen';
/** The socket, as commands name it; also the value of `ZEN_SOCKET`. */
export const ZEN_SOCKET = `${ZEN_SOCKET_DIR}/zen.sock`;
export const ZEN_SOCKET_ENV = 'ZEN_SOCKET';

const SOCKET_FILE = 'zen.sock';
const MAX_BODY_BYTES = 4 * 2 ** 20;
const MAX_IN_FLIGHT = 8;
const PREFIX = /^\/[a-z][a-z0-9-]*$/;

/** One request to a route: the path after the route's prefix (`/call` for `/mcp/call`). */
export interface SocketRequest {
    method: string;
    path: string;
    /** the JSON body; `{}` when there was none */
    body: unknown;
    /** aborted when the caller goes away or the run ends */
    signal: AbortSignal;
}

/** What a route answers: sent as JSON with that status. */
export interface SocketReply {
    status: number;
    body: unknown;
}

export type SocketHandler = (req: SocketRequest) => SocketReply | Promise<SocketReply>;

/** A plugin's routes, by prefix: `{ '/mcp': handler }` serves `/mcp` and everything under it. */
export type SocketRoutes = Readonly<Record<string, SocketHandler>>;

/** The host folder of a session's socket: the same for every run of the session. */
export function socketDir(session: { dir: string }): string {
    const id = createHash('sha256').update(resolve(session.dir)).digest('hex').slice(0, 16);
    // Short on purpose: a socket path is limited to about 100 bytes.
    return join(tmpdir(), 'zen-sock', id);
}

/**
 * Creates the folder: the parent private to this process's user, the session's own folder
 * traversable by anyone, so a sandbox user mapped to another id still reaches the socket.
 */
export function prepareSocketDir(dir: string): void {
    const parent = join(dir, '..');
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
    mkdirSync(dir, { recursive: true, mode: 0o711 });
    chmodSync(dir, 0o711);
}

/** The routes of these plugins, by prefix. Throws on a bad prefix or one two plugins claim. */
export function checkRoutes(
    plugins: readonly { name: string; routes?: SocketRoutes }[],
): Map<string, SocketHandler> {
    const routes = new Map<string, SocketHandler>();
    const owner = new Map<string, string>();
    for (const plugin of plugins) {
        for (const [prefix, handler] of Object.entries(plugin.routes ?? {})) {
            if (!PREFIX.test(prefix)) {
                throw new Error(
                    `plugin ${plugin.name}: route ${prefix} must be one path segment, like /mcp`,
                );
            }
            if (typeof handler !== 'function') {
                throw new Error(`plugin ${plugin.name}: route ${prefix} has no handler`);
            }
            const taken = owner.get(prefix);
            if (taken) {
                throw new Error(
                    `plugin ${plugin.name}: route ${prefix} is already served by plugin ${taken}`,
                );
            }
            owner.set(prefix, plugin.name);
            routes.set(prefix, handler);
        }
    }
    return routes;
}

export interface ZenSocket {
    /** the socket on the host */
    path: string;
    /** stops serving, ends calls in flight and removes the socket; never throws */
    close(): Promise<void>;
}

class HttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

/** Serves `routes` on the socket in `dir` (prepared by prepareSocketDir) until closed. */
export async function openZenSocket(
    dir: string,
    routes: ReadonlyMap<string, SocketHandler>,
    logger: Logger,
): Promise<ZenSocket> {
    const path = join(dir, SOCKET_FILE);
    const runs = new AbortController();
    let inFlight = 0;

    const send = (res: ServerResponse, status: number, body: unknown): void => {
        if (res.headersSent || res.destroyed) return;
        const text = JSON.stringify(body ?? null);
        res.writeHead(status, {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(text),
        });
        res.end(text);
    };

    const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const url = new URL(req.url ?? '/', 'http://zen');
        const prefix = [...routes.keys()].find(
            (p) => url.pathname === p || url.pathname.startsWith(`${p}/`),
        );
        const handler = prefix ? routes.get(prefix) : undefined;
        if (!prefix || !handler) {
            throw new HttpError(404, `nothing is served at ${url.pathname}`);
        }
        if (req.method !== 'POST') {
            throw new HttpError(405, 'only POST is served');
        }
        if (inFlight >= MAX_IN_FLIGHT) {
            throw new HttpError(429, `at most ${MAX_IN_FLIGHT} calls at a time`);
        }
        inFlight++;
        const caller = new AbortController();
        res.on('close', () => {
            if (!res.writableFinished) caller.abort(new Error('the caller went away'));
        });
        try {
            const body = await readJson(req);
            const reply = await handler({
                method: req.method,
                path: url.pathname.slice(prefix.length) || '/',
                body,
                signal: AbortSignal.any([caller.signal, runs.signal]),
            });
            send(res, reply.status, reply.body);
        } finally {
            inFlight--;
        }
    };

    const server = createServer((req, res) => {
        handle(req, res).catch((err) => {
            if (err instanceof HttpError) {
                send(res, err.status, { error: err.message });
                return;
            }
            logger.warn(
                `zen socket: ${req.method} ${req.url} failed: ${err instanceof Error ? err.message : String(err)}`,
            );
            send(res, 500, { error: err instanceof Error ? err.message : String(err) });
        });
    });

    // A socket left by a run that crashed would make listen fail with EADDRINUSE.
    rmSync(path, { force: true });
    await new Promise<void>((done, fail) => {
        server.once('error', fail);
        server.listen(path, () => {
            server.off('error', fail);
            done();
        });
    });
    // Connecting needs write permission, and the command may run as another user.
    chmodSync(path, 0o666);

    let closed: Promise<void> | undefined;
    return {
        path,
        close: () =>
            (closed ??= (async () => {
                runs.abort(new Error('the run ended'));
                await new Promise<void>((done) => {
                    server.close(() => done());
                    server.closeAllConnections();
                });
                try {
                    rmSync(path, { force: true });
                } catch (err) {
                    logger.warn(
                        `zen socket: removing ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
                    );
                }
            })()),
    };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
            throw new HttpError(413, `the body is over ${MAX_BODY_BYTES} bytes`);
        }
        chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) return {};
    try {
        return JSON.parse(text) as unknown;
    } catch {
        throw new HttpError(400, 'the body is not JSON');
    }
}
