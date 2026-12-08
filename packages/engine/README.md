<div align="center"> 
  <img
    src="https://raw.githubusercontent.com/zenera-ai/ZeneraNeo/main/docs/imgs/zenera-logo-with-media-queries.svg"
    alt="Zenera Logo"
    width="20"
  />
  <div>Powered By Zenera</div>
</div>
<br>

<div align="center">
  <img src="https://raw.githubusercontent.com/zenera-ai/ZeneraNeo/main/docs/imgs/banner-engine-with-media-queries.svg" alt="ZENERA ENGINE" width="909">

[![npm](https://img.shields.io/npm/v/@zenera/engine.svg)](https://www.npmjs.com/package/@zenera/engine)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/zenera-ai/ZeneraNeo/blob/main/LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-brightgreen.svg)](https://nodejs.org)
[![CI](https://github.com/zenera-ai/ZeneraNeo/actions/workflows/ci.yml/badge.svg)](https://github.com/zenera-ai/ZeneraNeo/actions/workflows/ci.yml)

[Use](#use) · [License](#license)

</div>

# @zenera/engine

**Runs a [`@zenera/neo`](../neo/README.md) project the way `zen run` does - for any host, not only the terminal.**

> Part of [ZeneraNeo](https://github.com/zenera-ai/ZeneraNeo). `zen` is built on it; a server
> embedding agent projects uses the same code.

`@zenera/neo` is the runtime. This package is the wiring around it that makes a project folder
runnable on a machine: the keyring and the project's `.env`, the sandbox (image, mounts, forwarded
credentials), a session directory that persists the conversation, and the record every turn leaves
behind (run metadata with the run's state snapshot, and `report.html`).

Pass `report: false` to leave `report.html` out of that record. Each report embeds the session's
whole history, so a long chat would otherwise keep one copy of it per turn; with it off, recording
a turn also removes the reports earlier turns wrote. `renderRunReport(session, run)` builds the same
page from the run's saved state when someone asks for it.

A run's state is not stored whole: the session's trajectory only grows, so `meta.json` keeps its
length and a digest (`RunSnapshot`), and `loadRunState(session, run)` (or `readRunState`) cuts it
from the session's `.data/state.json`. Runs recorded before keep their own `state.json`, which is
read first.

It never prints and never prompts. Warnings go to the `Logger` you pass, errors are `EngineError`s
with a code, and installing a container engine is a `preflight` the host supplies.

Pass `user` to say who the run is acting for. The agent gets it from the `current_user` tool, and code in
the sandbox gets it from `ZEN_USER_*` or the `zenera` library. See
[docs/identity.md](../../docs/identity.md).

Pass `plugins` to bring tools of your own. Each `ZenPlugin` is asked for its tools once, when the
engine opens, with the run's `user`, project and session, so a tool can hold what this run needs.
Config selects plugin tools like built-in ones (`tools: [mcp:*]`). A name or group that clashes with
a built-in tool, or with another plugin, is refused. The engine calls `close` when it closes, or when
it fails to open after the plugin was asked:

```ts
import { openEngine, tool, type ZenPlugin } from '@zenera/engine';

const lookup: ZenPlugin = {
    name: 'lookup',
    tools: ({ user }) => [
        tool<{ q: string }>({
            name: 'lookup_search',
            group: 'lookup',
            description: 'Searches the directory as the signed-in user.',
            parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
            execute: ({ q }) => search(q, user?.id),
        }),
    ],
};
const engine = await openEngine({ project, session, user, plugins: [lookup] });
```

A plugin can also say where the sandbox runs: `sandbox(ctx)` returns a `SandboxProvider`
(`describe`, `newSandbox`, and optionally `status` and `clean` for `zen sandbox`), or nothing.
The engine asks before it builds the sandbox, with the project, session, user and the project's
`sandbox:` block. At most one plugin may answer; podman on this machine is used when none does.
`newSandbox` passed to `openEngine` beats any plugin, and `sandboxPlugins: false` (`zen run
--podman`) ignores them. A plugin may provide only a sandbox, with no `tools`:

```ts
const service: ZenPlugin = {
    name: 'zenera-sandbox',
    sandbox: ({ session }) => ({
        describe: 'zenera-sandbox (https://sandbox.example)',
        newSandbox: (opts) => new RemoteSandbox(opts, session),
    }),
};
```

The engine's `preflight` still runs; a host that wants the image ready before the first turn calls
`setup.sandbox.prepare()` there (`allowBuild: false` when images are built elsewhere).

A plugin can also serve the run's own commands: `routes` maps a prefix to a handler, and while the
run is open the engine serves them as HTTP with JSON bodies on the session's zen socket, bound
read-only into the sandbox at `/run/zenera/zen/zen.sock` (`ZEN_SOCKET` on every command). The
handler acts with what the plugin holds for this run; the command gets the answer, never the
credential. Who is asking comes from the socket, not the request. Two plugins may not share a
prefix. Between runs nobody listens, and clients report that as unavailable:

```ts
const mcp: ZenPlugin = {
    name: 'mcp',
    tools: () => mcpTools(token),
    routes: { '/mcp': async ({ path, body }) => ({ status: 200, body: await broker(path, body) }) },
    runtime: { python: '/opt/zenera/plugins/python' },
};
```

The client ships with the plugin: `runtime.python` is a host folder the engine binds read-only at
`/opt/zenera/plugin-runtime/<name>/python` and puts on every command's `PYTHONPATH`, after zen's own
library (turns and page calls alike). A `zenera/` folder in it, with no `__init__.py`, adds modules
to the `zenera` package: `zenera/mcp.py` there is `from zenera import mcp`. Clients build on
`zenera._socket` (`post`, `ZenError`, `Unavailable`).

A `zen` nobody embeds (the CLI, `zen check`, a job) loads the plugins the machine names instead:
`ZEN_PLUGINS` is a comma-separated list of absolute paths to ES modules whose default export is a
`ZenPlugin`. It is read from the real environment when the engine is first imported; a project's
`.env` cannot set it, nor `ZEN_SANDBOX_*`, which a sandbox plugin reads its service and credential
from. An embedding host gets them too, unless it passes a plugin of the same name or
`envPlugins: false`.

## Use

```ts
import { createSessionAt, openEngine, runEngine } from '@zenera/engine';

const session = createSessionAt(
    '/data/users/u1/sessions/t1',
    '/data/users/u1/sessions/t1/workspace',
);
const engine = await openEngine({
    project: { dir: '/project', name: 'acme' },
    session,
    memoryDir: '/data/users/u1/memory',
    user: { id: 'u1', email: 'ann@acme.com', role: 'editor', source: 'host' },
    logger: { warn: (m) => console.warn(m) },
});
try {
    const outcome = await runEngine(engine, 'What changed?', (event) => {
        if (event.type === 'text_delta') process.stdout.write(event.delta);
    });
    console.log(outcome.text);
} finally {
    await engine.close();
}
```

## License

[MIT](LICENSE).
