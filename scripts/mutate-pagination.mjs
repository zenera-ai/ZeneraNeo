import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const mutations = [
    ['operation', '[operation, stream, token]', '[stream, token]'],
    ['stream', '[operation, stream, token]', '[operation, token]'],
    ['inverse', 'inverseFlag(paging.more)', 'false'],
    ['positive', 'inverseFlag(paging.more)', 'true'],
    ['integer', 'Number.isSafeInteger(index)', 'Number.isFinite(index)'],
    ['boundary', 'page >= maxPages', 'page > maxPages'],
    [
        'eviction',
        'this.#tokens.size > this.#maxEntries',
        'this.#tokens.size > this.#maxEntries + 1',
    ],
    ['expiry', 'entry.touched < 600_000', 'entry.touched <= 600_000'],
];
const source = readFileSync('packages/gym/src/paging.ts', 'utf8');
const test = readFileSync('packages/gym/test/pagination-regression.test.ts', 'utf8');
const dir = mkdtempSync('packages/gym/test/mutations-');
try {
    for (const [name, from, to] of [['baseline', '', ''], ...mutations]) {
        if (from) assert.equal(source.split(from).length, 2, name);
        writeFileSync(
            join(dir, name + '.ts'),
            source.replace(from, to).replaceAll("'./", "'../../src/"),
        );
        writeFileSync(
            join(dir, name + '.test.ts'),
            test
                .replace('../src/paging.ts', './' + name + '.ts')
                .replaceAll('../src/', '../../src/'),
        );
    }
    const report = join(dir, 'report.json');
    const run = spawnSync(
        process.execPath,
        ['node_modules/vitest/vitest.mjs', 'run', dir, '--reporter=json', '--outputFile=' + report],
        { stdio: 'inherit' },
    );
    if (run.error) throw run.error;
    const suites = JSON.parse(readFileSync(report, 'utf8')).testResults;
    const results = (name) =>
        suites.find((s) => s.name.endsWith(name + '.test.ts')).assertionResults;
    const baseline = results('baseline');
    assert.ok(baseline.length && baseline.every((t) => t.status === 'passed'), 'Baseline failed');
    for (const [name] of mutations) {
        const tests = results(name);
        assert.equal(tests.length, baseline.length);
        const failed = tests.find(
            (t) =>
                t.status === 'failed' &&
                t.failureMessages.some((m) => m.includes('AssertionError')),
        );
        assert.ok(failed, 'Survived or errored: ' + name);
        console.log('Killed', name, 'by', failed.title);
    }
} finally {
    rmSync(dir, { recursive: true, force: true });
}
