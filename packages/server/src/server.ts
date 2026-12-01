// HTTP runtime assembled for `zen server start`, directly or inside the agent image.
// createServer configures Express and its routes, returning listen/stop lifecycle methods;
// insecureHere permits the CLI's loopback-published local test container.
// Every API request carries a JWT whose `sub` selects the user's private store (store.ts).
// Secure mode verifies a host signature bound to that request; insecure mode only decodes it.
// A sandboxed command can reach the port but cannot mint a valid JWT in secure mode.
//   GET  /healthz                         - for probes
//   GET  /chat                            - bundled test page, insecure mode only
//   GET  /api/status                      - versions, auth, sandbox, image identity, root, seed
//   GET  /api/activity                    - whether a run is going (idle stop asks this)
//   GET  /api/sessions                    - the caller's sessions, newest activity first
//   /api/sessions/:tid...                 - history, runs (start, follow, replay, cancel), delete
//   GET  /api/sessions/:tid/files?path=   - a file the chat names, from its workspace or /assets
//   ANY  /v/<token>/<path>                - insecure mode only: a page the chat names, the
//                                           files it loads and the functions it calls
//                                           (*.api.py, appCalls.ts); the token its credential
//   ANY  /api/sessions/:tid/view/<path>   - the same for a host that serves /v/ itself (jwt)
//   ANY  /api/sessions/:tid/view-as/<path> - the same for a shared app's visitor: the owner's
//                                           chat and data (`sub`), acting as the visitor (`uid`)
//   /api/sessions/:tid/{runs,trace,memory}... with `debug` - the Test tab's views of a chat
//   /api/admin/{users,users/:sub/release,drain,undrain} - the host's view of this server's users
// Every /api/sessions request first has the caller's data loaded (userState.ts): a store plugin
// may keep users elsewhere and move them between servers; the token's `gen` is their lease.
//   createServer  - the app, configured; `listen` recovers users and starts it, `stop` lets runs
//                   finish (stopGraceSeconds, taking no new ones), ends the rest, saves every
//                   user and closes it
import express, { type Express } from 'express';
import type { Server } from 'node:http';
import { configure, DEFAULTS, type ServerSettings } from './config.ts';
import { historyRouter } from './history.ts';
import { filesRouter } from './files.ts';
import { errorHandler, notFound } from './http.ts';
import { closeAppSandboxes } from './appCalls.ts';
import { requireCaller } from './auth.ts';
import { inAgentImage } from './config.ts';
import { openLayout } from './layout.ts';
import { localFileCors } from './localFileCors.ts';
import { memoryRouter } from './memory.ts';
import {
    acceptRuns,
    activeRuns,
    runDebugRouter,
    runsRouter,
    runsEnded,
    stopAllRuns,
} from './runs.ts';
import { serverStatus, setListening } from './status.ts';
import { privateStore } from './store.ts';
import { sessionsRouter } from './sessions.ts';
import { traceRouter } from './trace.ts';
import { loadCaller, loadThread, userStateRouter, userStates } from './userState.ts';
import { sessionView, sessionViewAs, viewsRouter } from './views.ts';

export type ServerOptions = Partial<ServerSettings> &
    Pick<ServerSettings, 'projectId' | 'auth' | 'root'> & {
        /** Absolute path to the CLI's compiled page; served publicly only in insecure mode. */
        chatPage?: string;
    };

/** TCP; loopback unless a host is named. */
export interface ListenOn {
    port: number;
    host?: string;
}

export interface AgentServer {
    app: Express;
    settings: ServerSettings;
    listen(on: ListenOn): Promise<Server>;
    /**
     * Stops taking users and runs, lets the running ones finish for `stopGraceSeconds`, ends the
     * rest as interrupted (they save, within `graceMs`), saves every user (within `saveMs`),
     * closes the listener.
     */
    stop(graceMs?: number, saveMs?: number): Promise<void>;
}

export function createServer(opts: ServerOptions): AgentServer {
    const { chatPage, ...runtime } = opts;
    const settings: ServerSettings = { ...DEFAULTS, ...runtime, hidden: [...(opts.hidden ?? [])] };
    if (settings.auth.mode === 'jwt' && !settings.auth.publicKey.trim()) {
        throw new Error('a jwt server needs the public key its tokens are signed for');
    }
    configure(settings);
    openLayout(settings.root, settings.projectId);
    acceptRuns();

    const app = express();
    app.disable('x-powered-by');
    app.use(localFileCors);
    if (settings.auth.mode === 'insecure' && chatPage) {
        app.get('/chat', (_req, res, next) => {
            res.set('Cache-Control', 'no-store');
            res.sendFile(chatPage, (err) => {
                if (err) next(err);
            });
        });
    }
    if (settings.auth.mode === 'insecure') {
        // The token in the path is the caller (views.ts); in jwt mode the host serves /v/.
        app.use(viewsRouter(privateStore));
    }
    app.use(requireCaller());
    // Before the JSON parser: a page's call is passed its body as the page sent it.
    app.all('/api/sessions/:tid/view/*path', loadCaller, loadThread, sessionView(privateStore));
    app.all(
        '/api/sessions/:tid/view-as/*path',
        loadCaller,
        loadThread,
        sessionViewAs(privateStore),
    );
    app.use(express.json({ limit: '1mb' }));
    app.get('/healthz', (_req, res) => {
        res.type('text/plain').send('ok');
    });
    app.get('/api/status', async (_req, res) => {
        res.json(await serverStatus());
    });
    app.get('/api/activity', (_req, res) => {
        res.json({ busy: activeRuns() > 0, runs: activeRuns() });
    });
    app.use('/api/admin', userStateRouter());
    app.use('/api/sessions', loadCaller);
    app.use('/api/sessions/:tid', loadThread);
    app.use('/api/sessions', sessionsRouter());
    app.use('/api/sessions', runsRouter(privateStore));
    app.use('/api/sessions', historyRouter(privateStore));
    app.use('/api/sessions', filesRouter(privateStore));
    if (settings.debug) {
        app.use('/api/sessions', runDebugRouter(privateStore));
        app.use('/api/sessions', traceRouter(privateStore));
        app.use('/api/sessions', memoryRouter(privateStore));
    }
    app.use(notFound);
    app.use(errorHandler);

    let server: Server | undefined;
    return {
        app,
        settings,
        listen: async ({ port, host = '127.0.0.1' }) => {
            if (settings.auth.mode === 'insecure' && !LOOPBACK.has(host) && !insecureHere()) {
                throw new Error(`an insecure server listens on loopback only, not ${host}`);
            }
            // Users whose folders survived a restart are known (and saved) before anyone calls.
            await userStates.start();
            return new Promise((resolve, reject) => {
                setListening(`${host}:${port}`);
                // Express 5 hands a listen error (EADDRINUSE) to this callback instead of throwing it.
                server = app.listen(port, host, (err?: Error) =>
                    err ? reject(err) : resolve(server!),
                );
                // A file upload (up to 100 MB) arrives at its sender's pace: Node's 5 minutes to
                // receive a whole request would cut it off on a slow link.
                server.requestTimeout = 30 * 60_000;
            });
        },
        stop: async (graceMs = 20_000, saveMs = 60_000) => {
            // A drain first: runs going finish while followers stay connected; new ones get 503.
            if (settings.stopGraceSeconds > 0 && activeRuns() > 0) {
                userStates.stopTaking();
                await runsEnded(settings.stopGraceSeconds * 1000);
            }
            // No new connections, and no new runs on the ones still open, before the drain.
            const closed = new Promise<void>((resolve) =>
                server ? server.close(() => resolve()) : resolve(),
            );
            await stopAllRuns(graceMs);
            await closeAppSandboxes();
            await userStates.shutdown(saveMs);
            // Followers of runs that have ended, idle keep-alives: nothing left to answer.
            server?.closeAllConnections();
            await closed;
            setListening(undefined);
        },
    };
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** The env `zen server start --container` sets on the container it runs, port on loopback. */
export const INSECURE_LOCAL_ENV = 'ZEN_SERVER_INSECURE_LOCAL';

/**
 * Inside the agent image an insecure server listens on 0.0.0.0 for the port to be published; only
 * the host that runs it on this machine, its port on loopback, says that is all right.
 */
export function insecureHere(env: NodeJS.ProcessEnv = process.env): boolean {
    return inAgentImage() && env[INSECURE_LOCAL_ENV] === '1';
}
