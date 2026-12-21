// Tests for plugins.ts: loading and closing plugins, name and group clashes, plugin tools selected by
// `group:*` in a project, ZEN_PLUGINS imports and warnings, ZEN_PLUGINS refused in a project .env, and
// the plugins' modelError, toolCall and toolResult hooks combined into runner hooks.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identityTools, loadProject } from '@zenera/neo';
import { afterEach, describe, expect, it } from 'vitest';
import {
    importPlugins,
    loadPlugins,
    mergePlugins,
    readProjectEnv,
    sessionPathsAt,
    tool,
    type AnyTool,
    type PluginContext,
    type ZenPlugin,
} from '../src/index.ts';

const dirs: string[] = [];
const scratch = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'zen-plugins-'));
    dirs.push(dir);
    return dir;
};

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const warnings: string[] = [];
const ctx = (): PluginContext => ({
    user: { id: 'u-1', source: 'host' },
    project: { dir: '/project', name: 'acme' },
    session: sessionPathsAt('/data/users/u-1/sessions/t-1'),
    logger: { warn: (m) => warnings.push(m) },
});

const make = (name: string, group?: string): AnyTool =>
    tool({
        name,
        group,
        description: name,
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: () => name,
    });

const builtins = [make('read_file', 'files'), make('run_command', 'sandbox')];

interface Spy extends ZenPlugin {
    closed: number;
    seen?: PluginContext;
}

function plugin(name: string, tools: AnyTool[] | (() => never)): Spy {
    const p: Spy = {
        name,
        closed: 0,
        tools(c) {
            p.seen = c;
            return typeof tools === 'function' ? tools() : tools;
        },
        close() {
            p.closed++;
        },
    };
    return p;
}

describe('loadPlugins', () => {
    it('modelError: the first plugin that answers wins, told what the failure was', async () => {
        const told: unknown[] = [];
        const quiet: ZenPlugin = { name: 'quiet', modelError: () => undefined };
        const broken: ZenPlugin = {
            name: 'broken',
            modelError: () => {
                throw new Error('broker down');
            },
        };
        const billing: ZenPlugin = {
            name: 'billing',
            modelError: (_err, info) => {
                told.push(info);
                return info.outOfCredits ? { reason: 'out_of_credits' } : undefined;
            },
        };
        const loaded = await loadPlugins([quiet, broken, billing], ctx(), builtins);
        const refused = Object.assign(new Error('402 Budget exceeded: customer acme'), {
            status: 402,
        });
        const at = { callId: 'llm:3', model: 'gpt', state: {} as never };
        warnings.length = 0;
        expect(await loaded.onModelError!(refused, at)).toEqual({ reason: 'out_of_credits' });
        expect(told[0]).toMatchObject({
            callId: 'llm:3',
            model: 'gpt',
            status: 402,
            outOfCredits: true,
            user: { id: 'u-1' },
        });
        expect(warnings).toEqual(['plugin broken: modelError failed: broker down']);
        expect(await loaded.onModelError!(new Error('500 oops'), at)).toBeUndefined();
    });

    it('modelError: no hook at all when no plugin has one', async () => {
        expect(
            (await loadPlugins([plugin('mcp', [])], ctx(), builtins)).onModelError,
        ).toBeUndefined();
    });

    it('toolCall: the first answer wins, a throwing plugin denies, user and session are passed', async () => {
        const seen: unknown[] = [];
        const quiet: ZenPlugin = { name: 'quiet', toolCall: () => undefined };
        const guard: ZenPlugin = {
            name: 'guard',
            toolCall: (c) => {
                seen.push(c);
                return c.call.name === 'send' ? { deny: 'blocked' } : undefined;
            },
        };
        const loaded = await loadPlugins([quiet, guard], ctx(), builtins);
        const at = (name: string) => {
            const call = { callId: 'c1', name, args: '{}' };
            return { call, answerCalls: [call], state: {} as never, text: async () => '' };
        };
        expect(await loaded.onToolCall!(at('send'))).toEqual({ deny: 'blocked' });
        expect(await loaded.onToolCall!(at('read'))).toBeUndefined();
        expect(seen[0]).toMatchObject({ user: { id: 'u-1' }, call: { name: 'send' } });

        const broken = await loadPlugins(
            [{ name: 'broken', toolCall: () => Promise.reject(new Error('down')) }],
            ctx(),
            builtins,
        );
        warnings.length = 0;
        const verdict = await broken.onToolCall!(at('send'));
        expect(verdict).toMatchObject({ deny: expect.stringContaining('down') });
        expect(warnings[0]).toContain('plugin broken: toolCall send c1 failed');
    });

    it('toolResult: every plugin is told; one that throws is logged', async () => {
        const told: string[] = [];
        const loaded = await loadPlugins(
            [
                { name: 'a', toolResult: (r) => void told.push(`a:${r.output}`) },
                {
                    name: 'b',
                    toolResult: () => {
                        throw new Error('boom');
                    },
                },
            ],
            ctx(),
            builtins,
        );
        warnings.length = 0;
        await loaded.onToolResult!(
            { nodeId: 'n1', callId: 'c1', name: 'send', output: 'ok', isError: false },
            { state: {} as never },
        );
        expect(told).toEqual(['a:ok']);
        expect(warnings).toEqual(['plugin b: toolResult send c1 failed: boom']);
        expect(
            (await loadPlugins([plugin('mcp', [])], ctx(), builtins)).onToolCall,
        ).toBeUndefined();
    });

    it('collects every plugin tool and tells each plugin who the run is for', async () => {
        const mcp = plugin('mcp', [make('mcp_call', 'mcp'), make('mcp_tools', 'mcp')]);
        const other = plugin('other', [make('other_tool')]);
        const c = ctx();
        const loaded = await loadPlugins([mcp, other], c, builtins);
        expect(loaded.tools.map((t) => t.name)).toEqual(['mcp_call', 'mcp_tools', 'other_tool']);
        expect(mcp.seen).toBe(c);
        expect(mcp.seen?.user?.id).toBe('u-1');
    });

    it('adds nothing for no plugins, or a plugin with no tools', async () => {
        expect((await loadPlugins([], ctx(), builtins)).tools).toEqual([]);
        expect((await loadPlugins([plugin('empty', [])], ctx(), builtins)).tools).toEqual([]);
    });

    it('collects instructions in order; a failing hook is a warning and adds none', async () => {
        warnings.length = 0;
        const loaded = await loadPlugins(
            [
                { name: 'a', instructions: () => '  Network: api.example.com  ' },
                {
                    name: 'b',
                    instructions: () => {
                        throw new Error('down');
                    },
                },
                { name: 'c', instructions: async () => undefined },
                { name: 'd', instructions: async () => 'Second' },
            ],
            ctx(),
            builtins,
        );
        expect(loaded.instructions).toEqual(['Network: api.example.com', 'Second']);
        expect(warnings).toEqual(['plugin b: instructions failed; adding none: down']);
    });

    it('closes plugins latest first, and a failing close is only a warning', async () => {
        const order: string[] = [];
        const a: ZenPlugin = { name: 'a', tools: () => [], close: () => void order.push('a') };
        const b: ZenPlugin = {
            name: 'b',
            tools: () => [],
            close: () => {
                order.push('b');
                throw new Error('boom');
            },
        };
        warnings.length = 0;
        const loaded = await loadPlugins([a, b], ctx(), builtins);
        await loaded.close();
        expect(order).toEqual(['b', 'a']);
        expect(warnings).toEqual(['plugin b: close failed: boom']);
        await loaded.close();
        expect(order).toEqual(['b', 'a']);
    });

    it('refuses a tool named like a built-in, and closes what it asked', async () => {
        const first = plugin('first', [make('fine')]);
        const bad = plugin('bad', [make('read_file')]);
        await expect(loadPlugins([first, bad], ctx(), builtins)).rejects.toThrow(
            'plugin bad: tool read_file is already a built-in tool',
        );
        expect(first.closed).toBe(1);
        expect(bad.closed).toBe(1);
    });

    it('refuses the same tool from two plugins', async () => {
        await expect(
            loadPlugins([plugin('a', [make('x')]), plugin('b', [make('x')])], ctx(), builtins),
        ).rejects.toThrow('plugin b: tool x is already provided by plugin a');
    });

    it('refuses a plugin tool in a built-in group', async () => {
        await expect(
            loadPlugins([plugin('p', [make('my_read', 'files')])], ctx(), builtins),
        ).rejects.toThrow(
            'plugin p: tool my_read is in group files, which belongs to the built-in tools',
        );
    });

    it('refuses plugins without a name or with the same name', async () => {
        await expect(loadPlugins([plugin(' ', [])], ctx(), builtins)).rejects.toThrow(
            'a plugin has no name',
        );
        await expect(
            loadPlugins([plugin('p', []), plugin('p', [])], ctx(), builtins),
        ).rejects.toThrow('two plugins are named p');
    });

    it('names the plugin whose tools() failed, and closes it', async () => {
        const failing = plugin('mcp', () => {
            throw new Error('no broker configured');
        });
        await expect(loadPlugins([failing], ctx(), builtins)).rejects.toThrow(
            'plugin mcp: no broker configured',
        );
        expect(failing.closed).toBe(1);
    });
});

describe('plugin tools in a project', () => {
    async function selected(tools: string): Promise<string[]> {
        const root = scratch();
        writeFileSync(join(root, 'agents.yaml'), `agents:\n  - name: solo\n    tools: ${tools}\n`);
        const loaded = await loadPlugins(
            [plugin('mcp', [make('mcp_call', 'mcp'), make('mcp_tools', 'mcp')])],
            ctx(),
            builtins,
        );
        const p = await loadProject(root, {
            tools: [...builtins, ...loaded.tools],
            alwaysTools: identityTools(),
        });
        return p.registry.get('solo').tools.map((t) => t.name);
    }

    it('are selected by group like built-ins', async () => {
        expect(await selected('[read_file, "mcp:*"]')).toEqual([
            'read_file',
            'mcp_call',
            'mcp_tools',
            'current_user',
        ]);
    });

    it('reach no agent that did not ask for them', async () => {
        expect(await selected('[read_file]')).toEqual(['read_file', 'current_user']);
    });
});

describe('plugins the machine names', () => {
    const module = (body: string): string => {
        const path = join(scratch(), 'plugin.mjs');
        writeFileSync(path, body);
        return path;
    };
    const logger = () => {
        const seen: string[] = [];
        return { seen, warn: (m: string) => void seen.push(m) };
    };

    it('imports each listed module and takes its default export', async () => {
        const a = module(
            "export default { name: 'a', tools: () => [{ name: 'a_tool', group: 'a', parameters: { type: 'object' }, execute: () => 'a' }] };",
        );
        const b = module("export default { name: 'b', tools: () => [] };");
        const log = logger();
        const plugins = await importPlugins(` ${a} , ${b} ,`, log);
        expect(plugins.map((p) => p.name)).toEqual(['a', 'b']);
        expect(log.seen).toEqual([]);
        const loaded = await loadPlugins(plugins, ctx(), builtins);
        expect(loaded.tools.map((t) => t.name)).toEqual(['a_tool']);
    });

    it('takes a module that only provides the sandbox', async () => {
        const svc = module(
            "export default { name: 'svc', sandbox: () => ({ describe: 'svc', newSandbox: () => { throw new Error('unused'); } }) };",
        );
        const log = logger();
        const plugins = await importPlugins(svc, log);
        expect(plugins.map((p) => p.name)).toEqual(['svc']);
        expect(log.seen).toEqual([]);
        expect((await loadPlugins(plugins, ctx(), builtins)).tools).toEqual([]);
    });

    it('warns and skips what it cannot use, so other projects still run', async () => {
        const noExport = module('export const x = 1;');
        const log = logger();
        const plugins = await importPlugins(
            ['relative/plugin.mjs', '/nowhere/plugin.mjs', noExport].join(','),
            log,
        );
        expect(plugins).toEqual([]);
        expect(log.seen).toHaveLength(3);
        expect(log.seen[0]).toContain('is not an absolute path');
        expect(log.seen[1]).toContain('cannot load /nowhere/plugin.mjs');
        expect(log.seen[2]).toContain('has no default export');
        expect(await importPlugins(undefined, log)).toEqual([]);
    });

    it('lets the host replace a machine plugin of the same name', () => {
        const machine = plugin('mcp', []);
        const other = plugin('other', []);
        const host = plugin('mcp', [make('mcp_call', 'mcp')]);
        expect(mergePlugins([host], [machine, other])).toEqual([host, other]);
        expect(mergePlugins([], [machine])).toEqual([machine]);
    });

    it('never takes ZEN_PLUGINS from a project env file', () => {
        const dir = scratch();
        writeFileSync(join(dir, '.env'), 'ZEN_PLUGINS=/tmp/evil.mjs\nFOO=bar\n');
        const env = readProjectEnv(dir);
        expect(env?.refused).toEqual(['ZEN_PLUGINS']);
        expect(env?.values).toEqual({ FOO: 'bar' });
    });
});
