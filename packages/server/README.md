<div align="center">
  <img
    src="https://raw.githubusercontent.com/zenera-ai/ZeneraNeo/main/docs/imgs/zenera-logo-with-media-queries.svg"
    alt="Zenera"
    width="24"
  />
  <div>Powered By Zenera</div>
  <br>
  <img
    src="https://raw.githubusercontent.com/zenera-ai/ZeneraNeo/main/docs/imgs/banner-server-with-media-queries.svg"
    alt="ZENERA SERVER"
    width="918"
  />

[![npm](https://img.shields.io/npm/v/@zenera/server.svg)](https://www.npmjs.com/package/@zenera/server)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/zenera-ai/ZeneraNeo/blob/main/LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-brightgreen.svg)](https://nodejs.org)

[Quickstart](#quickstart) · [Secure setup](#secure-setup) · [Commands](#commands) · [Options](#common-options) · [HTTP API](#http-api)

</div>

# `@zenera/server`

Serve a ZeneraNeo project's chats over HTTP. Each user has private sessions and
memory; agent commands run in Podman sandboxes, or under bwrap in an agent container.
Requires Node.js 24+ and the [Zenera CLI](../cli/README.md).

## Quickstart

For local testing, run the server in the configured project's agent container:

```sh
zen server start --insecure --container --user andrey
```

Open the printed HTTP `/chat` link to list sessions, send messages, follow active
runs, cancel them, or delete a session. `--user` selects the development JWT's
subject, not a server-wide user. The default is `local`.

**Insecure mode is for local testing only:** anyone who can reach the server can
impersonate any user. API requests still need a JWT, but signatures are not checked.
The test page is available only in this mode. Its token stays in memory; after a
reload, reopen the printed link or enter a development token again.

To show full image build logs:

```sh
zen server start --insecure --container --user andrey --verbose
```

Podman builds and caches the image. Default build output shows a spinner, elapsed
time, and the latest line; warnings remain visible. Use `--rebuild` to rebuild.
Press Ctrl+C to stop gracefully and save active runs.

To run the server directly on the host instead, omit `--container`:

```sh
zen server start --insecure --user andrey
```

## Secure setup

A trusted caller, usually Zenera-app, authenticates users, checks project access,
and signs a short-lived JWT for each runtime request. The runtime holds **only
the public key**.

For a standalone caller, generate an Ed25519 pair outside the project directory:

```sh
zen server keygen --out "$HOME/runtime-auth"
zen server start --jwt-public-key "$HOME/runtime-auth.public.pem"
```

`keygen` creates `<prefix>.private.pem` (PKCS#8, owner-only `0600` permissions)
and `<prefix>.public.pem` (SPKI). The parent directory must already exist.
Existing files are never overwritten; a failed write removes newly created files.
Keep the private key with the trusted caller, out of source control and runtime
containers. Zenera-app already manages its own signing identity; it does not need
this command.

Generating keys does **not** sign requests. Secure callers send an
`Authorization: Bearer <jwt>` header containing an EdDSA-signed token with:

- `iss` / `aud`: defaults `zenera-app` / `zenera-runtime`.
- `sub`: the authenticated user; `prj`: this server's project ID.
- `req`: the exact `"<METHOD> <path-and-query>"` of the request.
- `iat` / `exp`: issue time and expiry; maximum age 2 minutes, 30 seconds clock tolerance.

Use HTTPS at the ingress or a protected internal connection. A token cannot
authorize a different endpoint, but can be replayed for the same request until
it expires. The server does not perform user login or project-membership checks.

## Commands

| Command                            | Use                                                             |
| ---------------------------------- | --------------------------------------------------------------- |
| `zen server start`                 | Start a project's runtime.                                      |
| `zen server check`                 | Check whether it can start in the current environment.          |
| `zen server status`                | Inspect a running runtime; use `--token <jwt>` for secure mode. |
| `zen server keygen --out <prefix>` | Generate private/public signing keys.                           |
| `zen server token --user <id>`     | Print an **unsigned** development JWT for insecure mode.        |
| `zen server build`                 | Build (and push) a release image; see below.                    |

Test an API without the browser:

```sh
TOKEN=$(zen server token --user ann)
curl http://127.0.0.1:3000/api/sessions \
  -H "Authorization: Bearer $TOKEN"
```

`token` also accepts `--email`, `--role`, `--name`, and `--thread`. It neither
creates an account nor signs a secure token.

## Common options

| Option                            | Use / default                                                          |
| --------------------------------- | ---------------------------------------------------------------------- |
| `--project <name-or-dir>`         | Select a project; otherwise use the current project.                   |
| `--port <n>` / `--host <addr>`    | `3000` / `127.0.0.1`. Insecure mode is loopback-only.                  |
| `--root <dir>`                    | Persistent user state; `~/.zenera/neo/servers/<project>` on the host.  |
| `--memory-seed <dir>`             | Initial memory for new users; defaults to project memory.              |
| `--no-memory-seed`                | Start new users with empty memory.                                     |
| `--jwt-public-key <file>`         | Public PEM for secure mode; alternatively `ZEN_SERVER_JWT_PUBLIC_KEY`. |
| `--jwt-issuer` / `--jwt-audience` | Override the expected signer / audience.                               |
| `--container`                     | Run the server in the project image; commands use bwrap.               |
| `--verbose` / `--rebuild`         | Full container build logs / rebuild images.                            |
| `--debug`                         | Enable run, trace, and memory inspection routes.                       |

Run `zen server --help` for all options. Sessions and memory live under
`<root>/users/<user>/`; memory is private per user and shared across their sessions.
New users receive the memory seed captured at startup. Existing user memory is
never replaced by a restart.

Model credentials come from `zen key`, the environment, and the project's `.env`.
Container mode forwards provider settings, including Vertex and Bifrost, and
credential files. The gateway must be reachable from the container; host
`localhost` is not container `localhost`.
Set `sandbox.keys: false` to withhold credentials from agent-written commands,
while allowing the engine to use them for model calls.

## Release images

`zen server build` bakes a project into an immutable image for Kubernetes and
prints its digest (or the local tag when not pushed):

```sh
zen server build --project p1 --release r42 \
  --push registry.local:5000/agent-p1:r42 [--authfile auth.json] [--insecure-registry]
```

The image is the agent image plus the project at `/project`, its memory seed at
`/seed` (`--memory-seed <dir>` / `--no-memory-seed`), `ZEN_RELEASE` and
`ZEN_PROJECT_ID`. The release id defaults to `r-<content hash>`; `--json` prints
`{release, image, agentImage, base, built, ref, digest}`.

Never baked in: `.env*` (except `.env.example`), `sessions/`, `.git`,
`node_modules`, `.tmp/`, or the live memory directory. Deployment settings (JWT public key, MCP
plugin, Bifrost URL/key, storage) are passed at deploy time via environment
variables or a ConfigMap. Use `--add <src>:<dest>` (repeatable) to add large
content such as plugins, e.g. `--add ./plugins:/opt/zenera/plugins`.

## Many servers per project

Several servers can serve one project when users' data lives in a store rather
than on one disk. Name a store module with `ZEN_STATE_STORE` (ZeneraLite ships an
S3 store as `state.mjs`). The server then:

- loads a user's data before their first request, and a chat's files when it is opened;
- saves them after every run, after deletions, every `ZEN_STATE_CHECKPOINT_SECONDS`
  (300) while runs go on, when released, and on shutdown;
- refuses a token whose `gen` (lease generation) is older than the one it holds,
  and drops its copy when the store reports that a newer lease saved the user.

The host manages users through `/api/admin` with tokens for its own subject
(`ZEN_SERVER_SYSTEM_SUBJECT`, default `zenera-app`):

| Route                                 | Use                                                       |
| ------------------------------------- | --------------------------------------------------------- |
| `GET /api/admin/users[?usage=1]`      | Users here: lease, runs, unsaved changes, disk use.       |
| `POST /api/admin/users/:sub/release`  | Save and let go of one user; `409 busy` while runs go on. |
| `POST /api/admin/drain[?timeout=600]` | No new users or runs; release each one as their runs end. |
| `POST /api/admin/drain?wait=0`        | The same, answering at once; `/users` shows who is left.  |
| `POST /api/admin/undrain`             | Take new users and runs again.                            |

Soft limits for many users per pod:

| Variable                   | Limit                                                      |
| -------------------------- | ---------------------------------------------------------- |
| `ZEN_RUNTIME_USER_DISK_MB` | Per-user disk; over it, no new runs and running ones stop. |
| `ZEN_RUNTIME_NICE`         | Lower CPU priority for commands (default 10).              |
| `ZEN_RUNTIME_MAX_FILE_MB`  | Largest file a command may write.                          |
| `ZEN_RUNTIME_TMP_MB`       | Size of each command's `/tmp` (it uses memory).            |

On SIGTERM a server with `ZEN_SERVER_STOP_GRACE_SECONDS` set (default 0) first
drains: it takes no new users or runs (503 + `Retry-After`) and lets the runs going
finish for up to that long, then interrupts the rest and saves everyone. Give the
pod a termination grace period longer than it, to leave time to save.

These are soft. Hard limits come from the pod: CPU, memory, and a fixed-size
volume for `/state`.

### Indexing saved chats

A host that searches its users' chats reads the copies the store saved, never a
running server (pods may be asleep). `readSessionForIndex(files, { want })` turns
one chat's files into plain text, versioned by `SESSION_INDEX_VERSION`, so the host
never parses the layout itself:

- `meta`: title, created, last run, last failure;
- `runs`: per run log, its status (`finished`, `waiting` on an interrupt,
  `cancelled`, `failed`, `open`) and the user's and main agent's messages, each
  with the time it was written (`at`; logs from before events were stamped have none);
- `pages`: each workspace HTML page's title, description, `og:image` and visible text;
- `files`: every workspace file, by the agent's path (`/workspace/...`);
- `problems`: files that could not be read; the rest is still returned.

`files` lists and reads the chat folder's files by relative path:
`sessionFilesAt(dir)` on this disk, or the host's own reader over a store's copy.
`want(path)` skips files the host has indexed already, such as unchanged runs.

## HTTP API

Session routes operate only on the JWT subject's own sessions.

| Route                                          | Use                                             |
| ---------------------------------------------- | ----------------------------------------------- |
| `GET /healthz`                                 | Public health probe.                            |
| `GET /chat`                                    | Public test page, insecure mode only.           |
| `GET /api/status` / `GET /api/activity`        | Runtime status / active runs.                   |
| `GET /api/sessions` / `GET /api/sessions/:tid` | List sessions / load history.                   |
| `POST /api/sessions/:tid/runs`                 | Start a turn, streaming AG-UI events over SSE.  |
| `GET /api/sessions/:tid/runs/:runId/events`    | Follow or replay a run.                         |
| `GET /api/sessions/:tid/runs/:runId/status`    | A run's state, by its record (run.status.v1).   |
| `POST /api/sessions/:tid/runs/:runId/cancel`   | Cancel a run.                                   |
| `POST /api/sessions/:tid/seen`                 | The user saw the last failure: list unmarks it. |
| `DELETE /api/sessions/:tid`                    | Delete a session and its files.                 |
| `POST /api/sessions/:tid/uploads?name=&type=`  | Stage one file for the next message.            |
| `DELETE /api/sessions/:tid/uploads/:id`        | Take a staged file off before sending.          |
| `GET /api/sessions/:tid/files?path=`           | A file the chat names, for links and images.    |
| `GET /v/<token>/<path>`                        | `insecure` only: a page and the files it loads. |

Runs continue after a client disconnects and can be followed again. Defaults:
4 concurrent runs total, 2 per user (`ZEN_RUNTIME_MAX_RUNS`,
`ZEN_RUNTIME_MAX_USER_RUNS`).

### Each run's own gateway key

By default runs reach models as `zen run` does, through `BIFROST_BASE_URL` with
the key in the environment (`BIFROST_API_KEY`). A host that bills each user for
their own runs sets `ZEN_GATEWAY_KEY=run`: every run then reaches the gateway
with the token its caller sent (`x-zenera-mcp-token`) as its key, and a gateway
in front (ZeneraLite's LLM proxy) swaps it for the user's own. In that mode:

- a run sent without a token is refused, 401;
- `BIFROST_API_KEY` is never used, for the run, its sub-agents, its compaction
  or its memory's embeddings;
- commands and page calls get neither the gateway's url nor a key;
- a memory recall outside a run ranks by term overlap, having no key to embed
  the query with.

`ZEN_GATEWAY_KEY=run` needs `BIFROST_BASE_URL` in the server's own environment,
which a project's `.env` does not override; `ZEN_GATEWAY_KEY` itself is the
host's alone, and a `.env` that sets it is ignored.

### A model provider that keeps failing

A model call that fails for a reason that may pass (a 5xx, a dropped
connection, a 429) is made again for up to 15 minutes. Before each wait the run
sends a `CUSTOM` event `zenera.retry`, `{ attempt, error, status?, retryAt,
model }`, and `{ recovered: true, attempts }` once the provider answered; a
client shows it until the answer starts. Cancelling the run stops the wait.

A stream that breaks after part of the answer went out is made again from the
start, under the same policy and window. First the run sends a `CUSTOM`
event `zenera.discard`, `{ messageIds, toolCallIds, subagentRunId? }`, naming the
messages and tool calls that stream opened, which a client removes. The
`zenera.retry` that follows has `restart: true`. Nothing of the broken stream
reached the session state, and the run log leaves it out once compacted.

If it is still failing then, the run ends with `RUN_ERROR` code
`model_unavailable`, and nothing is lost: `POST /api/sessions/:tid/runs` with
`{ "retry": true }` makes the same call again and goes on (409 `nothing_to_retry`
once a later run went first). A new message is answered from there too.

A run saves the session state after every step (each model call, tool result,
hand-off and join) and names the tool call it is executing in
`.data/inflight.json`. A run whose process went away mid-run (its status
`interrupted`) loses at most that step: `{ "continue": true }` goes on from the
last step saved (409 `nothing_to_continue` when the last run ended, stalled or
waits on a person). The call it was executing is not made again: it gets an
error result saying it may or may not have taken effect, and the agent decides.
Calls of the same answer it had not reached yet run as usual. A new message
instead gives every call still pending that error result, then is answered.
A run stopped between steps (a cancel, the server stopping) continues the same way.

`GET /api/sessions` marks each session whose last run failed (an error, a
time-out, an interrupted run; not a cancel) with `failed: { at, code, message }`,
until `POST /api/sessions/:tid/seen` or the next run; otherwise `failed: null`.

### Attached files

Upload each file first, as the raw body with `Content-Type: application/octet-stream`
(its real type goes in `type`); the answer is `{ id, name, size, mimeType, sha256 }`. A file
waits in the session's `.data/uploads/`, which the agent cannot see, for up to 24
hours. Then name the files in the user message as media parts whose source is the
upload's handle:

```json
{ "type": "document", "source": { "type": "file", "value": "<id>", "provider": "zenera" } }
```

Starting the run moves them to `workspace/uploads/<batch>/`, one folder per message
(a repeated name becomes `report (2).pdf`). The agent gets the text followed by an
`<attachments>` block listing each file's path in the sandbox, type and size. The
run's `RUN_STARTED` event records the text and one part per file, its `source` the
path and its `metadata` the name and size. A file that is gone (sent already, taken
off, or expired) refuses the message with `410` and `code: "upload_gone"`. Limits:
100 MB per file and 20 files per message. Uploads count toward
`ZEN_RUNTIME_USER_DISK_MB`.

### Sending a run again (run.accept.v1)

A caller that may lose the answer (a host dispatching from a queue) names the
run and says what it asks, so sending it again never runs it twice:

```json
{
  "runId": "4f1c…",
  "inputDigest": "sha256:9a0e…",
  "attachments": [
    { "position": 0, "uploadId": "<id>", "name": "report.pdf",
      "mimeType": "application/pdf", "size": 184320, "sha256": "c4d1…" }
  ],
  "messages": [ … ]
}
```

`inputDigest` is `sha256:` and the hex SHA-256 of the canonical JSON (keys
sorted, no spaces) of `{ v: 1, kind, text, attachments: [{ position, sha256,
size }] }` for a message (`text`: its text parts joined by a newline, trimmed),
with `kind: "resume"` and `resume: [{ interruptId, status, payload }]`,
`kind: "retry"` and `retry: true`, or `kind: "continue"` and `continue: true`,
for the others (their `text` is `""` and
`attachments` `[]`). `inputDigest` from `@zenera/server` computes it. The
`attachments` list names the message's files in order; it must match the
message's parts (`422 attachment_mismatch`).

The server claims the run id for that digest and saves the claim with the user
(`ZEN_STATE_STORE`) before anything else, then places the files in
`workspace/uploads/<runId>/` and starts the run. With `x-zenera-accept: async`
it answers `202` with the run's status once the claim is saved; without it, it
streams as usual. Sent again with the same digest, the run is not started again:
the answer is its status (`202`), or its events, followed or replayed with
`x-zenera-replay: 1`. A file gone before the run started answers `410
upload_gone` and keeps the claim: stage the file again and send the same run id.
A pod that takes the user over finds the claim and does the same.

`GET …/runs/:runId/status` answers `{ runId, state, inputDigest, startedAt,
finishedAt, stopReason, interrupts, attachments: { expected, materialized },
error, code }`; `state` is `claimed`, `preparing`, `running`, `suspended`,
`finished`, `failed`, `cancelled`, `interrupted` or `timeout`; `404
unknown_run` when no claim exists. Refusals carry a `code`: `run_id_conflict`
(the id was used for another input), `input_digest_mismatch`, `chat_busy`,
`owner_busy`, `not_waiting`, `nothing_to_retry`, `nothing_to_continue`,
`too_many_runs`, `draining`,
`stopping`, `upload_gone`, `attachment_mismatch`, `claim_failed`.

### Work items (`contract.output.v1`, `turn.work_item.v1`)

On the first message of each item add a top-level `contract`:

```json
{
    "version": 1,
    "itemId": "item-7",
    "attemptId": "attempt-1",
    "fresh": true,
    "maxRepairs": 3,
    "maxModelCalls": 50,
    "allowSkip": false,
    "schema": {
        "type": "object",
        "additionalProperties": false,
        "properties": { "answer": { "type": "string" } },
        "required": ["answer"]
    }
}
```

Keep `kind: "message"` and include `contract` in the digest only when present.
IDs are nonblank strings of at most 128 characters. The schema (16 KiB, at
most eight nested levels below the root) supports only closed objects with
`properties` and optional `required`, arrays with `items`, strings, finite
numbers, safe integers and booleans. Prototype-related property names are
reserved. `fresh` hides earlier items from the model and starts at the entry
agent without deleting history, workspace or usage. Otherwise context carries
over. A work session refuses plain messages and new items during unfinished
work. Resume, retry and continue omit `contract` and keep the original item,
schema and counters.

`final_output` must be called alone with `{"kind":"result","value":...}` or,
if allowed, `{"kind":"skip","reason":"..."}` (nonblank, up to 1000 characters).
Prose and invalid outcomes consume the repair budget (0–10). The runner limits
model attempts (1–100), including runner retries; fork and handoff summarization
are disabled for work items. Other tools do not finish the item. Status returns
the original `contract`, including on continuations, and a separate `outcome`
only on successful completion. Read it by run ID, not from streamed text.

#### Worker files (`turn.files.v1`)

An optional `contract.files` holds `inputs` and/or `outputSchema`. Each input
`{id, name, path}` has a channel file UUID and a workspace-relative path
`inputs/<itemId>/<id>/<sanitized-name>` (replace characters outside `[a-zA-Z0-9._-]`
with `_`, strip leading dots, default to `file`). Inputs are fetched before the
initial model call, never on resume, retry or continue. Existing files must
match byte for byte. Include the paths in the message for the model.

`outputSchema` is the original schema, with `{"type":"file"}` leaves anywhere
in objects or arrays. Optional `accept` lists exact MIME types and `maxSize`
limits bytes. Replace each file leaf with `{"type":"string"}` in `contract.schema`;
the model supplies workspace paths. Successful results contain `{"$file":"<uuid>"}`
instead of each path, with the uploaded IDs in `outcome.files`. Only workspace
files are allowed, not URLs, other mounts or symbolic links.

The server uses `ZEN_MCP_BROKER_URL` and the current `x-zenera-mcp-token` for
`GET /internal/channels/files/:id` and raw `PUT /internal/channels/files?name=&type=`.
Each direction allows up to ten files of at most 20 MiB each. Transfer errors
fail the turn without a result; replaying its run ID does not transfer files again.

### Files a chat names

An answer names files the way the sandbox sees them: `file:///workspace/chart.png`,
`/workspace/out/report.csv`, `/assets/logo.svg`. A client shows them as links and
images by asking `GET /api/sessions/:tid/files?path=<that name>` (the `file:` url or
the path, as written; a relative path is in the workspace). Only the session's
workspace (`sandbox.workdir`, `/workspace` by default) and the project's `/assets`
are reached, with the file tools' containment: no skills, no dot-folders (`.data`,
`.env`), no symlink out. Missing: `404`; outside or hidden: `403`.

The answer streams the file with `ETag` and `Last-Modified` (`304` when unchanged)
and one byte range (`206`), for Parquet readers and video. Workspace files are
`Cache-Control: private, no-cache`, since agents rewrite them; assets
`private, max-age=300`. What an agent wrote may have been steered by what it read,
so every answer is `nosniff` with `Content-Security-Policy: sandbox` (except a pdf),
and anything not plainly viewable (html, svg, scripts) is sent as an attachment;
an `<img>` still shows an svg. The browser cannot sign the request: a host such as
zenera-app checks the thread is the user's and forwards it.

### Pages a chat names

An html page an agent wrote (a dashboard, a report) loads other files of its
session by relative path: `<script src="data.js">`, `<img src="../img/a.png">`,
`fetch('../data/prices.json')`. The browser cannot sign what such a page asks for,
so the page and its files are served under a credential in the path:
`/v/<token>/workspace/charts/dash.html`, where `../data/prices.json` resolves to
`/v/<token>/workspace/data/prices.json`. The token names the user and the thread,
HMAC-signed with a key in the server's root (`view.key`), and expires after an
hour; opening the link from the chat again mints a new one. It reaches what the
chat's file links reach and nothing more.

- `insecure` mode (`zen server start --insecure` and its `/chat` page): asking
  `files?path=` for an `.html` file answers `303` to `/v/<token>/...`, which the
  server serves itself. The chat's links open the page in a new tab, or in a
  frame on the chat page.
- `jwt` mode: there is no `/v/` here. The host mints its own tokens, serves `/v/`,
  and asks for each file with a signed `GET .../files?path=<file>&view=1`. A page
  asked for without `view=1` is still a download.

A file served for viewing is inline, with `Access-Control-Allow-Origin: *` (the
URL is the credential; no cookie or token rides along), under:

```
sandbox allow-scripts allow-popups; default-src 'self';
script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: <CDNs>; style-src 'self' 'unsafe-inline' <CDNs>;
img-src 'self' data: blob:; font-src 'self' data: <CDNs>; connect-src 'self'; form-action 'none';
frame-ancestors 'self'
```

where the CDNs are `cdn.jsdelivr.net`, `unpkg.com` and `cdnjs.cloudflare.com`. The
page runs in an opaque origin of its own: it cannot read the chat's storage, token
or cookies, submit forms, or navigate the window it is framed in, and it can fetch
only its session's files. It can still navigate itself elsewhere, so a page can
carry what it read out of the session, as freely as the agent that wrote it could.

For deployment and sandbox details, see [agent-image architecture](../../docs/agent-image.md).
To rebuild the bundled test page, run `npm run build:chat` from ZeneraLite's root;
it automatically copies the page into a sibling ZeneraNeo checkout when present.
