import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createAgents } from './agents.mjs';

const analyst = {
    kind: 'agents',
    name: 'analyst',
    provider: 'openai',
    model: 'gpt-4.1-mini',
    prompt: 'Review the request',
    enabled: true,
    timeout: 20,
    tools: ['list_dir', 'find_files', 'read_file'],
};
const reviewer = { ...analyst, name: 'reviewer' };
const step = (members, when = 'success', approve = false) => ({ members, when, approve });
const flow = {
    name: 'audit',
    kind: 'flows',
    steps: [step(['analyst']), step(['reviewer'])],
    retries: 0,
};
function setup(t, runner, workflow) {
    const dir = mkdtempSync(join(tmpdir(), 'zen-managed-'));
    const done = Promise.withResolvers();
    function open() {
        return createAgents({
            dir,
            runner,
            root: process.cwd(),
            workflow,
            begin: (name, kind) => ({ id: 'id', name, kind, start: Date.now() }),
            finish: (row, ok, log) => done.resolve({ row, ok, log }),
            redact: (s) => s,
        });
    }
    const manager = open();
    t.after(() => {
        manager.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const call = (path, data) => manager.route('/agents/' + path, data);
    const save = (data) => call('save', data);
    const run = (item = flow) => call('run', { kind: item.kind, name: item.name, task: 'Review' });
    return { manager, open, call, save, run, done: done.promise, dir };
}
test('managed configuration persists, omits prompt from summary and protects references', async (t) => {
    const { open, save, run, call } = setup(t, async () => assert.fail('Disabled agent ran'));
    await save(analyst);
    await save(reviewer);
    await save(flow);
    await save({ ...analyst, prompt: 'Edited', enabled: false });
    const fresh = open();
    assert.equal((await fresh.route('/agents/get', analyst)).prompt, 'Edited');
    assert.equal(fresh.state().agents.find((a) => a.name === analyst.name).enabled, false);
    assert.equal(JSON.stringify(fresh.state()).includes('Edited'), false);
    assert.equal(fresh.state().flows[0].name, 'audit');
    await assert.rejects(run());
    await assert.rejects(call('delete', analyst));
    await call('delete', flow);
    await call('delete', analyst);
    assert.equal(open().state().agents.length, 1);
});
test('rejects unsafe fields, unknown members, bad conditions and unbounded stages', async (t) => {
    const { save } = setup(t);
    for (const change of [
        { name: '../name' },
        { provider: 'http://localhost' },
        { model: '--config' },
        { timeout: 301 },
        { tools: ['run_command'] },
        { prompt: 'password=private' },
        { prompt: '$' + '{HOME}' },
    ])
        await assert.rejects(save({ ...analyst, ...change }));
    await save(analyst);
    for (const bad of [
        flow,
        { ...flow, steps: [step(['analyst'], 'loop')] },
        { ...flow, steps: Array(7).fill(step(['analyst'])) },
        { ...flow, steps: [step(['analyst', 'analyst'])] },
    ])
        await assert.rejects(save(bad));
});
test('parallel members finish before a conditional handoff and retry is bounded', async (t) => {
    const calls = [];
    const { save, run, done } = setup(t, async ({ agent, input }) => {
        calls.push({ name: agent.name, input });
        if (agent.name === 'reviewer') throw Error('raw provider details');
        return 'response';
    });
    await save(analyst);
    await save(reviewer);
    await save({
        ...flow,
        retries: 1,
        steps: [step(['analyst', 'reviewer']), step(['reviewer']), step(['analyst'], 'failure')],
    });
    await run();
    const result = await done;
    assert.equal(result.ok, true);
    assert.deepEqual(
        calls.map((c) => c.name),
        ['analyst', 'reviewer', 'reviewer', 'analyst'],
    );
    assert.match(calls.at(-1).input, /analyst: response/);
    assert.match(result.log, /Skipped stage 2/);
    assert.doesNotMatch(result.log, /raw provider/);
});
test('approvals are per stage, block edits, and allow cancellation', async (t) => {
    let count = 0;
    const { manager, save, run, call, done } = setup(t, async () => {
        count++;
        return 'ok';
    });
    await save(analyst);
    await save({ ...flow, steps: Array(2).fill(step(['analyst'], 'always', true)) });
    const { id } = await run();
    const approval = manager.state().active.approval;
    assert.equal(count, 0);
    await assert.rejects(save(reviewer));
    await assert.rejects(call('approve', { id, approval: 'wrong' }));
    await call('approve', { id, approval });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(count, 1);
    await assert.rejects(call('approve', { id, approval }));
    await call('stop', { id });
    const result = await done;
    assert.equal(result.row.stopRequested, true);
    assert.equal(result.ok, false);
    assert.equal(count, 1);
});
test('the native CLI validates generated project snapshots without a model call', async (t) => {
    let check;
    const { save, run, done, dir } = setup(t, undefined, (path) => {
        check = spawnSync(
            process.execPath,
            ['packages/cli/dist/main.js', 'check', path, '--no-models', '--no-sandbox'],
            { encoding: 'utf8', timeout: 15000 },
        );
        return { args: ['--version'], input: '' };
    });
    await save(analyst);
    await run(analyst);
    const result = await done;
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.equal(result.ok, false, 'a malformed envelope must fail');
    assert.deepEqual(readdirSync(join(dir, 'managed')), ['catalog.json']);
});
