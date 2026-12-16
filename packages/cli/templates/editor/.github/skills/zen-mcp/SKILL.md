---
name: zen-mcp
description: 'MCP servers (GitHub, Linear, Notion, ...) in a Zenera project - the `mcp:*` tool group (`mcp_search`, `mcp_servers`, `mcp_tools`, `mcp_describe`, `mcp_triggers`, `mcp_call`) that Zenera provides, the services' events an agent can wait for (`mcp_triggers` with the `wait` tool), where those tools work and where they only refuse, how to grant them in `agents.yaml`, the house rules `agents/mcp-instructions.md` and `agents/mcp-memory-instructions.md` that reach every agent granted the group, per-workflow skills in `agents/skills`, how an agent discovers, searches and calls a tool, the connect-your-account pause, result limits, and caching tool routes in memory. Load before adding, reviewing or debugging `mcp:*` or any `mcp_*` tool in a project, or a skill or prompt that tells an agent to use an external service through MCP, and whenever `mcp.uninstructed` or `mcp-memory.uninstructed` is reported.'
user-invocable: false
---

# MCP tools in a project

External services - GitHub, Linear, Notion, Slack, Gmail and the other MCP
servers an administrator has set up, from one or more backends (Bifrost,
Composio) - reach an agent as **six generic tools** in group `mcp`. A project
does not declare servers, URLs or credentials. It grants the group and teaches
its agents how to use it.

| Tool           | Arguments                                                                           | Returns                                                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp_search`   | `queries`; optional `server`/`servers`, `backend`, `method_type`, `limit`, `offset` | `{ results: [{ query, servers: [{ server, title, tools, totalAllowedTools, hasMoreCandidates }], hasMoreCandidates, hasMoreServers, nextOffset? }], unavailable? }` |
| `mcp_servers`  | optional `query`, `backend`, `limit`, `offset`                                      | `{ servers: [{ server, title, backend, description, tools, examples? }] }`: enabled providers, optionally ranked                                                    |
| `mcp_tools`    | `server`                                                                            | `{ tools: [{ name, description }] }`: one-line descriptions, every tool                                                                                             |
| `mcp_describe` | `server`, `tool`                                                                    | `{ name, description, inputSchema }`: full text and JSON schema                                                                                                     |
| `mcp_call`     | `server`, `tool`, `arguments`                                                       | `{ isError, content, structuredContent? }`, or a connect request                                                                                                    |

Servers are named `<backend>:<server>` (`bifrost:GitHub_Remote`,
`composio:gmail`). Discovery is task-first; there are no category filters.

Detail on each reply, the errors and the limits is in
[references/discovery.md](./references/discovery.md).

## 1. Where they come from, and who decides what is in them

- **The tools are Zenera's, not the project's.** Every project running in
  Zenera has them. Nothing goes in `agents.yaml` except the grant, and nothing
  goes in `.env`. How to use them reaches the agent as zen's own house rules,
  `agents/mcp-instructions.md` (and `agents/mcp-memory-instructions.md` with
  memory), which every scaffold carries and which `requires: [tools:mcp]`
  delivers only to agents granted the group.
- **Which servers exist** is up to the Zenera administrator. **Which of them this
  project may use**, and optionally which of their tools, is set by a project
  editor in the app under _Project settings → MCP servers_. You cannot see or
  change either from the project files. Ask the user which servers are enabled
  before naming one in a skill, or write the skill so it discovers them
  (`mcp_search` with a plain-words action, `mcp_servers(query="...")`) instead of assuming. Name a
  server in full, backend included: the same app can be enabled from two
  backends (`bifrost:GitHub_Remote`, `composio:github`) with different tools.
- **Each call acts as the signed-in user.** Most servers use per-user OAuth.
  The first call to a server the user has not connected **pauses the run**. The
  chat shows a Connect / Not now card, and the same call resumes with the result
  once the user connects, or fails with an error if they decline. With an older
  host, the result is `{ auth_required: true, connect_url, message }` instead,
  and the agent must give the user the link and stop. An agent never needs
  `current_user` to use MCP: identity travels with the run.

## 2. Where they work, and where they only refuse

| Run                                                  | MCP                                                                        |
| ---------------------------------------------------- | -------------------------------------------------------------------------- |
| A chat in the Zenera app; the editor's Test tab      | Works, as the signed-in user                                               |
| `zen run`, `zen meta`, batches, datasets, gym, a job | Tools are present; every call returns _"MCP is not available in this run"_ |
| Code in the sandbox (`run_command`, a skill script)  | Never: the sandbox has no access to the services                           |

Consequences you must design for:

- **You cannot exercise MCP from the terminal.** Check behaviour in the Test
  tab. A dataset case or rubric that depends on an MCP result fails for
  reasons unrelated to the change you are testing.
- **A script cannot fetch from a service.** The agent calls `mcp_call`, then
  writes what it needs into `/workspace` with the file tools, and the script
  reads it from there.
- **Outside Zenera, `mcp:*` does not exist.** There, `zen check` and `zen run`
  fail with `unknown tool "mcp:*"`. That is the environment, not the project:
  do not remove the grant. Check the project in Zenera instead.

## 3. What a project with `mcp:*` needs

`zen check` reports the house rules missing (`mcp.uninstructed`,
`mcp-memory.uninstructed`) or edited (`rules.stale`). It does not report the
rest of this list.

1. **Grant the group only to the agents that act on external services.** Use
   `tools: [mcp:*, ...]`. Grant the group, not a hand-picked subset, because the
   tools are one procedure and an agent missing `mcp_describe` guesses
   arguments. A router or a summariser does not get it.
2. **Keep zen's house rules.** `agents/mcp-instructions.md` is the only thing
   that teaches a running agent the discover → describe → call order, how to
   choose a tool, the connect pause and truncation; with memory,
   `agents/mcp-memory-instructions.md` adds the memory rules. Both are zen's
   copies: never edit them, and restore them with `zen check --fix`. They need
   no binding: the grant is what delivers them.
3. **One project skill per recurring workflow** that names the server, the tool
   route and the argument shape, for example `agents/skills/linear_triage/`.
   Name only servers the user has confirmed are enabled, and tell the agent to
   fall back to discovery when the named tool is refused. See
   [references/install.md §4](./references/install.md#4-workflow-skills).
4. **A prompt line saying when to reach for it.** For example: _"For anything
   about the user's issues, pull requests or tickets, use the MCP tools."_ A
   grant the prompt never mentions is used at the model's discretion.
5. **Project policy beside, not inside.** Which servers this project uses and
   what each is for goes in `agents/mcp-policy-instructions.md` with
   `requires: [tools:mcp]`; project-specific memory policy goes in
   `agents/memory-policy-instructions.md`. See
   [references/memory-cache.md](./references/memory-cache.md).
6. **No `mcp_*` in a skill's frontmatter `tools:`.** An agent-level grant of the
   same name wins and is never gated, so the line does nothing except mislead
   the next reader. Gate by binding the skill, not the tool.
7. **No credentials or connect URLs anywhere in the project.** Zenera gives each
   run its access. A connect URL belongs to one user's sign-in and expires.
8. **Jobs that start when something happens** ("when a new invoice email comes",
   "when the PR is merged") wait for the service's event instead of polling it:
   grant `wait:*` to the same agents, and in the workflow skill name the server,
   the trigger (`mcp_triggers` lists them) and its filter (a Gmail search, a repo
   and branch). Services without triggers (Bifrost ones) fall back to waiting
   for a time and checking. Load `zen-wait` (§7) for the rules.

A project scaffolded before these files existed has neither: `zen check --fix`
writes both. A project that installed the older `agents/skills/mcp_tools` skill
can delete it and its `allow`/`preload` entries once the house rules are there,
since the two say the same thing twice.

## 4. Review checklist

- [ ] `agents/mcp-instructions.md` is present and not `rules.stale`; with
      memory, so is `agents/mcp-memory-instructions.md`.
- [ ] No leftover `agents/skills/mcp_tools/` duplicating them.
- [ ] Workflow skills name servers the user confirmed. Each says what to do when
      the server or tool is refused, and none hard-codes an id that belongs to
      one user (a team, repo or workspace of theirs).
- [ ] No prompt, skill or dataset expects MCP to work in `zen run` or a batch.
- [ ] No sandbox script expected to call a service itself.
- [ ] With `memory:`, nothing tells the agent to commit tool results, user
      data or whole tool lists.
- [ ] `zen check` passes in Zenera; behaviour checked in the Test tab.

## 5. When it goes wrong

| Symptom                                                   | Cause and fix                                                                                             |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `unknown tool "mcp:*"` at load                            | Not a Zenera environment - §2. Not a project error                                                        |
| Every call: _"MCP is not available in this run"_          | A terminal, batch or job run. Use the chat or Test tab                                                    |
| `<server> is not enabled for this project (enabled: ...)` | Enable it in Project settings → MCP servers, or change the skill to a listed server                       |
| `<server>'s tool <tool> is not enabled for this project`  | The editor restricted that server's tools. Enable the tool or route around it                             |
| `mcp.uninstructed` / `mcp-memory.uninstructed`            | A house rules file is missing or empty. `zen check --fix`                                                 |
| Agent guesses arguments, call fails validation            | It skipped `mcp_describe`. Check `agents/mcp-instructions.md` is in its prompt (`zen check` lists it)     |
| Result ends with `truncated: true` and a `note`           | Over 60,000 characters. Ask for less: filters, fields, smaller pages - discovery.md §5                    |
| Run sits waiting after a call                             | The user has not connected the service. The card is in the chat; nothing to fix in the project            |
| Agent pastes a link and stops                             | Older host without pause support: `auth_required` + `connect_url`. Correct behaviour                      |
| Agent polls a service in a loop to notice something new   | Use its events: `wait` with `events` (needs `wait:*`) - §3.8, zen-wait §7                                 |
| Agent re-lists every server's tools every turn            | It skips `mcp_search`, or no workflow skill for the job, or with memory, routes are not committed         |
| Search finds another service's near matches               | Search within a chosen `server`, continue with `nextOffset` as `offset`, or rephrase; check `unavailable` |
| Agent acts on a recalled route that no longer exists      | Memory was trusted over the server. The house rules say to re-describe on any refusal - memory-cache.md   |

## References

| File                                                       | Read when                                                                        |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [references/install.md](./references/install.md)           | Adding MCP to a project: `tools:`, house rules, policy file, workflow skills     |
| [references/discovery.md](./references/discovery.md)       | How a run finds servers and tools, searches, calls, and reads replies and errors |
| [references/memory-cache.md](./references/memory-cache.md) | The project has `memory:`, or an agent re-discovers the same tools every run     |
