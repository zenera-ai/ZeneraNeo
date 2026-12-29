import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from '../src/commands/page.ts';
import { sessionSocket, type SessionRequest } from '../src/page/daemon.ts';

/** Stands in for the browser session: keeps what it was asked and says yes, without a browser. */
let cwd: string;
let server: Server;
let asked: SessionRequest[];

beforeEach(async () => {
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    cwd = mkdtempSync(join(tmpdir(), 'zen-page-wait-'));
    asked = [];
    server = createServer((socket) => {
        let text = '';
        socket.on('data', (chunk) => {
            text += String(chunk);
            if (!text.includes('\n')) return;
            asked.push(JSON.parse(text) as SessionRequest);
            socket.end(`${JSON.stringify({ ok: true, lines: ['✓ waited'] })}\n`);
        });
    });
    const socket = sessionSocket(cwd);
    mkdirSync(dirname(socket), { recursive: true });
    await new Promise<void>((ready) => server.listen(socket, ready));
});

afterEach(async () => {
    await new Promise((closed) => server.close(closed));
    rmSync(cwd, { recursive: true, force: true });
    vi.restoreAllMocks();
});

const wait = async (...args: string[]) => page.run({ args: ['wait', ...args], json: false, cwd });

describe('zen page wait', () => {
    it.each(['5s', 'abc', '-1', ''])(
        'refuses --time=%j before asking the browser',
        async (time) => {
            await expect(wait(`--time=${time}`)).rejects.toThrow('--time takes seconds');
            expect(asked).toEqual([]);
        },
    );

    it('refuses a --timeout it cannot read', async () => {
        await expect(wait('--text=Saved', '--timeout=10s')).rejects.toThrow(
            '--timeout takes seconds',
        );
        expect(asked).toEqual([]);
    });

    it.each(['0', '0.5', '5'])('still passes on --time=%s', async (time) => {
        await wait(`--time=${time}`);
        expect(asked).toMatchObject([{ cmd: 'wait', flags: { time } }]);
    });
});
