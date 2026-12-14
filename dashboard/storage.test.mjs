import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStorage } from './storage.mjs';

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), 'zeneraneo-test-'));
    const handles = [];
    t.after(() => {
        for (const handle of handles) handle.close();
        rmSync(dir, { recursive: true, force: true });
    });
    return {
        directory: join(dir, 'storage'),
        db: join(dir, 'storage', 'history.sqlite'),
        open() {
            const store = openStorage(dir);
            handles.push(store);
            return store;
        },
    };
}

const record = (id, extra = {}) => ({
    id: String(id),
    kind: 'tests',
    start: id,
    label: 'Gym / runtime',
    log: '',
    status: 'passed',
    ms: 25,
    ...extra,
});

test('restores encrypted reports, counters, preferences and samples and recovers interrupted jobs', (t) => {
    const f = fixture(t);
    const first = f.open();
    const tests = { passed: 7, failed: 1, total: 8 };
    const finished = record(1, { tests, status: 'failed', log: 'private report contents' });
    finished.usage = [{ provider: 'openai', inputTokens: 6, outputTokens: 8 }];
    first.begin(finished);
    first.finish(finished);
    first.begin(record(2, { kind: 'workflow', label: 'private project title' }));
    first.audit('/agents/run');
    first.saveSettings({ theme: 'dark' });
    first.saveSettings({ pageSize: 10 });
    first.sample({ time: 1, cpu: 0.123, rss: 10 });
    assert.throws(() => f.open(), /locked/);
    assert.equal(first.summary().running, 1);
    first.close();
    const bytes = readFileSync(f.db);
    for (const text of ['private report contents', 'private project title'])
        assert.ok(!bytes.includes(text));
    const next = f.open();
    assert.deepEqual(next.history({ id: '1' }), { rows: [finished], total: 1 });
    assert.equal(next.history({ id: '2' }).rows[0].status, 'stopped');
    assert.deepEqual(
        next.summary().usage.map((r) => ({ ...r })),
        finished.usage,
    );
    assert.equal(next.summary().running, 0);
    assert.equal(next.summary().failed, 1);
    assert.equal(next.summary().avgMs, 25);
    assert.equal(next.summary().apiMs, null);
    assert.deepEqual(next.summary().tests.runtime, { runs: 1, ...tests });
    assert.deepEqual(next.settings(), { theme: 'dark', pageSize: 10 });
    assert.deepEqual(next.samples(), [{ time: 1, cpu: 0.123, rss: 10 }]);
    assert.equal(next.audits()[0].action, '/agents/run');
});

test('filters and paginates in stable descending order without exposing logs in brief mode', (t) => {
    const s = fixture(t).open();
    for (let i = 0; i < 5; i++) {
        const row = record(i, {
            start: 2,
            kind: i === 2 ? 'api' : 'check',
            log: i % 2 ? 'NOTE 100%' : 'ok',
            ms: i,
        });
        s.begin(row);
        s.finish(row);
    }
    const page = s.history({ page: 2, limit: 2, brief: true });
    assert.equal(page.total, 5);
    assert.deepEqual(
        page.rows.map((r) => r.id),
        ['2', '1'],
    );
    assert.equal('log' in page.rows[0], false);
    const match = s.history({ q: 'note 100%', kind: 'check', status: 'passed', page: 2, limit: 1 });
    assert.equal(match.total, 2);
    assert.equal(match.rows[0].id, '1');
    assert.equal(s.history({ q: "' OR 1=1 --" }).total, 0);
    assert.equal(s.summary().apiMs, 2);
    assert.equal(s.summary().passed, 5);
});

test('bounded retention excludes running jobs and manual cleanup preserves recent records', (t) => {
    const s = fixture(t).open();
    s.begin(record(0));
    for (let i = 1; i <= 501; i++) {
        const row = record(i, { start: i === 501 ? Date.now() : i });
        s.begin(row);
        s.finish(row);
    }
    assert.equal(s.history().total, 501);
    assert.equal(s.history({ id: '1' }).total, 0);
    for (let i = 1; i <= 3601; i++) s.sample({ time: i, cpu: 0, rss: i });
    assert.equal(s.samples(3600)[0].time, 2);
    for (let i = 0; i <= 1000; i++) s.audit('entry-' + i);
    assert.equal(s.audits(1000).at(-1).action, 'entry-1');
    assert.deepEqual(s.cleanup(1), { executions: 499, samples: 3600, audits: 0 });
    assert.equal(s.summary().running, 1);
    assert.equal(s.history().total, 2);
    assert.equal(s.audits(1)[0].action, 'cleanup');
});

test('rejects invalid values and stale updates', (t) => {
    const s = fixture(t).open();
    for (const options of [
        { page: -1 },
        { limit: 101 },
        { limit: 1.5 },
        { q: 'x'.repeat(129) },
        { status: 'unknown' },
        { kind: "' OR 1=1" },
    ]) {
        assert.throws(() => s.history(options));
    }
    for (const input of [{ pageSize: 0 }, { theme: 'invalid' }, { password: 'example' }])
        assert.throws(() => s.saveSettings(input));
    assert.throws(() => s.sample({ time: 1, cpu: Infinity, rss: 0 }));
    assert.throws(() => s.cleanup(0));
    assert.throws(() => s.audit('key=private'));
    s.begin(record(1));
    assert.throws(() => s.finish(record(1, { tests: { passed: 3, failed: 1, total: 3 } })));
    s.finish(record(1, { stopRequested: true }));
    assert.throws(() => s.finish(record(1)));
    assert.equal(s.summary().stopped, 1);
});

test('refuses future schemas and does not overwrite an existing database with another key', (t) => {
    const f = fixture(t);
    const s = f.open();
    s.begin(record(1));
    s.close();
    const key = join(f.directory, 'history.key');
    const original = readFileSync(key);
    writeFileSync(key, Buffer.alloc(32));
    assert.throws(() => f.open());
    writeFileSync(key, original);
    const db = new DatabaseSync(f.db);
    db.exec('PRAGMA user_version=99');
    db.close();
    assert.throws(() => f.open(), /Unsupported dashboard schema/);
    const check = new DatabaseSync(f.db);
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 99);
    check.close();
});
