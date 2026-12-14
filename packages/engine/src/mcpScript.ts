// MCP tools for code in the sandbox (`zenera.mcp`, runtime/python/zenera/mcp.py).
//
// A host that manages MCP (ZeneraLite's zenera-app) gives a run or a page's call a short-lived
// script token, in the MCP_SCRIPT_TOKEN_HEADER of the request it starts it with. Its commands get
// the token and the broker's URL as variables, and `zenera.mcp` calls the broker with them. Both
// names are the host's alone (`ZEN_MCP_*`, @zenera/neo isHostOnlyEnv): a project's `.env` cannot
// set them. No token, or no broker URL in this process: no variables, and `zenera.mcp` says MCP
// is unavailable here.
//
// Main functions:
//   mcpScriptEnv              - the variables for a token: {} when there is no token or broker
//   MCP_SCRIPT_TOKEN_HEADER   - the request header a host sends the token in
//   appMcpServers             - the MCP servers a page's Python names literally (`mcp.call("GitHub",
//                               ...)`), for a host offering them when the page is shared
// Used by: @zenera/server runs.ts and store.ts (a run's commandEnv), views.ts and appCalls.ts
// (a page's call, AppCallContext.mcpToken), appMcp.ts (GET /:tid/app-mcp).
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The request header a host sends a run's or a page call's script token in. */
export const MCP_SCRIPT_TOKEN_HEADER = 'x-zenera-mcp-script-token';

/** Where the broker is: set on the host's process (the pod), passed on to commands. */
export const MCP_BROKER_URL_ENV = 'ZEN_MCP_BROKER_URL';

/** The token a command's `zenera.mcp` calls the broker with. */
export const MCP_SCRIPT_TOKEN_ENV = 'ZEN_MCP_SCRIPT_TOKEN';

// A JWT: three base64url parts. Anything else is not passed into a command's environment.
const TOKEN = /^[\w-]+\.[\w-]+\.[\w-]+$/;

/**
 * The variables a command calls MCP tools with: the broker's URL (this process's
 * ZEN_MCP_BROKER_URL unless given) and the token. Nothing when either is missing or the token is
 * not one.
 */
export function mcpScriptEnv(
    token: string | null | undefined,
    brokerUrl: string | undefined = process.env[MCP_BROKER_URL_ENV],
): Record<string, string> {
    const url = brokerUrl?.trim();
    const t = token?.trim();
    if (!url || !t || t.length > 8192 || !TOKEN.test(t)) return {};
    return { [MCP_BROKER_URL_ENV]: url, [MCP_SCRIPT_TOKEN_ENV]: t };
}

// `mcp.call("GitHub", ...)`, `mcp.tools('Linear')`, `mcp.describe(server="X", ...)`.
const NAMED =
    /\bmcp\s*\.\s*(?:call|tools|describe)\s*\(\s*(?:server\s*=\s*)?(['"])([^'"\n]{1,100})\1/g;
// `mcp.search(..., server="X")`.
const SEARCHED = /\bmcp\s*\.\s*search\s*\([^)]*?\bserver\s*=\s*(['"])([^'"\n]{1,100})\1/g;
// `mcp.search(..., servers=["X", 'Y'])`: each literal in the list.
const SEARCHED_MANY = /\bmcp\s*\.\s*search\s*\([^)]*?\bservers\s*=\s*\[([^\]]{0,2000})\]/g;
const LITERAL = /(['"])([^'"\n]{1,100})\1/g;

const SCAN_MAX_FILES = 300;
const SCAN_MAX_BYTES = 1024 * 1024;
const SCAN_MAX_DEPTH = 6;

/**
 * The MCP servers the Python files under `dir` (a page's folder: its `*.api.py` and their
 * helpers) name literally in `zenera.mcp` calls, sorted; `files`: how many were read. Hidden
 * folders, `.data`, `node_modules` and symlinks are skipped; at most SCAN_MAX_FILES files.
 * A name built at run time is not found: the page offers only what its code writes out.
 */
export function appMcpServers(dir: string): { servers: string[]; files: number } {
    const found = new Set<string>();
    let files = 0;
    const walk = (at: string, depth: number) => {
        if (depth > SCAN_MAX_DEPTH || files >= SCAN_MAX_FILES) return;
        let names: string[];
        try {
            names = readdirSync(at);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
            throw err;
        }
        for (const name of names.sort()) {
            if (files >= SCAN_MAX_FILES) return;
            if (name.startsWith('.') || name === 'node_modules' || name === '__pycache__') continue;
            const path = join(at, name);
            const st = lstatSync(path);
            if (st.isDirectory()) walk(path, depth + 1);
            else if (st.isFile() && name.endsWith('.py') && st.size <= SCAN_MAX_BYTES) {
                files++;
                const text = readFileSync(path, 'utf8');
                for (const re of [NAMED, SEARCHED]) {
                    for (const m of text.matchAll(re)) found.add(m[2].trim());
                }
                for (const m of text.matchAll(SEARCHED_MANY)) {
                    for (const l of m[1].matchAll(LITERAL)) found.add(l[2].trim());
                }
            }
        }
    };
    walk(dir, 0);
    return { servers: [...found].filter(Boolean).sort(), files };
}
