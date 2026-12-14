import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { dashboard, workflow, redact } from './server.mjs';
import { parseRequest, parseBatch } from '../packages/cli/dist/request.js';

async function start(t, server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return 'http://127.0.0.1:' + server.address().port;
}
async function setup(t, gymPort) {
    const dir = mkdtempSync(join(tmpdir(), 'zen-dash-'));
    const server = dashboard({ gymPort, key: 'test-session', dir });
    server.once('close', () => rmSync(dir, { recursive: true, force: true }));
    const base = await start(t, server);
    const headers = {
        'x-zen-dashboard': 'test-session',
        origin: base,
        'content-type': 'application/json',
    };
    const api = (path, data, extra) =>
        fetch(base + path, {
            method: data ? 'POST' : 'GET',
            headers: { ...headers, ...extra },
            body: JSON.stringify(data),
        });
    return { api, base };
}
test('CLI accepts both request formats and keeps prompts off argv', () => {
    const path = process.cwd();
    const one = workflow(path, ['--model']);
    assert.equal(parseRequest(one.input, path, 'test').input, '--model');
    assert.ok(!one.args.includes('--model'));
    const many = workflow(path, ['one', 'two']);
    assert.equal(parseBatch(many.input, path, 'test').items.length, 2);
    assert.ok(many.args.includes('--project') && !many.args.includes('--disposable'));
    for (const cmd of [one, many])
        for (const flag of ['--no-keys', '--read-only', '--memory-read-only'])
            assert.ok(cmd.args.includes(flag));
});
test('denies cross-site control, unknown suites, arbitrary projects and assets', async (t) => {
    const { api, base } = await setup(t);
    assert.equal((await fetch(base + '/state')).status, 403);
    assert.equal((await api('/state', undefined, { 'x-zen-dashboard': 'incorrect' })).status, 403);
    assert.equal((await api('/stop', { id: 'unknown' })).status, 400);
    assert.equal(
        (await api('/execute', { kind: 'check', project: 0 }, { origin: 'https://example.org' }))
            .status,
        403,
    );
    for (const data of [
        { kind: 'tests', suite: 'constructor' },
        { kind: 'run', project: '../', tasks: ['hi'] },
        { kind: 'shell' },
    ])
        assert.equal((await api('/execute', data)).status, 400);
    assert.equal((await api('/server.mjs')).status, 403);
    assert.ok(!redact('Authorization: Bearer confidential').includes('confidential'));
});
test('only sends to configured Gym port and never follows redirects', async (t) => {
    const target = await start(
        t,
        createServer((req, res) => {
            if (req.url === '/redirect') res.writeHead(302, { Location: '/secret' });
            res.end(req.headers['x-gym-stream']);
        }),
    );
    const { api } = await setup(t, new URL(target).port);
    const send = (path) => api('/simulate', { method: 'GET', stream: 'client-a', path, body: '' });
    assert.equal((await send('//example.org')).status, 400);
    assert.equal((await send('/\\example.org')).status, 400);
    assert.equal((await (await send('/redirect')).json()).status, 302);
    assert.equal((await (await send('/list')).json()).output, 'client-a');
});
test('validates a real project and restricts stop to active dashboard jobs', async (t) => {
    const { api } = await setup(t);
    const check = () => api('/execute', { kind: 'check', project: 0 });
    const { id } = await (await check()).json();
    assert.equal((await api('/stop', { id })).status, 202);
    const other = await (await check()).json();
    for (let i = 0; i < 100; i++) {
        await wait(200);
        const { history } = await (await api('/state')).json();
        if (history.some((row) => row.status === 'running')) continue;
        assert.equal(history.find((row) => row.id === id).status, 'stopped');
        const result = await (await api('/detail', { id: other.id })).json();
        assert.equal(result.status, 'passed', result.log);
        assert.match(result.log, /analyst/);
        assert.equal((await api('/stop', { id: other.id })).status, 400);
        return;
    }
    assert.fail('Project checks timed out');
});
test('real test execution produces analytics, diagnostics and process samples', async (t) => {
    const { api } = await setup(t);
    const result = await api('/execute', { kind: 'tests', suite: 'runtime' });
    assert.equal(result.status, 202);
    for (let i = 0; i < 160; i++) {
        await wait(250);
        const { history, samples } = await (await api('/state')).json();
        const row = history[0];
        if (row.status === 'running' || !samples.length) continue;
        assert.equal(row.status, 'passed', row.log);
        assert.ok(row.tests.total > 0 && row.tests.passed === row.tests.total);
        assert.ok(samples.at(-1).rss > 0);
        return;
    }
    assert.fail('Test job did not finish');
});
test('dashboard renders agent graph, switches theme and walks real Gym pages', async (t) => {
    const { base } = await setup(t);
    const dom = new JSDOM(await (await fetch(base)).text(), {
        url: base + '/#test-session',
        runScripts: 'outside-only',
    });
    const w = dom.window;
    t.after(() => w.close());
    w.matchMedia = () => ({ matches: false });
    w.HTMLCanvasElement.prototype.getContext = () => null;
    w.fetch = (path, options) =>
        fetch(base + path, { ...options, headers: { ...options.headers, origin: base } });
    const sources = await Promise.all(
        ['agents-ui.js', 'simulator-ui.js', 'app.js'].map(async (f) =>
            (await fetch(base + '/' + f)).text(),
        ),
    );
    w.eval(
        sources
            .map(
                (src) =>
                    '(()=>{' +
                    src
                        .replace(/^import .*$/gm, '')
                        .replace(/export function (mount\w+)/g, 'window.$1 = function $1') +
                    '\n})()',
            )
            .join(';'),
    );
    const get = (id) => w.document.getElementById(id);
    async function until(fn) {
        for (let i = 0; i < 80; i++) {
            if (fn()) return;
            await wait(25);
        }
        assert.fail(get('notice').textContent || 'UI timed out');
    }
    await until(() => get('roster').children.length);
    assert.match(get('roster').textContent, /reviewer/);
    get('theme').click();
    assert.equal(w.document.documentElement.dataset.mode, 'dark');
    w.document.querySelector('[data-tab=api]').click();
    assert.equal(get('api').hidden, false);
    get('records').value = '[1,2]';
    get('size').value = '1';
    get('pages').value = '2';
    get('first').click();
    await until(() => !get('next').disabled);
    assert.deepEqual(JSON.parse(get('output').textContent).items, [1]);
    get('next').click();
    await until(() => JSON.parse(get('output').textContent).hasMore === false);
    assert.deepEqual(JSON.parse(get('output').textContent).items, [2]);
});
