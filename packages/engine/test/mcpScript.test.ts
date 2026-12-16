/**
 * Tests of MCP tools from code: `zenera.mcp` (runtime/python/zenera/mcp.py) against a fake
 * broker, `zenera.api`'s answers for its errors, and the engine side (src/mcpScript.ts): which
 * variables a command gets for a host's script token, a page call's token in AppCalls, and a
 * project's `.env` refused the names.
 *
 * System: @zenera/engine, its runtime library and the hosts that give tokens (zen server,
 * ZeneraLite's zenera-app through it).
 * Used by: Vitest.
 *
 * Main functions:
 * - broker(): starts a fake broker recording requests.
 * - py() / outcome(): execute the real Python client against that broker.
 */
import { spawn } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecOptions, Sandbox } from '@zenera/neo';
import { afterEach, describe, expect, it } from 'vitest';
import {
    AppCalls,
    appMcpServers,
    mcpScriptEnv,
    readProjectEnv,
    runtimeDir,
    type AppCall,
} from '../src/index.ts';

const python = spawnSync('python3', ['--version']).status === 0;
const TOKEN = 'aaa.bbb.ccc';

const dirs: string[] = [];
let server: Server | undefined;
afterEach(() => {
    server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'zen-mcp-'));
    dirs.push(dir);
    return dir;
}

interface Seen {
    op: string;
    auth: string | undefined;
    body: unknown;
}

/** A broker answering each op with `answers[op]`: [status, body]. */
async function broker(
    answers: Record<string, [number, unknown]>,
): Promise<{ url: string; seen: Seen[] }> {
    const seen: Seen[] = [];
    server = createServer(async (req: IncomingMessage, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const op = (req.url ?? '').replace('/internal/mcp/', '');
        seen.push({ op, auth: req.headers.authorization, body: JSON.parse(raw || 'null') });
        const [status, body] = answers[op] ?? [404, { error: `no MCP operation ${op}` }];
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, seen };
}

/** Runs Python with the runtime library (async: the fake broker answers meanwhile). */
async function py(
    code: string,
    env: Record<string, string> = {},
    args: string[] = ['-c', code],
    input = '',
    cwd?: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const { ZEN_MCP_BROKER_URL: _u, ZEN_MCP_SCRIPT_TOKEN: _t, ...rest } = process.env;
    const child = spawn('python3', args, {
        cwd,
        env: {
            ...rest,
            ...env,
            PYTHONPATH: join(runtimeDir(), 'python'),
            PYTHONDONTWRITEBYTECODE: '1',
            // The broker is never reached through a proxy.
            HTTP_PROXY: 'http://127.0.0.1:9',
            http_proxy: 'http://127.0.0.1:9',
        },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.end(input);
    const [status] = await once(child, 'close');
    return { status: status as number | null, stdout, stderr };
}

const OUTCOME = `
import json, sys
from zenera import mcp
def outcome(fn):
    try:
        print(json.dumps({"ok": fn()}))
    except mcp.McpError as err:
        print(json.dumps({"error": type(err).__name__, "message": str(err), "status": err.status,
                          "server": getattr(err, "server", None),
                          "connect_url": getattr(err, "connect_url", None)}))
`;

async function outcome(expr: string, env: Record<string, string>) {
    const run = await py(`${OUTCOME}\noutcome(lambda: ${expr})`, env);
    expect(run.stderr).toBe('');
    return JSON.parse(run.stdout);
}

describe('mcpScriptEnv', () => {
    it('gives the broker and the token only when both are there and the token is a JWT', () => {
        expect(mcpScriptEnv(TOKEN, 'http://b:3002')).toEqual({
            ZEN_MCP_BROKER_URL: 'http://b:3002',
            ZEN_MCP_SCRIPT_TOKEN: TOKEN,
        });
        expect(mcpScriptEnv(null, 'http://b:3002')).toEqual({});
        expect(mcpScriptEnv(TOKEN, '')).toEqual({});
        expect(mcpScriptEnv('a.b.c\nX=1', 'http://b:3002')).toEqual({});
    });

    it("refuses ZEN_MCP_* from a project's .env", () => {
        const dir = tmp();
        writeFileSync(join(dir, '.env'), 'ZEN_MCP_SCRIPT_TOKEN=x\nZEN_MCP_BROKER_URL=y\nA=1\n');
        const env = readProjectEnv(dir)!;
        expect(env.refused.sort()).toEqual(['ZEN_MCP_BROKER_URL', 'ZEN_MCP_SCRIPT_TOKEN']);
        expect(env.names).toEqual(['A']);
    });

    it("gives a page call's command the host's token, and none to a call without one", async () => {
        const envs: Record<string, string>[] = [];
        const sandbox = {
            exec: async (_command: string, opts: ExecOptions = {}) => {
                envs.push(opts.env ?? {});
                return {
                    exit_code: 0,
                    stdout: '{"status":200,"body":null}',
                    stderr: '',
                    duration_ms: 1,
                };
            },
            close: async () => {},
        } as unknown as Sandbox;
        const calls = new AppCalls({ open: async () => ({ sandbox }) });
        const thread = { owner: 'ann', id: 't1', session: undefined as never };
        const call = { file: { path: '/w/api/me.api.py' }, fn: 'who' } as unknown as AppCall;
        const previous = process.env.ZEN_MCP_BROKER_URL;
        process.env.ZEN_MCP_BROKER_URL = 'http://broker:3002';
        try {
            server = createServer((req, res) => {
                const ctx = req.url === '/with' ? { mcpToken: TOKEN } : {};
                void calls.serve(req, res, thread, call, { id: 'ann', source: 'host' }, ctx);
            });
            server.listen(0);
            await once(server, 'listening');
            const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            await fetch(`${base}/with`, { method: 'POST', body: '{}' });
            await fetch(`${base}/without`, { method: 'POST', body: '{}' });
        } finally {
            if (previous === undefined) delete process.env.ZEN_MCP_BROKER_URL;
            else process.env.ZEN_MCP_BROKER_URL = previous;
            await calls.close();
        }
        expect(envs[0]).toMatchObject({
            ZEN_USER_ID: 'ann',
            ZEN_MCP_BROKER_URL: 'http://broker:3002',
            ZEN_MCP_SCRIPT_TOKEN: TOKEN,
        });
        expect(envs[1]).not.toHaveProperty('ZEN_MCP_SCRIPT_TOKEN');
    });
});

describe('appMcpServers', () => {
    it("finds the servers a page's Python names literally, and nothing built at run time", () => {
        const dir = tmp();
        mkdirSync(join(dir, 'api', 'lib'), { recursive: true });
        mkdirSync(join(dir, '.data'));
        writeFileSync(
            join(dir, 'api', 'gh.api.py'),
            [
                'from zenera import mcp',
                'def me():',
                '    mcp.call("GitHub_Remote", "get_me")',
                "    mcp.tools( 'Linear' )",
                '    mcp.describe(server="Slack", tool="x")',
                '    mcp.search(["q"], limit=3, server="Notion")',
                '    mcp.search("q", servers=["composio:gmail", \'composio:slack\'])',
                '    mcp.call(name, "x")',
            ].join('\n'),
        );
        writeFileSync(join(dir, 'api', 'lib', 'helper.py'), 'mcp.call("Jira", "t")\n');
        writeFileSync(join(dir, '.data', 'x.py'), 'mcp.call("Hidden", "t")\n');
        writeFileSync(join(dir, 'notes.txt'), 'mcp.call("Text", "t")\n');
        expect(appMcpServers(dir)).toEqual({
            servers: [
                'GitHub_Remote',
                'Jira',
                'Linear',
                'Notion',
                'Slack',
                'composio:gmail',
                'composio:slack',
            ],
            files: 2,
        });
        expect(appMcpServers(join(dir, 'missing'))).toEqual({ servers: [], files: 0 });
    });
});

describe.runIf(python)('zenera.mcp', () => {
    it('says where it works when the command has no token', async () => {
        const out = await outcome('mcp.servers()', {});
        expect(out.error).toBe('McpUnavailable');
        expect(out.message).toMatch(/chat's commands .* page's functions/);
    });

    it("calls the broker with the token and gives the tool's result whole", async () => {
        const big = 'x'.repeat(200_000);
        const b = await broker({
            servers: [200, { servers: [{ server: 'github', tools: 3 }] }],
            call: [
                200,
                {
                    isError: false,
                    content: [{ type: 'text', text: JSON.stringify({ login: 'ann', big }) }],
                },
            ],
            describe: [200, { name: 'get_me', description: 'd', inputSchema: {} }],
            search: [
                200,
                {
                    results: [
                        {
                            query: 'who am i',
                            servers: [
                                {
                                    server: 'github',
                                    totalAllowedTools: 3,
                                    tools: [{ name: 'get_me' }],
                                    hasMoreCandidates: true,
                                },
                            ],
                            hasMoreCandidates: true,
                            hasMoreServers: false,
                            nextOffset: 3,
                        },
                    ],
                },
            ],
            triggers: [
                200,
                { server: 'composio:gmail', triggers: [{ trigger: 'NEW', title: 'New' }] },
            ],
        });
        const env = { ZEN_MCP_BROKER_URL: b.url, ZEN_MCP_SCRIPT_TOKEN: TOKEN };
        expect((await outcome('mcp.servers()', env)).ok).toEqual([{ server: 'github', tools: 3 }]);
        const me = await outcome('mcp.call("github", "get_me").json()', env);
        expect(me.ok.login).toBe('ann');
        expect(me.ok.big).toHaveLength(200_000);
        await outcome('mcp.describe("github", "get_me")', env);
        const found = await outcome('mcp.search("who am i", server="github", limit=3)', env);
        expect(found.ok.results[0].servers[0].tools).toEqual([{ name: 'get_me' }]);
        expect(found.ok.results[0].nextOffset).toBe(3);
        await outcome('mcp.search(["send an email"], backend="composio", offset=3)', env);
        await outcome('mcp.servers(query="find news", limit=2, offset=4)', env);
        expect((await outcome('mcp.triggers("composio:gmail")', env)).ok).toEqual([
            { trigger: 'NEW', title: 'New' },
        ]);
        await outcome('mcp.triggers("composio:gmail", "NEW")', env);
        expect(b.seen.map((s) => s.op)).toEqual([
            'servers',
            'call',
            'describe',
            'search',
            'search',
            'servers',
            'triggers',
            'triggers',
        ]);
        expect(b.seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);
        expect(b.seen[1].body).toEqual({ server: 'github', tool: 'get_me', arguments: {} });
        expect(b.seen[3].body).toEqual({ queries: ['who am i'], server: 'github', limit: 3 });
        expect(b.seen[4].body).toEqual({
            queries: ['send an email'],
            backend: 'composio',
            offset: 3,
        });
        expect(b.seen[5].body).toEqual({ query: 'find news', limit: 2, offset: 4 });
        expect(b.seen[6].body).toEqual({ server: 'composio:gmail' });
        expect(b.seen[7].body).toEqual({ server: 'composio:gmail', trigger: 'NEW' });
    });

    it('does not expose categories or accept removed category filters', async () => {
        const absent = await py('from zenera import mcp\nassert not hasattr(mcp, "categories")');
        expect(absent.status).toBe(0);
        for (const expression of [
            'mcp.servers(category="Research")',
            'mcp.search("news", category="Research")',
        ]) {
            const result = await py(`from zenera import mcp\n${expression}`);
            expect(result.status).not.toBe(0);
            expect(result.stderr).toMatch(/TypeError: .*unexpected keyword argument 'category'/);
        }
    });

    it('raises for a service not connected, a tool error, and what the broker refuses', async () => {
        const b = await broker({
            call: [200, { auth_required: true, server: 'github', connect_url: 'https://z/c/1' }],
            tools: [403, { error: 'github is not enabled for this project' }],
            servers: [401, { error: 'no valid MCP run token' }],
            search: [429, { error: 'over 200 calls' }],
            describe: [503, { error: 'ask the owner to connect github' }],
        });
        const env = { ZEN_MCP_BROKER_URL: b.url, ZEN_MCP_SCRIPT_TOKEN: TOKEN };
        expect(await outcome('mcp.call("github", "get_me")', env)).toMatchObject({
            error: 'McpAuthRequired',
            server: 'github',
            connect_url: 'https://z/c/1',
        });
        expect(await outcome('mcp.tools("github")', env)).toMatchObject({
            error: 'McpError',
            status: 403,
            message: 'github is not enabled for this project',
        });
        expect(await outcome('mcp.servers()', env)).toMatchObject({
            error: 'McpUnavailable',
            status: 401,
        });
        expect(await outcome('mcp.describe("github", "x")', env)).toMatchObject({
            error: 'McpUnavailable',
            status: 503,
            message: 'ask the owner to connect github',
        });
        expect(await outcome('mcp.search("x")', env)).toMatchObject({
            error: 'McpError',
            status: 429,
            message: expect.stringContaining('too many MCP calls'),
        });
    });

    it('raises McpToolError for an error result unless check=False', async () => {
        const b = await broker({
            call: [200, { isError: true, content: [{ type: 'text', text: 'Not Found' }] }],
        });
        const env = { ZEN_MCP_BROKER_URL: b.url, ZEN_MCP_SCRIPT_TOKEN: TOKEN };
        expect(await outcome('mcp.call("github", "get_issue", {"n": 1})', env)).toMatchObject({
            error: 'McpToolError',
            message: 'github.get_issue failed: Not Found',
        });
        expect(
            (await outcome('mcp.call("github", "get_issue", check=False).is_error', env)).ok,
        ).toBe(true);
    });

    it('is unavailable, not hanging, when the broker cannot be reached', async () => {
        const out = await outcome('mcp.servers()', {
            ZEN_MCP_BROKER_URL: 'http://127.0.0.1:9',
            ZEN_MCP_SCRIPT_TOKEN: TOKEN,
        });
        expect(out.error).toBe('McpUnavailable');
    });

    it('answers a page 428 to connect, and 503 where MCP is unavailable', async () => {
        const dir = tmp();
        mkdirSync(join(dir, 'api'));
        writeFileSync(
            join(dir, 'api', 'gh.api.py'),
            'from zenera import mcp\n\ndef me():\n    return mcp.call("github", "get_me").json()\n',
        );
        const b = await broker({
            call: [200, { auth_required: true, server: 'github', connect_url: 'https://z/c/1' }],
        });
        const req = JSON.stringify({ method: 'POST', path: '/me', body: '{}' });
        const serve = (env: Record<string, string>) =>
            py('', env, ['-m', 'zenera.api', '--serve', 'gh.api.py'], req, join(dir, 'api'));
        const asked = await serve({ ZEN_MCP_BROKER_URL: b.url, ZEN_MCP_SCRIPT_TOKEN: TOKEN });
        expect(JSON.parse(asked.stdout)).toMatchObject({
            status: 428,
            body: { auth_required: true, server: 'github', connect_url: 'https://z/c/1' },
        });
        const none = await serve({});
        expect(JSON.parse(none.stdout)).toMatchObject({
            status: 503,
            body: { mcp_unavailable: true },
        });
    });
});
