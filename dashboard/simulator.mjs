import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadSpec } from '../packages/gym/dist/spec.js';
import { configuredPage } from '../packages/gym/dist/runtime.js';

const maxBytes = 256 * 1024;
const allowedHeaders = new Set(['accept', 'accept-language', 'x-request-id', 'x-correlation-id']);
const sensitive =
    /authorization|cookie|api[-_]?key|password|secret|access[-_]?token|refresh[-_]?token|private[-_]?key|credential/i;
function check(ok) {
    if (!ok) throw new Error('Invalid simulator request');
}
function integer(v, min, max) {
    check(Number.isInteger(v) && v >= min && v <= max);
    return v;
}

function options(gym, { path, query = '', method, body, headers = {}, stream }) {
    check(gym && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(gym));
    check(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method));
    check(
        typeof path === 'string' &&
            path.length <= 2048 &&
            /^\/(?!\/)/.test(path) &&
            !/[\\#\x00-\x1f]/.test(path),
    );
    check(typeof query === 'string' && query.length <= 2048);
    const url = new URL(path, gym);
    check(url.origin === new URL(gym).origin && !url.username && !url.password);
    for (const [k, v] of new URLSearchParams(query)) url.searchParams.append(k, v);
    for (const key of url.searchParams.keys()) check(!sensitive.test(key));
    check(typeof body === 'string' && body.length <= 32768);
    if (body && method !== 'GET') JSON.parse(body);
    check(typeof stream === 'string' && /^[\w-]{1,64}$/.test(stream));
    check(
        headers &&
            typeof headers === 'object' &&
            !Array.isArray(headers) &&
            Object.keys(headers).length <= 4,
    );
    const safeHeaders = { 'Content-Type': 'application/json', 'X-Gym-Stream': stream };
    for (const [key, value] of Object.entries(headers)) {
        check(
            allowedHeaders.has(key.toLowerCase()) &&
                typeof value === 'string' &&
                /^[\x20-\x7e]{1,256}$/.test(value),
        );
        safeHeaders[key.toLowerCase()] = value;
    }
    return {
        url,
        init: {
            method,
            headers: safeHeaders,
            body: method !== 'GET' && body ? body : undefined,
            redirect: 'manual',
        },
    };
}

async function receive(response, redact) {
    const chunks = [];
    let bytes = 0;
    if (response.body)
        for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            check(bytes <= maxBytes);
            chunks.push(chunk);
        }
    const text = Buffer.concat(chunks).toString();
    let output;
    try {
        const data = JSON.parse(text, (key, value) =>
            sensitive.test(key) || /^token$/i.test(key)
                ? '[redacted]'
                : typeof value === 'string'
                  ? redact(value)
                  : value,
        );
        output = JSON.stringify(data);
    } catch {
        output = redact(text);
    }
    const headers = {};
    for (const name of ['content-type', 'x-gym-cache', 'retry-after'])
        if (response.headers.has(name))
            headers[name] = redact(response.headers.get(name)).slice(0, 256);
    return { status: response.status, output, headers, bytes };
}

function offlinePage({ items, size, pages, token }) {
    check(Array.isArray(items) && items.length > 0);
    integer(size, 1, 50);
    integer(pages, 1, 10000);
    check(!token || typeof token === 'string');
    check(Buffer.byteLength(JSON.stringify(items)) * size <= maxBytes);
    return () => {
        const output = JSON.stringify(configuredPage(items, { size, pages, token }, pages));
        return {
            status: 200,
            output,
            bytes: Buffer.byteLength(output),
            headers: { 'content-type': 'application/json' },
        };
    };
}

export function createSimulator({ gym, begin, finish, redact, root }) {
    const pending = new Map();
    let catalog;
    async function route(path, data) {
        if (path === '/sim/catalog') {
            // A fixed local OpenAPI file keeps file paths and remote references out of browser input.
            catalog ??= loadSpec(resolve(root, 'packages/gym/test/specs/paged.yaml')).then(
                (operations) =>
                    operations.map((op) => ({
                        method: op.method,
                        path: op.path,
                        id: op.operationId,
                        query: op.params.filter((p) => p.in === 'query').map((p) => p.name),
                    })),
            );
            return { operations: await catalog };
        }
        if (path === '/sim/cancel') {
            const job = pending.get(data.id);
            check(job && !job.controller.signal.aborted);
            job.row.stopRequested = true;
            job.controller.abort();
            return { id: job.row.id };
        }
        check(path === '/simulate' || path === '/sim/benchmark');
        const { id = randomUUID(), count = 1, concurrency = 1, delay = 0, failEvery = 0 } = data;
        check(
            typeof id === 'string' &&
                /^[a-f0-9-]{36}$/i.test(id) &&
                pending.size < 2 &&
                !pending.has(id),
        );
        integer(count, 1, 50);
        integer(concurrency, 1, Math.min(count, 4));
        integer(delay, 0, 2000);
        integer(failEvery, 0, count);
        const local = path === '/sim/benchmark';
        check(local || count === 1 || data.method === 'GET');
        const config = local ? null : options(gym, data);
        const page = local ? offlinePage(data) : null;
        const row = begin(
            (local ? 'Cursor benchmark' : data.method + ' / Gym') + ' × ' + count,
            'api',
        );
        const controller = new AbortController();
        pending.set(id, { controller, row });
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
        const results = [];
        let sample,
            index = 0;
        async function worker() {
            while (index < count && !signal.aborted) {
                const n = ++index;
                const start = performance.now();
                try {
                    if (delay || local) await sleep(delay, undefined, { signal });
                    const injected = Boolean(failEvery && n % failEvery === 0);
                    const response = injected
                        ? { status: 503, output: 'Injected failure', headers: {}, bytes: 0 }
                        : local
                          ? page()
                          : await receive(
                                await fetch(config.url, { ...config.init, signal }),
                                redact,
                            );
                    if (n === 1) sample = response;
                    results.push({
                        n,
                        status: response.status,
                        bytes: response.bytes,
                        ms: Math.round(performance.now() - start),
                        injected,
                    });
                } catch {
                    results.push({
                        n,
                        status: null,
                        bytes: 0,
                        ms: Math.round(performance.now() - start),
                        injected: false,
                    });
                }
            }
        }
        try {
            await Promise.all(Array.from({ length: concurrency }, worker));
        } finally {
            pending.delete(id);
        }
        results.sort((a, b) => a.n - b.n);
        const passed = results.filter((r) => r.status >= 200 && r.status < 300).length;
        const durations = results.map((r) => r.ms).sort((a, b) => a - b);
        const summary = {
            count,
            completed: results.length,
            passed,
            failed: results.length - passed,
            concurrency,
            delay,
            failEvery,
            bytes: results.reduce((n, r) => n + r.bytes, 0),
            p95ms: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
            cancelled: controller.signal.aborted,
            timedOut: signal.aborted && !controller.signal.aborted,
        };
        const error = summary.cancelled
            ? 'Cancelled'
            : summary.timedOut
              ? 'Time limit reached'
              : !sample
                ? 'Gym unavailable or response exceeded 256 KiB'
                : undefined;
        if (summary.cancelled) row.status = 'stopped';
        finish(row, passed === count && !error, JSON.stringify({ summary, results }));
        return { id: row.id, ...sample, ms: row.ms, summary, results, problem: error };
    }
    return {
        route,
        close() {
            for (const job of pending.values()) {
                job.row.stopRequested = true;
                job.controller.abort();
            }
        },
    };
}
