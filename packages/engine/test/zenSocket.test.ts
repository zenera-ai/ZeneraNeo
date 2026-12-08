// Tests for zenSocket.ts and the Python clients on it: route prefixes checked and kept apart,
// requests served over the Unix socket (status codes, bodies, limits), the socket gone on close;
// an engine serving its plugins' routes only while it is open; plugins' libraries mounted for
// turns and page calls alike; zenera._socket from Python, and a plugin's module joining the
// zenera package.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    checkRoutes,
    createSessionAt,
    loadPlugins,
    openEngine,
    openSessionSandbox,
    openZenSocket,
    pluginRuntime,
    prepareSocketDir,
    RUNTIME_SOURCE,
    socketDir,
    ZEN_SOCKET,
    type SocketHandler,
    type SocketRequest,
    type ZenPlugin,
    type ZenSocket,
} from '../src/index.ts';

const python = spawnSync('python3', ['--version']).status === 0;

const dirs: string[] = [];
const sockets: ZenSocket[] = [];
const scratch = (): string => {
    // Short: a socket path is limited to about 100 bytes.
    const dir = mkdtempSync(join(tmpdir(), 'zs-'));
    dirs.push(dir);
    return dir;
};
const warnings: string[] = [];
const logger = { warn: (m: string) => void warnings.push(m) };

beforeEach(() => {
    vi.stubEnv('ZENERA_HOME', scratch());
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
});

afterEach(async () => {
    vi.unstubAllEnvs();
    for (const s of sockets.splice(0)) await s.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    warnings.length = 0;
});

async function serve(routes: Record<string, SocketHandler>): Promise<ZenSocket> {
    const dir = join(scratch(), 's');
    prepareSocketDir(dir);
    const socket = await openZenSocket(dir, new Map(Object.entries(routes)), logger);
    sockets.push(socket);
    return socket;
}

function send(
    path: string,
    method: string,
    url: string,
    body?: string,
): Promise<{ status: number; body: unknown }> {
    return new Promise((done, fail) => {
        const req = request({ socketPath: path, method, path: url }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () =>
                done({
                    status: res.statusCode ?? 0,
                    body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'),
                }),
            );
        });
        req.on('error', fail);
        // A body the server refused (413) is cut off mid-write: the answer has come already.
        req.on('socket', (s) => s.on('error', () => {}));
        req.end(body);
    });
}

describe('checkRoutes', () => {
    const h: SocketHandler = () => ({ status: 200, body: {} });

    it('collects every plugin’s routes by prefix', () => {
        const routes = checkRoutes([
            { name: 'a', routes: { '/mcp': h } },
            { name: 'b' },
            { name: 'c', routes: { '/integrations': h } },
        ]);
        expect([...routes.keys()]).toEqual(['/mcp', '/integrations']);
    });

    it('refuses a prefix that is not one segment', () => {
        for (const bad of ['mcp', '/', '/mcp/call', '/MCP', '/a b']) {
            expect(() => checkRoutes([{ name: 'a', routes: { [bad]: h } }])).toThrow(
                /must be one path segment/,
            );
        }
    });

    it('refuses a prefix two plugins claim, naming both', () => {
        expect(() =>
            checkRoutes([
                { name: 'a', routes: { '/mcp': h } },
                { name: 'b', routes: { '/mcp': h } },
            ]),
        ).toThrow('plugin b: route /mcp is already served by plugin a');
    });

    it('refuses through loadPlugins, closing what it asked', async () => {
        let closed = 0;
        const p = (name: string): ZenPlugin => ({
            name,
            tools: () => [],
            routes: { '/mcp': h },
            close: () => void closed++,
        });
        await expect(
            loadPlugins([p('a'), p('b')], { project: { dir: '/p', name: 'p' }, logger }, []),
        ).rejects.toThrow(/already served/);
        expect(closed).toBe(2);
    });
});

describe('openZenSocket', () => {
    it('hands a route the path under its prefix and the JSON body, and sends its answer', async () => {
        const seen: SocketRequest[] = [];
        const socket = await serve({
            '/mcp': (req) => {
                seen.push(req);
                return { status: 201, body: { ok: req.path } };
            },
        });
        expect(await send(socket.path, 'POST', '/mcp/call', '{"tool":"get_me"}')).toEqual({
            status: 201,
            body: { ok: '/call' },
        });
        expect(await send(socket.path, 'POST', '/mcp')).toEqual({
            status: 201,
            body: { ok: '/' },
        });
        expect(seen.map((r) => [r.method, r.path, r.body])).toEqual([
            ['POST', '/call', { tool: 'get_me' }],
            ['POST', '/', {}],
        ]);
    });

    it('answers what it cannot serve with an error status and message', async () => {
        const socket = await serve({
            '/mcp': () => {
                throw new Error('broker down');
            },
        });
        expect(await send(socket.path, 'POST', '/mcpx/call')).toMatchObject({ status: 404 });
        expect(await send(socket.path, 'POST', '/other')).toMatchObject({ status: 404 });
        expect(await send(socket.path, 'GET', '/mcp/call')).toMatchObject({ status: 405 });
        expect(await send(socket.path, 'POST', '/mcp/call', '{nope')).toMatchObject({
            status: 400,
        });
        expect(await send(socket.path, 'POST', '/mcp/call', 'x'.repeat(5 * 2 ** 20))).toEqual({
            status: 413,
            body: { error: expect.stringMatching(/over/) },
        });
        expect(await send(socket.path, 'POST', '/mcp/call', '{}')).toEqual({
            status: 500,
            body: { error: 'broker down' },
        });
        expect(warnings.join('\n')).toMatch(/POST \/mcp\/call failed: broker down/);
    });

    it('refuses more than its calls in flight', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const socket = await serve({
            '/slow': async () => {
                await gate;
                return { status: 200, body: {} };
            },
        });
        const held = Array.from({ length: 8 }, () => send(socket.path, 'POST', '/slow'));
        await vi.waitFor(async () =>
            expect(await send(socket.path, 'POST', '/slow')).toMatchObject({ status: 429 }),
        );
        release();
        expect((await Promise.all(held)).map((r) => r.status)).toEqual(Array(8).fill(200));
    });

    it('lets anyone connect, ends calls in flight on close, and removes the socket', async () => {
        let signal: AbortSignal | undefined;
        const socket = await serve({
            '/slow': (req) => {
                signal = req.signal;
                return new Promise(() => {});
            },
        });
        expect(statSync(socket.path).mode & 0o777).toBe(0o666);
        expect(statSync(join(socket.path, '..')).mode & 0o777).toBe(0o711);
        const pending = send(socket.path, 'POST', '/slow').catch((err: Error) => err);
        await vi.waitFor(() => expect(signal).toBeDefined());
        await socket.close();
        expect(signal?.aborted).toBe(true);
        expect(existsSync(socket.path)).toBe(false);
        expect(await pending).toBeInstanceOf(Error);
    });

    it('replaces a socket a crashed run left behind', async () => {
        const dir = join(scratch(), 's');
        prepareSocketDir(dir);
        writeFileSync(join(dir, 'zen.sock'), 'stale');
        const socket = await openZenSocket(
            dir,
            new Map([['/a', () => ({ status: 200, body: 1 })]]),
            logger,
        );
        sockets.push(socket);
        expect(await send(socket.path, 'POST', '/a')).toEqual({ status: 200, body: 1 });
    });
});

describe('an engine with routes', () => {
    function project(): { dir: string; session: ReturnType<typeof createSessionAt> } {
        const dir = scratch();
        writeFileSync(join(dir, 'agents.yaml'), 'agents:\n  - name: solo\n');
        mkdirSync(join(dir, 'ws'));
        return { dir, session: createSessionAt(join(dir, 'session'), join(dir, 'ws')) };
    }

    it('mounts the session’s socket folder, sets ZEN_SOCKET, and serves only while open', async () => {
        const p = project();
        const engine = await openEngine({
            project: { dir: p.dir, name: 'acme' },
            session: p.session,
            quiet: true,
            yes: true,
            envPlugins: false,
            plugins: [
                {
                    name: 'mcp',
                    tools: () => [],
                    routes: { '/mcp': () => ({ status: 200, body: { run: 'r-1' } }) },
                },
            ],
        });
        const dir = socketDir(p.session);
        expect(engine.sandbox.mounts).toContainEqual({
            host: dir,
            at: '/run/zenera/zen',
            readOnly: true,
            source: { kind: 'socket' },
        });
        const spec = (engine.sandbox.sandbox as unknown as { spec: { execEnv: object } }).spec;
        expect(spec.execEnv).toMatchObject({ ZEN_SOCKET });

        const path = join(dir, 'zen.sock');
        expect(await send(path, 'POST', '/mcp/servers')).toEqual({
            status: 200,
            body: { run: 'r-1' },
        });
        await engine.close();
        expect(existsSync(path)).toBe(false);
        expect(existsSync(dir)).toBe(true);
    });

    it('opens no socket when no plugin has routes', async () => {
        const p = project();
        const engine = await openEngine({
            project: { dir: p.dir, name: 'acme' },
            session: p.session,
            quiet: true,
            yes: true,
            envPlugins: false,
        });
        expect(existsSync(join(socketDir(p.session), 'zen.sock'))).toBe(false);
        await engine.close();
    });
});

describe('libraries plugins ship', () => {
    const lib = (files: Record<string, string>): string => {
        const dir = join(scratch(), 'python');
        for (const [path, text] of Object.entries(files)) {
            mkdirSync(join(dir, path, '..'), { recursive: true });
            writeFileSync(join(dir, path), text);
        }
        return dir;
    };

    it('mounts each read-only under its plugin’s name, for PYTHONPATH', () => {
        const dir = lib({ 'zenera/hello.py': '' });
        const out = pluginRuntime(
            [{ name: 'mcp', runtime: { python: dir } }, { name: 'state' }],
            logger,
        );
        expect(out).toEqual({
            mounts: [
                {
                    host: dir,
                    at: '/opt/zenera/plugin-runtime/mcp/python',
                    readOnly: true,
                    source: { kind: 'plugin-runtime', plugin: 'mcp' },
                },
            ],
            python: ['/opt/zenera/plugin-runtime/mcp/python'],
        });
    });

    it('leaves out a folder that is not there, or a name that cannot name one, with a warning', () => {
        const dir = lib({ 'zenera/hello.py': '' });
        const out = pluginRuntime(
            [
                { name: 'gone', runtime: { python: join(dir, 'missing') } },
                { name: 'rel', runtime: { python: 'python' } },
                { name: '../up', runtime: { python: dir } },
            ],
            logger,
        );
        expect(out).toEqual({ mounts: [], python: [] });
        expect(warnings).toHaveLength(3);
    });

    it('reach a turn’s commands after zen’s own library, and a page’s calls alike', async () => {
        const dir = lib({ 'zenera/hello.py': '' });
        const project = scratch();
        writeFileSync(join(project, 'agents.yaml'), 'agents:\n  - name: solo\n');
        mkdirSync(join(project, 'ws'));
        const session = createSessionAt(join(project, 'session'), join(project, 'ws'));
        const plugin: ZenPlugin = { name: 'mcp', tools: () => [], runtime: { python: dir } };
        const engine = await openEngine({
            project: { dir: project, name: 'acme' },
            session,
            quiet: true,
            yes: true,
            envPlugins: false,
            plugins: [plugin],
        });
        type Spec = { spec: { mounts: unknown[]; execPaths: { PYTHONPATH: string[] } } };
        const turn = (engine.sandbox.sandbox as unknown as Spec).spec;
        await engine.close();
        expect(turn.execPaths.PYTHONPATH).toEqual([
            '/opt/zenera/runtime/python',
            '/opt/zenera/plugin-runtime/mcp/python',
        ]);
        const page = await openSessionSandbox({
            projectDir: project,
            session,
            user: null,
            plugins: [plugin],
        });
        // The same mounts: podman names a kept container by them.
        expect((page.sandbox as unknown as Spec).spec.mounts).toEqual(turn.mounts);
        await page.sandbox.close();
    });
});

describe.skipIf(!python)('the Python side', () => {
    function py(
        code: string,
        socket: string,
        paths: string[] = [],
    ): Promise<{ code: number; out: string }> {
        return new Promise((done) => {
            execFile(
                'python3',
                ['-c', code],
                {
                    env: {
                        PATH: process.env.PATH ?? '',
                        PYTHONPATH: [join(RUNTIME_SOURCE, 'python'), ...paths].join(':'),
                        PYTHONDONTWRITEBYTECODE: '1',
                        ZEN_SOCKET: socket,
                    },
                },
                (err, stdout, stderr) =>
                    done({
                        code: typeof err?.code === 'number' ? err.code : 0,
                        out: `${stdout}${stderr}`,
                    }),
            );
        });
    }

    it('posts JSON and maps error answers to ZenError and Unavailable', async () => {
        const socket = await serve({
            '/echo': (req) =>
                req.path === '/fail'
                    ? { status: 502, body: { error: 'broker down' } }
                    : req.path === '/off'
                      ? { status: 503, body: { error: 'no token' } }
                      : { status: 200, body: { got: req.body } },
        });
        const r = await py(
            [
                'from zenera._socket import post, ZenError, Unavailable',
                'print(post("/echo/x", {"a": [1, "é"]}))',
                'for path in ("/echo/fail", "/echo/off", "/nothing"):',
                '    try:',
                '        post(path)',
                '    except Unavailable as e:',
                '        print("unavailable", e.status, e)',
                '    except ZenError as e:',
                '        print("error", e.status, e)',
            ].join('\n'),
            socket.path,
        );
        expect(r.out).toBe(
            "{'got': {'a': [1, 'é']}}\n" +
                'error 502 broker down\n' +
                'unavailable 503 no token\n' +
                'unavailable 404 nothing is served at /nothing\n',
        );
    });

    it('says unavailable when there is no socket, or nobody serves it', async () => {
        const socket = await serve({ '/a': () => ({ status: 200, body: 1 }) });
        await socket.close();
        const code = [
            'from zenera._socket import post, Unavailable',
            'try:',
            '    post("/a")',
            'except Unavailable:',
            '    print("unavailable")',
        ].join('\n');
        expect((await py(code, socket.path)).out).toBe('unavailable\n');
        // A socket nobody listens on: what a run that crashed leaves in a kept sandbox.
        const stale = [
            'import socket',
            `socket.socket(socket.AF_UNIX).bind(${JSON.stringify(socket.path)})`,
            code,
        ].join('\n');
        expect((await py(stale, socket.path)).out).toBe('unavailable\n');
    });

    it('lets a plugin’s library add modules to the zenera package', async () => {
        const dir = join(scratch(), 'python');
        mkdirSync(join(dir, 'zenera'), { recursive: true });
        writeFileSync(
            join(dir, 'zenera', 'hello.py'),
            'from ._socket import post\n\ndef hi():\n    return post("/hello/hi")\n',
        );
        const socket = await serve({ '/hello': () => ({ status: 200, body: 'hi' }) });
        const r = await py(
            [
                'import zenera',
                'from zenera import hello',
                'print(hello.hi(), zenera.identity())',
            ].join('\n'),
            socket.path,
            [dir],
        );
        expect(r).toEqual({ code: 0, out: 'hi None\n' });
    });
});
