import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createSimulator } from './simulator.mjs';

async function setup(t, handler) {
    let gym;
    if (handler) {
        const server = createServer(handler);
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        t.after(() => server.close());
        gym = 'http://127.0.0.1:' + server.address().port;
    }
    const rows = [];
    const { route, close } = createSimulator({
        gym,
        begin(label, kind) {
            const row = { label, kind, id: randomUUID(), start: Date.now() };
            rows.push(row);
            return row;
        },
        finish(row, success, log) {
            Object.assign(row, { success, log, ms: Date.now() - row.start });
        },
        root: process.cwd(),
        redact: (s) => s,
    });
    t.after(close);
    return { route, rows };
}
const get = {
    path: '/machines',
    method: 'GET',
    headers: { accept: 'application/json' },
    query: 'a=123',
    body: '',
    stream: 'walk',
};
const benchmark = { items: [1, 2, 3], size: 2, pages: 10, count: 6, concurrency: 2 };
test('OpenAPI catalog reads local Gym operations', async (t) => {
    const { route } = await setup(t);
    const { operations } = await route('/sim/catalog', {});
    assert.ok(
        operations.find(
            (op) =>
                op.id === 'listMachines' &&
                op.path === '/machines' &&
                op.query.includes('page_size'),
        ),
    );
});
test('bounded parallel GETs support fault injection, metrics, safe headers and a query', async (t) => {
    let count = 0,
        max = 0,
        active = 0;
    const { route, rows } = await setup(t, (req, res) => {
        count++;
        active++;
        max = Math.max(active, max);
        assert.equal(req.url, '/machines?a=123');
        assert.equal(req.headers.accept, 'application/json');
        res.setHeader('set-cookie', 'session=private');
        setTimeout(() => {
            active--;
            res.end(JSON.stringify({ items: [1], password: 'do not relay' }));
        }, 20);
    });
    const result = await route('/simulate', {
        ...get,
        count: 6,
        concurrency: 2,
        failEvery: 3,
        delay: 5,
    });
    assert.equal(count, 4);
    assert.equal(max, 2);
    assert.equal(rows.length, 1);
    assert.equal(result.summary.passed, 4);
    assert.equal(result.summary.failed, 2);
    assert.deepEqual(
        result.results.map((r) => r.status),
        [200, 200, 503, 200, 200, 503],
    );
    assert.equal(result.headers['set-cookie'], undefined);
    assert.ok(!result.output.includes('do not relay'));
    assert.ok(!rows[0].log.includes('a=123'));
    assert.ok(!rows[0].log.includes('machines'));
});
test('rejects invalid limits, headers, cross-origin paths and repeated writes before dispatch', async (t) => {
    const { route, rows } = await setup(t, (_, res) => res.end());
    for (const invalid of [
        { count: 51 },
        { count: 2, concurrency: 3 },
        { count: 5, concurrency: 5 },
        { delay: 2001 },
        { method: 'POST', count: 2 },
        { headers: { host: 'example.org' } },
        { headers: { authorization: 'unexpected' } },
        { headers: { accept: 'a\nb' } },
        { query: 'api_key=private' },
        { path: '//example.org' },
        { path: '/\\example.org' },
        { path: 'ftp://example.org' },
        { body: '{', method: 'PUT' },
    ]) {
        await assert.rejects(route('/simulate', { ...get, ...invalid }));
    }
    assert.equal(rows.length, 0);
});
test('offline benchmark uses real configured cursors and supports cancellation', async (t) => {
    const { route, rows } = await setup(t);
    const result = await route('/sim/benchmark', benchmark);
    assert.equal(result.summary.passed, 6);
    const page = JSON.parse(result.output);
    assert.deepEqual(page.items, [1, 2]);
    assert.equal(page.total, 20);
    const next = await route('/sim/benchmark', { ...benchmark, token: page.nextToken });
    assert.deepEqual(JSON.parse(next.output).items, [3, 1]);
    const id = randomUUID();
    const running = route('/sim/benchmark', { ...benchmark, id, delay: 2000 });
    await route('/sim/cancel', { id });
    assert.equal((await running).summary.cancelled, true);
    assert.equal(rows.at(-1).status, 'stopped');
    await assert.rejects(route('/sim/cancel', { id }));
});
test('oversized HTTP responses fail without persisting response data', async (t) => {
    const { route, rows } = await setup(t, (_, res) => res.end('x'.repeat(262145)));
    const result = await route('/simulate', get);
    assert.equal(result.summary.failed, 1);
    assert.equal(result.output, undefined);
    assert.ok(rows[0].log.length < 1000);
});

test('dashboard can select an OpenAPI operation and inspect a real offline fault report', async (t) => {
    const { route } = await setup(t);
    const source = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
    const { window } = new JSDOM(source('index.html'), { runScripts: 'outside-only' });
    t.after(() => window.close());
    window.eval(
        source('simulator-ui.js').replace(
            'export function mountSimulator',
            'window.mountSimulator = function mountSimulator',
        ),
    );
    const $ = (id) => window.document.getElementById(id);
    const actions = {};
    const render = window.mountSimulator({
        request: route,
        action: (id, fn) => {
            actions[id] = fn;
        },
        $,
        refresh: async () => {},
    });
    render({ gym: null });
    assert.equal($('send').disabled, true);
    await actions['load-spec']();
    const op = Array.from($('operation').options).find((o) => o.text.includes('listMachines'));
    $('operation').value = op.value;
    $('operation').onchange();
    assert.equal($('path').value, '/machines');
    $('records').value = '[1,2]';
    $('bench-count').value = '3';
    $('bench-failure').value = '2';
    await actions['bench-start']();
    assert.equal($('bench-report').hidden, false);
    const detail = JSON.parse($('bench-details').textContent);
    assert.equal(detail.summary.failed, 1);
    assert.equal(detail.results[1].injected, true);
    assert.match($('cursor-info').textContent, /Next offset/);
    assert.equal($('bench-cancel').disabled, true);
});
