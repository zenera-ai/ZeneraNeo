/*
 * Calls the functions of the page's *.api.py files.
 *
 *   interface ItemsApi {
 *       list_items(args?: { show?: string }): Promise<Item[]>;
 *       add_item(args: { title: string }): Promise<Item>;
 *   }
 *   const items = api<ItemsApi>('api/items');      // api/items.api.py, relative to the page
 *   const list = await items.list_items();          // list_items()
 *   await items.add_item({ title: 'Milk' });        // add_item(title="Milk")
 *
 * Each call is a POST of the arguments as JSON to `<file>/<function>`. It resolves with what the
 * function returned, or rejects with an ApiError: `.status` (0 when the server could not be
 * reached) and `.message` (the function's HttpError message, or what went wrong).
 * A server still starting (503) or busy (429) is waited for and asked again, up to 3 times.
 *
 * A function that calls an MCP tool (`zenera.mcp`) of a service the user has not connected
 * answers 428: the page asks the app around it to show a Connect button (a `zenera:mcp-connect`
 * message to the parent frame), waits for the user to connect (`zenera:mcp-connected`) and calls
 * again, once. Without such an app around it, or if the user does not connect, the call rejects
 * with status 428 and `.connectUrl`. Where MCP is unavailable (503 `mcp_unavailable`) it
 * rejects at once with that message.
 */

export class ApiError extends Error {
    readonly status: number;
    readonly body: unknown;
    /** for a 428: the service to connect and where the user connects it */
    readonly server?: string;
    readonly connectUrl?: string;

    constructor(message: string, status: number, body?: unknown) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.body = body;
        const b = body as { auth_required?: unknown; server?: unknown; connect_url?: unknown };
        if (status === 428 && b && b.auth_required) {
            if (typeof b.server === 'string') this.server = b.server;
            if (typeof b.connect_url === 'string') this.connectUrl = b.connect_url;
        }
    }
}

/** What `api()` gives without an interface: any function name, any result. */
export type AnyApi = Record<string, (args?: Record<string, unknown>) => Promise<any>>;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** How long the user has to connect a service before the call gives up. */
const CONNECT_WAIT_MS = 10 * 60_000;

/**
 * Asks the app around the page to let the user connect `server`; true once they did. False when
 * no app answers (the page opened on its own), or the user closed it or took too long.
 */
function connect(server: string, connectUrl: string): Promise<boolean> {
    const host = window.parent;
    if (!host || host === window) return Promise.resolve(false);
    return new Promise((done) => {
        let shown = false;
        const finish = (ok: boolean) => {
            window.removeEventListener('message', heard);
            clearTimeout(unanswered);
            clearTimeout(gaveUp);
            done(ok);
        };
        const heard = (event: MessageEvent) => {
            const d = event.data as { type?: unknown; server?: unknown } | null;
            if (event.source !== host || !d || d.server !== server) return;
            if (d.type === 'zenera:mcp-connect-shown') shown = true;
            else if (d.type === 'zenera:mcp-connected') finish(true);
            else if (d.type === 'zenera:mcp-connect-closed') finish(false);
        };
        window.addEventListener('message', heard);
        const unanswered = setTimeout(() => !shown && finish(false), 3000);
        const gaveUp = setTimeout(() => finish(false), CONNECT_WAIT_MS);
        host.postMessage({ type: 'zenera:mcp-connect', server, connectUrl }, '*');
    });
}

/** One call of `name` in `file` (relative to the page, without `.api.py`). */
export async function call<T = unknown>(file: string, name: string, args?: object): Promise<T> {
    const url = `${String(file).replace(/\/+$/, '')}/${encodeURIComponent(name)}`;
    let connected = false;
    for (let attempt = 0; ; attempt++) {
        let res: Response;
        try {
            // text/plain keeps this a "simple" request: the sandboxed page has no origin, and a
            // JSON content type would need a CORS preflight the app's host does not answer.
            res = await fetch(url, {
                method: 'POST',
                headers: { 'content-type': 'text/plain;charset=UTF-8', accept: 'application/json' },
                body: JSON.stringify(args ?? {}),
            });
        } catch (err) {
            throw new ApiError(`${name}: the app's server could not be reached`, 0, err);
        }
        const text = await res.text();
        let body: unknown = null;
        if (text) {
            try {
                body = JSON.parse(text);
            } catch {
                body = text;
            }
        }
        const mcpUnavailable =
            !!body &&
            typeof body === 'object' &&
            'mcp_unavailable' in body &&
            !!body.mcp_unavailable;
        if ((res.status === 503 || res.status === 429) && attempt < 3 && !mcpUnavailable) {
            const seconds = Number(res.headers.get('retry-after')) || 2 * (attempt + 1);
            await sleep(Math.min(seconds, 10) * 1000);
            continue;
        }
        if (res.status === 428 && !connected) {
            const asked = new ApiError('', 428, body);
            if (
                asked.server &&
                asked.connectUrl &&
                (await connect(asked.server, asked.connectUrl))
            ) {
                connected = true;
                continue;
            }
        }
        if (!res.ok) {
            const error =
                body && typeof body === 'object' && 'error' in body ? String(body.error) : '';
            const message =
                error ||
                (typeof body === 'string' && body ? body.slice(0, 300) : '') ||
                `${name} failed (${res.status})`;
            throw new ApiError(message, res.status, body);
        }
        return body as T;
    }
}

/**
 * The functions of one .api.py file, by its path relative to the page without `.api.py`.
 * Give it an interface of the functions to have their arguments and results checked.
 */
export function api<T extends object = AnyApi>(file: string): T {
    return new Proxy(
        {},
        {
            get(_, name) {
                // `then` too: an object returned from an async function must not look like a promise.
                if (typeof name !== 'string' || name === 'then') return undefined;
                return (args?: object) => call(file, name, args);
            },
        },
    ) as T;
}
