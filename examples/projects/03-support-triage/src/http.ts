// ---------------------------------------------------------------------------
// One HTTP client for every mock API call
//
// - Only base URLs on the allowlist are callable; a path is built from
//   encoded segments, so a tool argument cannot turn into another host or a
//   `..` walk.
// - Every call has a timeout.
// - Only reads are retried, a bounded number of times. A write that times
//   out is NOT retried here: it may have succeeded, and the caller has to
//   reconcile with the service before deciding anything (see executor.ts).
// - Every exchange is reported to `onExchange`, with bodies passed through
//   `redact` first, for the audit trail.
// ---------------------------------------------------------------------------

export type ErrorKind =
    | 'timeout' // no answer in time: for a write, the outcome is unknown
    | 'unavailable' // connection refused, 5xx, 501 (no handler)
    | 'not_found'
    | 'client' // other 4xx
    | 'malformed' // 2xx whose body is not what the contract says
    | 'forbidden'; // refused locally: not on the allowlist

export class ApiError extends Error {
    readonly kind: ErrorKind;
    readonly status?: number;
    readonly operation: string;

    constructor(kind: ErrorKind, operation: string, message: string, status?: number) {
        super(`${operation}: ${message}`);
        this.name = 'ApiError';
        this.kind = kind;
        this.operation = operation;
        this.status = status;
    }

    /** True when a write may or may not have taken effect. */
    get ambiguous(): boolean {
        return (
            this.kind === 'timeout' || (this.kind === 'unavailable' && this.status === undefined)
        );
    }
}

export interface Exchange {
    operation: string;
    method: string;
    url: string;
    status?: number;
    ms: number;
    request?: unknown;
    response?: unknown;
    error?: string;
    attempt: number;
}

export interface ClientOptions {
    baseUrl: string;
    /** every base URL this process may call; the client refuses any other */
    allowedBaseUrls: readonly string[];
    timeoutMs?: number;
    /** extra attempts for reads; writes never retry */
    readRetries?: number;
    retryDelayMs?: number;
    onExchange?: (e: Exchange) => void;
    fetchImpl?: typeof fetch;
}

const SAFE_SEGMENT = /^[A-Za-z0-9@._~+-]{1,256}$/;

/** `/a/{x}/b` with `x` encoded and checked: no slashes, no dot-segments, bounded length. */
export function path(template: string, params: Record<string, string>): string {
    return template.replace(/\{(\w+)\}/g, (_, name: string) => {
        const value = params[name];
        if (value === undefined || !SAFE_SEGMENT.test(value) || value === '.' || value === '..') {
            throw new ApiError('forbidden', 'path', `refused path parameter ${name}`);
        }
        return encodeURIComponent(value);
    });
}

export function normalizeBase(url: string): string {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new ApiError('forbidden', 'config', `unsupported protocol ${u.protocol}`);
    }
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

export class JsonClient {
    readonly #base: string;
    readonly #timeout: number;
    readonly #retries: number;
    readonly #delay: number;
    readonly #onExchange?: (e: Exchange) => void;
    readonly #fetch: typeof fetch;

    constructor(opts: ClientOptions) {
        const base = normalizeBase(opts.baseUrl);
        const allowed = opts.allowedBaseUrls.map(normalizeBase);
        if (!allowed.includes(base)) {
            throw new ApiError('forbidden', 'config', `base URL ${base} is not on the allowlist`);
        }
        this.#base = base;
        this.#timeout = opts.timeoutMs ?? 15_000;
        this.#retries = Math.max(0, Math.min(opts.readRetries ?? 2, 5));
        this.#delay = opts.retryDelayMs ?? 250;
        this.#onExchange = opts.onExchange;
        this.#fetch = opts.fetchImpl ?? fetch;
    }

    get base(): string {
        return this.#base;
    }

    async get<T>(
        operation: string,
        pathname: string,
        query: Record<string, string | undefined> = {},
    ) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(query)) {
            if (v !== undefined) {
                qs.set(k, v);
            }
        }
        const suffix = qs.size > 0 ? `?${qs}` : '';
        return this.#send<T>(operation, 'GET', pathname + suffix, undefined, true);
    }

    /** A read expressed as POST (free/busy): safe to retry. */
    async query<T>(operation: string, pathname: string, body: unknown) {
        return this.#send<T>(operation, 'POST', pathname, body, true);
    }

    /** A write: never retried. */
    async write<T>(operation: string, pathname: string, body: unknown) {
        return this.#send<T>(operation, 'POST', pathname, body, false);
    }

    async #send<T>(
        operation: string,
        method: string,
        pathname: string,
        body: unknown,
        idempotent: boolean,
    ): Promise<T> {
        if (
            !pathname.startsWith('/') ||
            pathname.includes('//') ||
            /(^|\/)\.\.?(\/|$|\?)/.test(pathname)
        ) {
            throw new ApiError('forbidden', operation, 'refused path');
        }
        const url = this.#base + pathname;
        const attempts = idempotent ? this.#retries + 1 : 1;
        for (let attempt = 1; ; attempt++) {
            const outcome = await this.#once(operation, method, url, body, attempt);
            if (outcome.ok) {
                return outcome.value as T;
            }
            // Only a read, and only a transient failure, is worth asking again.
            const transient =
                outcome.error.kind === 'timeout' ||
                (outcome.error.kind === 'unavailable' && outcome.error.status !== 501);
            if (!idempotent || !transient || attempt >= attempts) {
                throw outcome.error;
            }
            await new Promise((r) => setTimeout(r, this.#delay * 2 ** (attempt - 1)));
        }
    }

    async #once(
        operation: string,
        method: string,
        url: string,
        body: unknown,
        attempt: number,
    ): Promise<{ ok: true; value: unknown } | { ok: false; error: ApiError }> {
        const started = Date.now();
        let res: Response;
        let text: string;
        try {
            res = await this.#fetch(url, {
                method,
                headers: {
                    accept: 'application/json',
                    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(this.#timeout),
            });
            text = await res.text();
        } catch (err) {
            const timeout =
                err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
            const error = new ApiError(
                timeout ? 'timeout' : 'unavailable',
                operation,
                timeout ? `no answer within ${this.#timeout} ms` : 'service unreachable',
            );
            this.#onExchange?.({
                operation,
                method,
                url,
                ms: Date.now() - started,
                request: body,
                error: error.message,
                attempt,
            });
            return { ok: false, error };
        }
        let json: unknown;
        try {
            json = text ? JSON.parse(text) : undefined;
        } catch {
            json = undefined;
        }
        this.#onExchange?.({
            operation,
            method,
            url,
            status: res.status,
            ms: Date.now() - started,
            request: body,
            response: json ?? text.slice(0, 500),
            attempt,
        });
        if (res.ok) {
            return json === undefined
                ? {
                      ok: false,
                      error: new ApiError(
                          'malformed',
                          operation,
                          'response is not JSON',
                          res.status,
                      ),
                  }
                : { ok: true, value: json };
        }
        const kind: ErrorKind =
            res.status === 404 ? 'not_found' : res.status >= 500 ? 'unavailable' : 'client';
        return {
            ok: false,
            error: new ApiError(kind, operation, `HTTP ${res.status}`, res.status),
        };
    }
}
