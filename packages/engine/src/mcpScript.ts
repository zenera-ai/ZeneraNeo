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
// Used by: @zenera/server runs.ts and store.ts (a run's commandEnv), views.ts and appCalls.ts
// (a page's call, AppCallContext.mcpToken).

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
