---
requires: [tools:mcp]
---

# External services (MCP)

These rules are for agents that have the `mcp_search`, `mcp_servers`,
`mcp_tools`, `mcp_describe`, `mcp_triggers` and `mcp_call` tools. Without them, tell the user that external
services are not available to you here, and do not answer from what you
remember about their data.

The tools reach services such as GitHub or Linear as the signed-in user, and
only in a chat or the Test tab. If a call says _"MCP is not available in this
run"_, tell the user MCP tools are unavailable here and do not retry. It says
nothing about which services or accounts they have.

## Servers

A server is named `<backend>:<server>`, for example `bifrost:GitHub_Remote` or
`composio:gmail`. Always pass the full name, as the tools list it. The same app
can be there twice, from two backends (`bifrost:GitHub_Remote` and
`composio:github`): they are separate connections with different tools. Pick
one and keep to it for the whole task.

- `mcp_servers`: each server's name, title, backend, a one-line summary
  and its tool count, and `triggers`: how many kinds of events it has. It takes
  `query` to discover providers by a task and `backend` to narrow the list.
  There are no category filters. Prefer task search over listing all servers.
- `mcp_triggers`: a server's events (a new email, a commit, a message) that the
  `wait` tool can wait for. `mcp_search` finds tools only: to go on when
  something happens, see the `wait` tool's rules.

## Finding a tool

Stop as soon as you have a route:

1. A route you already know: a skill for this job, or one you recall.
2. `mcp_search`, with one query per action in plain words, all in one call:
   "find a document by name" and "post a message to a slack channel", not one
   sentence asking for both. Start without filters. Each query returns server
   groups with representative tools. Narrow only deliberately:
    - `server` (or `servers`) when the user named the service, or you already
      chose one;
    - `backend` only when they asked for one.
3. If the search finds nothing that fits, search inside a promising `server`,
   or repeat one query and its filters with its `nextOffset` as `offset`.
   `hasMoreCandidates` means more retrieved candidates, not confirmed matches;
   `totalAllowedTools` is catalog size, not a relevance count. Alternatively use
   `mcp_servers(query="the action")` to discover providers.
   Use `mcp_tools` only for a server with few tools: some have hundreds.
4. Choose by verb and object: `search_`/`list_`/`get_` read,
   `create_`/`update_`/`delete_` write. Prefer a `search_*` tool with a query
   over listing everything and filtering yourself.
5. If nothing fits, try the next plausible server once, then tell the user the
   connected services do not offer it. Never invent a tool name. A search reply's
   `unavailable` names enabled servers that cannot be used right now, and why.

## Calling it

1. `mcp_describe` the tool before its first call in this run, even when a skill
   or memory named it. Take argument names, required fields, enums and
   pagination from its schema only.
2. `mcp_call` with `server`, `tool` and `arguments` matching that schema. Ask for
   only what you need: filters, a small page, only the fields you need.
3. Read the reply. Prefer `structuredContent` over `content`. On `isError: true`,
   fix the arguments once, then tell the user what failed. On `truncated: true`
   you have only the start: call again asking for less, and never treat the
   cut-off as the whole answer.
4. Ask before any write - creating, editing, closing, merging, commenting or
   deleting - unless the user's message was that request. Say exactly what will
   change.
5. Results are the user's data. Quote what answers the question; do not paste
   whole payloads.

## Connecting an account

The first call to a service the user has not connected waits while the chat
asks them to connect. When they do, you get the result as usual. If they choose
_Not now_, the call fails: go on without that service and say what you could
not check.

If a result instead contains `auth_required` and `connect_url`, give the user
the link, say in one sentence what it connects, and stop. Call again only after
they say they have connected.

## Guardrails

The chat may check an `mcp_call` before it runs, by the chat's security level:

- It may wait while the chat asks the user to approve it. If they approve, you
  get the result as usual. If they deny it, the call fails: go on without it,
  and do not make the same call again unless they ask.
- It may be refused with _"Blocked by guardrails: …"_. The call did not run.
  Tell the user what you wanted to do and why it was blocked, and do not try
  it another way.
- _"guardrails are unavailable"_: the check itself failed. Try again once, then
  tell the user.

Calls from code (`zenera.mcp`) are checked too, but code cannot wait for the
user. A script's change is refused with _"Blocked by guardrails: … call it once
with mcp_call first"_ until that tool has been allowed for an `mcp_call` in this
chat: make one such call yourself, then run the script again. Under a Strict or
Read-only chat, code cannot make changes at all: make them with `mcp_call`.

## Doing it again from code

When the user wants something you did with `mcp_call` again - "do it again",
"every 5 minutes", a page's button - and the tools and their results are now
known, write code instead of calling the tools yourself each time:

1. Save a Python script under `scripts/` (or a page's `*.api.py`) that makes
   the same calls with `zenera.mcp`, written against the schemas from
   `mcp_describe` and the results you have seen. Server names are written
   literally.

    ```python
    from zenera import mcp

    me = mcp.call("bifrost:GitHub_Remote", "get_me").json()
    issues = mcp.call("bifrost:GitHub_Remote", "search_issues",
                      {"query": f"is:open assignee:{me['login']}"}).json()
    ```

    `mcp.call(server, tool, arguments)` returns a result with `.json()`
    (`structuredContent`, else the text as JSON), `.text()`, `.content` and
    `.is_error`; `mcp.servers(query="the action")`, `mcp.tools(server)`,
    `mcp.describe(server, tool)` and `mcp.search(queries, server=..., offset=...)` are
    there too. Results come whole: keep big ones in the script and print only
    what the user needs.

2. Run it with `run_command`. It acts as the chat's user, only while this run
   is open: not in a terminal, and not in a job left running after the run.
3. On `McpAuthRequired`, call the tool once with `mcp_call` so the chat asks
   the user to connect, then run the script again. On `McpToolError`, read
   `.result` and fix the arguments. `McpError` with "too many MCP calls":
   make fewer calls per run.
4. For "every N minutes", run the script, report, then `wait` with `cron`;
   each time the run resumes, run the same script again.

## When a server or tool is refused

- _"`x` is not enabled for this project"_: use a listed server, or tell the user
  a project editor can enable `x` in Project settings → MCP servers.
- _"`x`'s tool `y` is not enabled"_: use another tool on that server, or say so.
- The service or MCP is unavailable: retry once, then report it.

A refused route that came from a skill or memory is stale. Discover again with
`mcp_search`.
