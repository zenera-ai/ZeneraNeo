// Where a chat's session, run logs and memory live, and the engine opened on one for a turn.
// The chat code (runs.ts, history.ts, trace.ts, memory.ts) is the same for every kind of chat; a
// ChatStore says where a thread's things are and who it belongs to.
//   privateStore - each user's chats, under that user's own folder:
//     <root>/users/<user>/sessions/<thread id>/  - one zen session per chat thread, as `zen run`
//                                                  keeps one: .data/ (state; uploads/, attached
//                                                  files waiting for their message), runs/ (the
//                                                  engine's records), workspace/ (uploads/<batch>/,
//                                                  the files sent), and agui/ (its runs'
//                                                  AG-UI events, runLog.ts — never in the
//                                                  sandbox's view)
//     <root>/users/<user>/memory/                - the user's graph: a copy of the seed, made the
//                                                  first time a run of theirs remembers, shared by
//                                                  all their sessions and nobody else's
//     A thread id is only ever looked up under its caller's own folder, so another user's
//     thread is simply not there.
//   userMemory                  - the user's graph, copied from the seed first if it has to be
//   ChatStore, ChatThread       - the contract (a host may serve other chats with it: the Test tab)
//   usesMemory                  - whether any agent remembers, so the memory explorer has a graph
//   openEngineFor               - the project wired to a session, memory and the user the run acts
//                                 for, its env file applied, with what the caller gave the run
//   runHost                     - what the caller gave a run, from its request: the MCP broker
//                                 token, the browser its commands may use (ZEN_BROWSER_URL)
//   serverSandbox               - the sandbox factory the server's sessions get (bwrap, a host's,
//                                 or none for podman), shared by turns and page calls (appCalls.ts)
//   errorMessage, asHttpError   - what an EngineError says, and means to an HTTP caller
import {
    createSessionAt,
    home,
    EngineError,
    EXIT,
    mcpScriptEnv,
    openEngine,
    sessionPathsAt,
    workspaceMount,
    type Engine,
    type RunIdentity,
    type SandboxSetup,
    type SessionPaths,
    type UploadPlaces,
} from '@zenera/engine';
import {
    copyMemory,
    isMemory,
    LEGACY_GRAPH_FILE,
    memoryDir as projectMemoryDir,
    readProjectConfig,
} from '@zenera/neo';
import type { Request } from 'express';
import { existsSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BwrapSandbox, type SandboxFactory } from '@zenera/sandbox';
import { settings, type ServerSettings } from './config.ts';
import { HttpError } from './http.ts';
import { caller, identify, type Identity } from './identity.ts';
import { applyProjectEnv } from './projectEnv.ts';
import { RUN_LOG_DIR } from './runLog.ts';
import { userStates } from './userState.ts';

export interface ChatThread {
    id: string;
    /** who the thread's runs count against: a user, or the project for shared chats */
    owner: string;
}

export interface ChatStore {
    /** The thread a request names, checked to be the caller's; throws an HttpError otherwise. */
    thread(req: Request): ChatThread;
    existingSession(t: ChatThread): SessionPaths | null;
    /** The session, created on the thread's first turn. */
    sessionFor(t: ChatThread): SessionPaths;
    /** The thread's run logs and run records. */
    runsDir(t: ChatThread): string;
    /** The graph the memory explorer reads; undefined when the project declares none. */
    memoryDir(t: ChatThread): string | undefined;
    /** The graph a run remembers into, ready; undefined lets the engine use the project's. */
    engineMemoryDir(t: ChatThread): Promise<string | undefined>;
    removeThread(t: ChatThread): Promise<void>;
    /**
     * How many runs one owner may have going at once. Memory does not lower it: the graph is a
     * SQLite database that several runs remember into at the same time.
     */
    maxOwnerRuns: number;
    /** Why a run is refused when the owner has that many going. */
    ownerBusy: string;
    /** Before a run takes its slot: throw an HttpError to refuse it (e.g. storage over quota). */
    admit?(t: ChatThread): Promise<void>;
    /** After a run ended or the thread was deleted: the owner's data changed. */
    changed?(t: ChatThread, reason: 'run-end' | 'changed'): void;
    /**
     * Saves the owner's data where it outlives this server, resolving once saved (a run's claim,
     * run.accept.v1); throws when it cannot. Without it, the local disk is all there is.
     */
    persist?(t: ChatThread): Promise<void>;
    /** The lease generation the request was made under (token `gen`); undefined without leases. */
    generation?(req: Request): number | undefined;
    /**
     * Where the thread's attached files wait and land (uploads.ts); creates the session. A store
     * without it takes no files.
     */
    uploads?(t: ChatThread): UploadPlaces;
}

/** Where one user's things are. */
export function userDir(user: string): string {
    return join(settings().root, 'users', user);
}

const sessionDir = (t: ChatThread) => join(userDir(t.owner), 'sessions', t.id);

/** The user's graph, whether or not it has been made yet. */
export function memoryDir(user: string): string {
    return join(userDir(user), 'memory');
}

/** What a user's memory starts as: the server's seed, else the project's own graph. */
export function memorySeed(): string | undefined {
    const s = settings();
    if (s.memorySeed === null) return undefined;
    if (s.memorySeed) return s.memorySeed;
    try {
        const { root, config } = readProjectConfig(s.projectDir);
        return projectMemoryDir(root, config);
    } catch {
        return undefined;
    }
}

const copying = new Map<string, Promise<string>>();

/**
 * The user's graph, made first from the seed when they have none: a consistent copy of it
 * (`copyMemory`, the seed opened read-only) into a directory of its own, renamed into place, so
 * a crash never leaves half a graph and two first runs at once make one. No seed, or one not made
 * yet: the user starts with nothing, and their first run makes their graph.
 */
export function userMemory(user: string): Promise<string> {
    const dir = memoryDir(user);
    const pending = copying.get(dir);
    if (pending) return pending;
    const made = (async () => {
        if (existsSync(dir)) return dir;
        const seed = memorySeed();
        if (seed && !isMemory(seed) && existsSync(join(seed, LEGACY_GRAPH_FILE))) {
            throw new EngineError(
                `the memory seed ${seed} holds a version 1 memory`,
                EXIT.invalid,
                `convert it first: zen memory migrate --dir ${seed}`,
            );
        }
        if (!seed || !isMemory(seed)) return dir;
        const tmp = `${dir}.copy-${process.pid}-${Date.now()}`;
        try {
            await copyMemory(seed, tmp);
            await writeFile(
                join(tmp, SEED_FILE),
                `${JSON.stringify({ seed, copiedAt: new Date().toISOString() }, null, 2)}\n`,
            );
            await rename(tmp, dir);
        } finally {
            await rm(tmp, { recursive: true, force: true });
        }
        return dir;
    })().finally(() => copying.delete(dir));
    copying.set(dir, made);
    return made;
}

/** Beside a user's graph: which seed it was copied from, and when. */
export const SEED_FILE = 'seed.json';

export const privateStore: ChatStore = {
    thread(req) {
        const id: Identity = identify(req);
        return { id: id.threadId, owner: id.userId };
    },
    existingSession(t) {
        const p = sessionPathsAt(sessionDir(t));
        return existsSync(p.meta) ? p : null;
    },
    sessionFor(t) {
        const dir = sessionDir(t);
        return this.existingSession(t) ?? createSessionAt(dir, join(dir, 'workspace'));
    },
    runsDir: (t) => join(sessionDir(t), RUN_LOG_DIR),
    memoryDir: (t) => memoryDir(t.owner),
    engineMemoryDir: (t) => userMemory(t.owner),
    async removeThread(t) {
        await rm(sessionDir(t), { recursive: true, force: true });
    },
    get maxOwnerRuns() {
        return settings().maxUserRuns;
    },
    ownerBusy: 'your other chats are still answering',
    admit: (t) => userStates.admit(t.owner),
    changed: (t, reason) => userStates.changed(t.owner, reason),
    persist: (t) => userStates.persist(t.owner),
    generation: (req) => {
        const gen = caller(req).gen;
        return typeof gen === 'number' && Number.isSafeInteger(gen) ? gen : undefined;
    },
    uploads(t) {
        const session = this.sessionFor(t);
        return {
            staging: join(session.data, 'uploads'),
            dir: join(session.workspace, 'uploads'),
            workspace: session.workspace,
            workdir: workspaceMount(settings().projectDir),
        };
    },
};

export function usesMemory(): boolean {
    try {
        return readProjectConfig(settings().projectDir).config.agents.some((a) =>
            Boolean(a.memory),
        );
    } catch (err) {
        throw new EngineError(err instanceof Error ? err.message : String(err), EXIT.invalid);
    }
}

// A turn must not start a build of its own: the image is built ahead (the editor, `zen image
// build`). Whichever sandbox the run gets, it says how its image is made ready.
export async function imageReady(setup: SandboxSetup): Promise<void> {
    try {
        await setup.sandbox.prepare({ allowBuild: false });
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const notBuilt = /is not built/.test(message);
        throw new EngineError(
            notBuilt
                ? `the sandbox image ${setup.image} is not built`
                : `the sandbox image is not ready: ${message}`,
            EXIT.sandbox,
            notBuilt ? 'rebuild it from the project editor' : (err as { hint?: string }).hint,
        );
    }
}

/** The sandbox the server's sessions get: its factory, or none for podman on this machine. */
export function serverSandbox(): SandboxFactory | undefined {
    const s = settings();
    return s.sandbox === 'podman' ? undefined : sandboxFactory(s);
}

/** The factory a run's engine opens its sandbox with. */
function sandboxFactory(s: ServerSettings): SandboxFactory {
    if (s.sandbox !== 'bwrap') return s.sandbox as SandboxFactory;
    // Every user's chats and graphs, the seed (the server's to read and write, through its
    // tools), the zen home (its keyring) and the project (its .env) are not the command's; its
    // own workspace and home are bound back in. The agent image's /opt/zenera/app stays visible:
    // it is the `zen` commands run (/usr/local/bin/zen), and holds only published packages.
    const seed = memorySeed();
    const hidden = [s.root, ...(seed ? [seed] : []), home(), s.projectDir, ...s.hidden];
    return (opts) => new BwrapSandbox(opts, { hidden, limits: s.commandLimits });
}

/** What the caller gave a run besides its user; each null when it gave none. */
export interface RunAccess {
    /** the MCP broker token for the agent's mcp_* tools (the mcp plugin's) */
    mcpToken?: string | null;
    /** the MCP script token its commands' `zenera.mcp` calls with (ZEN_MCP_SCRIPT_TOKEN) */
    mcpScriptToken?: string | null;
    /** the browser its commands may use (ZEN_BROWSER_URL, `zen page`) */
    browserUrl?: string | null;
    /** the run's label in its commands' proxy URLs (x-zenera-proxy-tag; EngineOptions.proxyUser) */
    proxyTag?: string | null;
}

export async function openEngineFor(
    session: SessionPaths,
    // The user's graph, made only when no plugin keeps their memory instead (ZenPlugin.memory);
    // undefined when no agent remembers.
    memoryDir: (() => Promise<string | undefined>) | undefined,
    // Who the run acts for; null is nobody, and stops the engine reading ZEN_USER_* from this process.
    user: RunIdentity | null,
    // What zenera-app gave the run: its MCP tokens and the browser its commands may use.
    access: RunAccess = {},
): Promise<Engine> {
    const s = settings();
    applyProjectEnv();
    // In `run` mode the run's token is its gateway key (zenera-app's LLM proxy swaps it for the
    // user's own); the route refuses a run without one, and this is the last word on it.
    let gatewayKey: string | undefined;
    if (s.gatewayKey === 'run') {
        if (!access.mcpToken) throw new HttpError(401, RUN_TOKEN_REQUIRED);
        gatewayKey = access.mcpToken;
    }
    const plugins = await s.plugins({ mcpToken: access.mcpToken ?? null });
    const commandEnv = {
        ...(access.browserUrl ? { ZEN_BROWSER_URL: access.browserUrl } : {}),
        ...mcpScriptEnv(access.mcpScriptToken),
    };
    return openEngine({
        project: { dir: s.projectDir, name: s.projectId },
        session,
        ...(memoryDir
            ? {
                  localMemoryDir: memoryDir,
                  // The host's plugin may keep users' memory, so runs on any server share it.
                  memoryPlugins: true,
                  ...(memorySeed() ? { memorySeed: memorySeed() } : {}),
              }
            : {}),
        user,
        ...(Object.keys(commandEnv).length ? { commandEnv } : {}),
        ...(access.proxyTag ? { proxyUser: access.proxyTag } : {}),
        quiet: true,
        yes: true,
        // A report per turn holds the chat's whole history again; the run debug route builds one.
        report: false,
        // Each turn's sandbox goes away; the sandbox HOME is in the session folder and stays.
        disposable: true,
        logger: { warn: (message) => console.warn(`[engine] ${message}`) },
        preflight: s.preflight ?? imageReady,
        // The sandbox is the server's to choose: a plugin in ZEN_PLUGINS does not get to replace it.
        sandboxPlugins: false,
        ...(s.sandbox === 'podman' ? {} : { newSandbox: serverSandbox() }),
        ...(plugins.length ? { plugins } : {}),
        ...(s.modelRetry ? { modelRetry: s.modelRetry } : {}),
        ...(gatewayKey !== undefined ? { gatewayKey } : {}),
    });
}

/** Why a run is refused in `gatewayKey: 'run'` mode when its caller sent no token. */
export const RUN_TOKEN_REQUIRED =
    'this server reaches models with each run’s own key: the run needs x-zenera-mcp-token';

const STATUS: Record<number, number> = {
    [EXIT.usage]: 400,
    [EXIT.invalid]: 422,
    [EXIT.credentials]: 503,
    [EXIT.sandbox]: 503,
};

/** The HTTP status for a zen exit code or EngineError code. */
export function statusFor(code: number): number {
    return STATUS[code] ?? 500;
}

export function errorMessage(err: unknown): string {
    if (err instanceof EngineError) return err.hint ? `${err.message} (${err.hint})` : err.message;
    return err instanceof Error ? err.message : String(err);
}

export function asHttpError(err: unknown): unknown {
    if (!(err instanceof EngineError)) return err;
    return new HttpError(statusFor(err.code), errorMessage(err));
}
