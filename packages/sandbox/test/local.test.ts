import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir, platform } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ProcessSandbox } from '../src/index.ts';

// ProcessSandbox: commands as plain child processes, for code already inside a sandbox.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'zen-process-sandbox-')));
mkdirSync(join(root, 'sub'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(platform() === 'win32')('ProcessSandbox', () => {
    it('runs in its root, or a cwd under it, with the paths put in front', async () => {
        const box = new ProcessSandbox({
            root,
            env: { PATH: process.env.PATH, PYTHONPATH: '/image/own' },
            execPaths: { PYTHONPATH: ['/opt/runtime'] },
        });
        const here = await box.exec('pwd; echo "$PYTHONPATH"');
        expect(here.exit_code).toBe(0);
        expect(here.stdout.trim().split('\n')).toEqual([root, '/opt/runtime:/image/own']);
        expect((await box.exec('pwd', { cwd: 'sub' })).stdout.trim()).toBe(join(root, 'sub'));
    });

    it("sets one command's own variables over its environment, for that command only", async () => {
        const box = new ProcessSandbox({ root, env: { PATH: process.env.PATH, WHO: 'ann' } });
        const bob = await box.exec('echo "$WHO"', { env: { WHO: 'bob' } });
        expect(bob.stdout.trim()).toBe('bob');
        expect((await box.exec('echo "$WHO"')).stdout.trim()).toBe('ann');
        await expect(box.exec('true', { env: { '1X': 'y' } })).rejects.toThrow(/variable name/);
    });

    it('stops a command at its timeout, and every command on close', async () => {
        const box = new ProcessSandbox({ root });
        const slow = await box.exec('sleep 5', { timeout: 0.2 });
        expect(slow.timed_out).toBe(true);
        const running = box.exec('sleep 5');
        await box.close();
        const ended = await running;
        expect(ended.exit_code).not.toBe(0);
        expect(ended.duration_ms).toBeLessThan(4000);
    });
});
