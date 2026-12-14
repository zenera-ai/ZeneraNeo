# ZeneraNeo local dashboard

Run from a trusted checkout with Node 24.2 or newer and the workspace dependencies installed.

```sh
npm ci
npm run build
npm run verify:dashboard
npm run dashboard
```

Open the private URL printed in the terminal. Keep the full link secret. Its fragment carries a random per-start key. The browser removes the fragment and retains the key in session storage. Restarting rotates it. Close the tab on a shared computer.

## Architecture

The dashboard runs alongside the existing TypeScript packages. A Node HTTP server serves the browser modules and delegates real jobs to the built CLI, Gym runtime and local Vitest binary. Only configured projects, fixed test suites and a single configured Gym port are eligible. The browser never supplies a shell command. Three execution slots are shared across jobs. Dashboard status polling pauses in hidden tabs.

- [Agent management and workflow syntax](agents.md)
- [API testing, fault simulation and report export](simulator.md)
- [Configuration example](environment.example)
- [Desktop](../docs/imgs/dashboard-desktop.png) and [mobile](../docs/imgs/dashboard-mobile.png) captures from local Chrome tests

## Agents and orchestration

The default project is [api-review](api-review/agents.yaml). The analyst passes findings to a reviewer using native ZeneraNeo handoffs. The project has no file or command tools. Use the existing CLI keyring to configure the model before starting a paid run. Validation checks the project without building a sandbox or calling models. Each input line starts an independent task with a fresh session. Two to four lines use native batch execution with concurrency two. Model output and handoffs depend on the project and provider.

Set `ZEN_DASH_PROJECTS` before startup to replace the default with a list of trusted project directories containing agents.yaml. Separate directories with semicolons on Windows and colons on Linux. Reload the server after changing project definitions. Manage project files in your editor. Never allow an untrusted checkout, project or plugin to run with your account. Read-only tools, read-only agent memory and disabled key forwarding to containers still allow model calls, local session records and provider charges.

## Gym and tests

Cursor pagination uses Gym's configuredPage runtime directly. Supply a nonempty array and select the page count and size. The runtime cycles through the supplied records to fill the requested pages.

For HTTP simulation, start Gym separately in a trusted terminal. Handler generation can use model credentials. Only point the dashboard at your own Gym server.

```sh
node packages/cli/dist/main.js gym serve packages/gym/test/specs/paged.yaml --host 127.0.0.1 --port 8787
```

Set `ZEN_DASH_GYM_PORT=8787` in the dashboard process environment before starting it. Request `/machines` and reuse the selected stream when sending the returned cursor. State-changing methods modify the configured simulation. The client sends JSON, does not forward browser credentials and refuses redirects. HTTP calls time out after 30 seconds. Input is limited to 32 KiB and responses to 256 KiB.

Tests invoke fixed local Vitest suites and parse JSON reports. Overview samples the Node server once a second. Child process CPU and memory are excluded. API latency on the overview averages whole simulator jobs. The simulator report shows request timings. Success and failure percentages exclude stopped and running jobs. The usage summary includes only reported token counts. Imported single runs are grouped as project. Batch reports can have different shapes and are excluded from token aggregation. No billing data or cost estimates are inferred.

## Storage and retention

The server uses Node's built-in SQLite driver and a private directory at ~/.zeneraneo-dashboard. Set ZEN_DASH_DIR to an absolute private path to relocate it. The server owns the database exclusively. Schema changes run in versioned transactions. Unsupported newer versions are rejected. Interrupted jobs become stopped after restart.

The storage directory holds history.sqlite and a separate history.key. Labels and output use AES-256-GCM. Status, aggregate usage, counters, timestamps, preferences and audit actions remain queryable. Both files belong to the same user, so encryption protects a database-only copy. Back up the entire directory with the server stopped. Protect the key with OS permissions. Managed definitions and prompts live in managed/catalog.json. Never put credentials in prompts, configuration, test data or API bodies.

History retains up to 500 completed runs, 3,600 samples and 1,000 audit events. Search decrypts only bounded eligible records. Export downloads the current page without logs. Settings provides age-based cleanup with confirmation. The CLI can maintain its own session, memory and batch records. Dashboard cleanup does not remove those. Stopping a process cannot undo a completed provider call.

## Verification

After building, run the following from the repository root.

```sh
npm run typecheck
npm run format:check
npm run verify:dashboard
npm run verify:browser
npm run verify:pagination
npm run mutate:pagination
npx vitest run --exclude '**/live-*'
```

Playwright uses installed Chrome and a temporary private profile. ZEN_BROWSER selects another installed Playwright channel. Screenshots go to .out/dashboard. The Chrome checks cover all seven sections at 1920x1080, 1366x768, 768x1024 and 390x844. They exercise an approval checkpoint and cancel before any paid model request.

The local Windows verification recorded 22 dashboard tests and 108 focused pagination tests passing, with eight targeted mutations detected. The wider non-live suite reported 2,374 passed, 100 failed, 68 skipped and two unhandled errors. Several tests require Unix commands, file modes or symlink privileges. Use the [personal fork CI runs](https://github.com/SunilPaik1432/ZeneraNeo/actions/workflows/ci.yml) for Linux results. Live provider tests require a separately configured environment.

## Private service configuration

### Docker Compose on Linux

Use a clean checkout without local keys or private project data. The image includes the workspace test runner so test jobs remain available. The Compose file uses Linux host networking for the loopback listener and drops Linux capabilities. It shares host network reachability. Run on a trusted, single-user machine only. No Docker socket is mounted.

```sh
docker compose -f dashboard/compose.yaml build
docker compose -f dashboard/compose.yaml up -d
docker compose -f dashboard/compose.yaml exec dashboard cat /data/startup
curl --fail http://127.0.0.1:8790/health
docker compose -f dashboard/compose.yaml down
```

Open the printed link locally before stopping the service. The named volume preserves state across restarts. The private startup link rotates each time. The unauthenticated health endpoint returns only a readiness flag. Docker was unavailable on the Windows verification machine. Validate the image in your Linux environment before use. Container-backed agent tools depend on the native sandbox configuration. Never weaken sandbox isolation or mount the host container socket to work around a missing runtime.

### Linux user service

[The optional Linux user unit](zeneraneo.service) assumes a built checkout at ~/ZeneraNeo and a compatible Node at /usr/bin/node. Review those paths and your systemd version before installing under ~/.config/systemd/user. Use a dedicated unprivileged account. The service places the private startup URL in `$XDG_RUNTIME_DIR/zeneraneo/startup`. Keep that file private. The service has no public listener. Change `ZEN_DASH_PORT` to select a different loopback port.

This single-user tool checks Host, browser Origin and a per-start key. It has no multi-user authorization or TLS termination. Do not publish the port or place it behind a public reverse proxy. Use a trusted local browser and OS account.

The dashboard uses the repository's existing logo and MIT-licensed ZeneraNeo packages. See the [repository](../README.md) and [license](../LICENSE).
