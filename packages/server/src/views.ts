// Html pages in a chat, with the files they load, served by zen server (@zenera/server) in
// `insecure` mode: `zen server start --insecure` and its /chat page.
//
// An agent's page (a dashboard, a report) loads other files by relative path, e.g.
// `<script src="data.js">` or `fetch('../data/prices.json')`. The browser cannot attach a login
// to those requests, so the page is opened at a URL with a token in its path:
//   /api/sessions/t1/files?path=/workspace/charts/dash.html  -> 303 (files.ts)
//   /v/<token>/workspace/charts/dash.html                    -> the page
//   /v/<token>/workspace/data/prices.json                    -> what it fetches
// The token (@zenera/engine viewTokens.ts) names the user (their folder, and id, email, name,
// role and time zone, which a page's calls act as) and the thread, and lasts an hour; it
// reaches what the chat's own file links reach and nothing more. Files go out in `view` mode:
// inline, sandboxed, readable by the page (engine viewCsp).
// A path that names no file but a function of an `*.api.py` beside it is a call:
//   POST /v/<token>/workspace/pages/todo/api/items/add_item  -> add_item() of api/items.api.py,
// run in the thread's sandbox (appCalls.ts). An `*.api.py` itself is never sent through /v/.
// In `jwt` mode there is no /v/ here: the host (ZeneraLite's zenera-app) serves it, checks the
// user, and asks for each path, file or call, with any method at
// /api/sessions/:tid/view/<path>, its own JWT the caller (sessionView).
// A shared app: the host lets others open an owner's page, on the owner's chat and data, each
// acting as themselves. It asks at /api/sessions/:tid/view-as/<path> with `sub` the owner
// (whose folder, lease and thread) and `uid` (with email, name...) the visitor (sessionViewAs):
// a call's ZEN_USER_* are the visitor's, ZEN_USER_APP_OWNER the owner's id, and visitors' calls
// count apart from the owner's (the token's `calls` at once, DEFAULT_SHARED_APP_CALLS unless).
// On both routes the host may send a script token for the call's MCP tools
// (x-zenera-mcp-script-token, @zenera/engine mcpScript.ts): the call's command gets it as
// ZEN_MCP_SCRIPT_TOKEN. Read only past the JWT check, so only the host gives one.
// A new route rather than a new claim on the old one: a server from before it answers 404,
// never the visitor's call as the owner.
//
// Main functions:
//   viewUrl     - the /v/<token>/... URL of a page in a thread (used by files.ts)
//   viewsRouter - any method on /v/:token/*path: files on GET|HEAD, calls on any (mounted by
//                 server.ts before the JWT check)
//   sessionView - any method on /api/sessions/:tid/view/*path for a host, as the token's caller
//                 (mounted by server.ts after the JWT check, before the JSON body parser)
//   sessionViewAs - the same on /api/sessions/:tid/view-as/*path, for a shared app's visitor
import {
    DEFAULT_SHARED_APP_CALLS,
    MCP_SCRIPT_TOKEN_HEADER,
    mintViewToken,
    serveViewPath,
    type AppCallContext,
    verifyViewToken,
    viewKey,
    type FileTrees,
    type RunIdentity,
} from '@zenera/engine';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { join } from 'node:path';
import { appCalls } from './appCalls.ts';
import { settings } from './config.ts';
import { projectTrees } from './files.ts';
import { HttpError } from './http.ts';
import { caller, identify, identityOf, runUser } from './identity.ts';
import type { ChatStore, ChatThread } from './store.ts';
import { userStates } from './userState.ts';

/** Beside users/ in the server's root, which no sandbox sees. */
const KEY_FILE = 'view.key';

let cached: { file: string; key: Buffer } | undefined;

function key(): Buffer {
    const file = join(settings().root, KEY_FILE);
    if (cached?.file !== file) cached = { file, key: viewKey(file) };
    return cached.key;
}

/**
 * `/v/<token>/<agent path>`, each segment encoded, for a resolved agent path (`/workspace/x`).
 * The token carries who opened it (`user`: id, email, name, role, time zone), so the page's calls
 * act for them as the chat's turns do. Not the picture: an avatar URL can be over 1 KB, and the
 * token must stay under 2 KB (viewTokens.ts MAX_TOKEN).
 */
export function viewUrl(t: ChatThread, agentPath: string, user?: RunIdentity | null): string {
    const who: Record<string, string> = {};
    if (user) {
        who.uid = user.id;
        if (user.email) who.email = user.email;
        if (user.name) who.name = user.name;
        if (user.role) who.role = user.role;
        if (user.timeZone) who.zoneinfo = user.timeZone;
    }
    const token = mintViewToken(key(), { sub: t.owner, tid: t.id, ...who });
    return `/v/${token}${agentPath.split('/').map(encodeURIComponent).join('/')}`;
}

/** A path of a thread's page, a file or a call, served for `user`. */
async function serveThreadPath(
    req: Request,
    res: Response,
    store: ChatStore,
    trees: (workspace: string) => FileTrees,
    t: ChatThread,
    user: RunIdentity,
    path: string,
    context?: AppCallContext,
): Promise<void> {
    const session = store.existingSession(t);
    if (!session) throw new HttpError(404, `no such file: ${path.slice(0, 200)}`);
    await serveViewPath(req, res, {
        path,
        trees: trees(session.workspace),
        calls: {
            calls: appCalls(),
            thread: { owner: t.owner, id: t.id, session },
            user,
            ...(context ? { context } : {}),
        },
        frameAncestors: ["'self'"],
    });
}

const pathOf = (req: Request) => `/${(req.params.path as unknown as string[]).join('/')}`;

export function viewsRouter(
    store: ChatStore,
    trees: (workspace: string) => FileTrees = projectTrees,
): Router {
    const router = Router();
    router.all('/v/:token/*path', async (req, res) => {
        const claims = verifyViewToken(key(), req.params.token);
        if (!claims) {
            throw new HttpError(
                403,
                'this link is not valid or has expired: open it from the chat',
            );
        }
        const t: ChatThread = { id: claims.tid, owner: claims.sub };
        // Checked as a turn's caller is; a token from before uid was kept acts for its folder.
        const user = identityOf({
            ...claims,
            sub: typeof claims.uid === 'string' && claims.uid ? claims.uid : claims.sub,
        });
        await userStates.acquire(t.owner);
        await userStates.session(t.owner, t.id);
        await serveThreadPath(req, res, store, trees, t, user, pathOf(req));
    });
    return router;
}

/**
 * For a host (jwt mode): any method on /api/sessions/:tid/view/*path, a path of the caller's
 * thread, file or call, as its page asked for it. The caller's data is loaded first
 * (userState.ts loadCaller and loadThread, mounted in front of it).
 */
export function sessionView(
    store: ChatStore,
    trees: (workspace: string) => FileTrees = projectTrees,
): RequestHandler {
    return async (req, res) => {
        const id = identify(req);
        const t: ChatThread = { id: id.threadId, owner: id.userId };
        const user = runUser(req);
        if (!user) throw new HttpError(401, 'no verified caller');
        const mcpToken = req.get(MCP_SCRIPT_TOKEN_HEADER);
        await serveThreadPath(
            req,
            res,
            store,
            trees,
            t,
            user,
            pathOf(req),
            mcpToken ? { mcpToken } : undefined,
        );
    };
}

/** The most visitors' calls at once a host may ask for one app. */
const MAX_SHARED_APP_CALLS = 100;

/**
 * For a host (jwt mode): any method on /api/sessions/:tid/view-as/*path, a path of the owner's
 * (`sub`) thread, file or call, acting for the visitor (`uid`). The owner's data is loaded first,
 * as for sessionView; only this route takes a token whose `uid` is not its `sub` (auth.ts).
 */
export function sessionViewAs(
    store: ChatStore,
    trees: (workspace: string) => FileTrees = projectTrees,
): RequestHandler {
    return async (req, res) => {
        const id = identify(req);
        const t: ChatThread = { id: id.threadId, owner: id.userId };
        const claims = caller(req);
        if (typeof claims.uid !== 'string' || !claims.uid.trim()) {
            throw new HttpError(403, 'a shared app is opened by someone: the token names no uid');
        }
        const user = identityOf({ ...claims, sub: claims.uid });
        const owner = identityOf({ sub: claims.sub }).id;
        const asked = Number(claims.calls);
        const max =
            Number.isInteger(asked) && asked > 0
                ? Math.min(asked, MAX_SHARED_APP_CALLS)
                : DEFAULT_SHARED_APP_CALLS;
        const mcpToken = req.get(MCP_SCRIPT_TOKEN_HEADER);
        // The owner opening their own shared app is just the owner.
        const context: AppCallContext = {
            ...(user.id === owner
                ? {}
                : { appOwner: owner, pool: { key: `${t.owner}/${t.id}`, max } }),
            ...(mcpToken ? { mcpToken } : {}),
        };
        await serveThreadPath(req, res, store, trees, t, user, pathOf(req), context);
    };
}
