# Release Pipeline Map and Failure Modes

End-to-end trace of the monorepo release path from `npm run release` (`scripts/release.mjs`) through `.github/workflows/release.yml` to published npm packages and GHCR container images, verified against `main` (`v1.4.3` initial audit; updated `v1.4.12` across all `10` publishable workspaces under `packages/`).

## 1. End-to-End Release Flow

```mermaid
flowchart TD
    A["Developer runs npm run release -- patch/minor/major/x.y.z"] --> B{"--dry-run passed?"}
    B -->|No: write mode| BW["Preflight: require clean working tree"]
    BW -->|Dirty tree| B_ERR["Abort: release error exit 1, tree untouched"]
    BW -->|Clean tree| B2["Verify all 10 packages share version and vX.Y.Z tag does not exist"]
    B -->|Yes: dry run| B2_D["Skip dirty-tree check; check lockstep version and absent tag vX.Y.Z"]
    B2 -->|Drift or tag exists| B_ERR
    B2_D -->|Drift or tag exists| B_ERR
    B2 -->|Valid| C["Rewrite version and internal @zenera/* ranges to ^X.Y.Z"]
    B2_D -->|Valid| C_DRY_PREP["Rewrite version and internal @zenera/* ranges in memory/files"]
    C_DRY_PREP --> C_DRY["Restore package.json manifests via git checkout -- and exit 0 (discards prior manifest edits)"]
    C --> D["Refresh package-lock.json via npm install --package-lock-only"]
    D --> E["Commit release: vX.Y.Z via .githooks/pre-commit and cut annotated tag"]
    E --> F["Push tag: git push --follow-tags or make patch/minor"]
    F --> G["GitHub Actions: .github/workflows/release.yml concurrency group release"]
    G --> H["Job 1 publish: checkout tag, Node 24, npm i -g npm@latest, npm ci"]
    H --> I["node scripts/release.mjs verify tag"]
    I -->|Tag or @zenera/* range mismatch| I_ERR["Abort after npm bootstrap, before checks and publishing"]
    I -->|10 packages match| J["format:check, typecheck, vitest --exclude live-*, npm pack --dry-run"]
    J -->|Checks or prepack build fail| J_ERR["Abort before npm publish; tag remains pushed"]
    J -->|Checks pass| K["Sequential publish loop over topological workspace order"]
    K --> L{"npm view pkg@version exists?"}
    L -->|Yes| M["Log already published and skip to next workspace"]
    L -->|No| N["npm publish -w dir --access public via OIDC id-token: write"]
    N -->|Published| M
    N -->|Auth or registry error| N_ERR["Stop loop; remaining packages left unpublished"]
    M -->|Loop complete| O["gh release create tag --generate-notes --title tag"]
    O --> P["Job 2 images: needs publish, fail-fast: false"]
    P --> P1["Leg 1: zenera-agent-runtime (needs lists 8 packages)"]
    P --> P2["Leg 2: zenera-sandbox (needs is empty)"]
    P1 --> Q["Wait for 8 listed tarballs via npm view dist.tarball + curl HEAD"]
    Q -->|All 8 tarballs 200 OK| R["Check ghcr.io tag; buildx push amd64/arm64 installing 7 runtime pkgs via @zenera/cli"]
    Q -->|20m timeout| Q_ERR["Fail agent-runtime leg; zen falls back to local build"]
    P2 --> S["Skip npm wait step; check ghcr.io base-N tag and buildx push amd64/arm64 if absent"]
```

## 2. Topological Publish Order

`scripts/release.mjs` (`order(dirs)`) scans every non-private directory under `packages/` using raw `readdirSync(..., { withFileTypes: true })` output without sorting (so scan order depends on filesystem iteration order rather than being guaranteed lexicographical) and performs a post-order depth-first traversal over internal `@zenera/*` dependencies so every dependency reaches npm before its dependents. The sequence below reflects the publish order observed in this checkout (`@zenera/sandbox` first through `@zenera/meta` last):

```mermaid
flowchart LR
    P1["1. @zenera/sandbox"] --> P2["2. @zenera/neo"]
    P2 --> P3["3. @zenera/engine"]
    P1 --> P4["4. @zenera/browser"]
    P3 --> P4
    P1 --> P5["5. @zenera/server"]
    P2 --> P5
    P3 --> P5
    P6["6. @zenera/view"] --> P7["7. @zenera/cli"]
    P1 --> P7
    P2 --> P7
    P3 --> P7
    P4 --> P7
    P5 --> P7
    P2 --> P8["8. @zenera/rag"]
    P7 --> P8
    P2 --> P9["9. @zenera/gym"]
    P7 --> P9
    P8 --> P9
    P2 --> P10["10. @zenera/meta"]
    P3 --> P10
    P6 --> P10
    P7 --> P10
```

All `10` directories under `packages/` are non-private and move in lockstep. In `Job 2 images`:

- The `zenera-agent-runtime` matrix leg sets `NEEDS` to `8` packages (`@zenera/cli`, `@zenera/rag`, `@zenera/server`, `@zenera/sandbox`, `@zenera/neo`, `@zenera/view`, `@zenera/engine`, `@zenera/browser`), while `packages/cli/agent-runtime.Dockerfile` installs **`7`** runtime packages (`@zenera/cli` plus `overrides` for `@zenera/sandbox`, `@zenera/neo`, `@zenera/view`, `@zenera/engine`, `@zenera/browser`, and `@zenera/server`; `@zenera/rag` is waited on by the workflow but not installed inside the runtime image).
- The `zenera-sandbox` matrix leg sets `NEEDS` to `''`, skips the npm wait step, and checks/builds `ghcr.io/zenera-ai/zenera-sandbox:<base-N>` directly.
- `@zenera/gym` and `@zenera/meta` are published at the tail of the `publish` job.

## 3. Three Failure Modes and Observed Symptoms

### Failure Mode A: Out-of-Lockstep Manifests or Mismatched Tag (`scripts/release.mjs verify`)

- **Cause:** A release tag (e.g., `v1.4.13`) is pushed manually without running `npm run release -- <bump>`, or one workspace's `version` or internal `"@zenera/*": "^..."` dependency range diverges from the rest of the tree.
- **Where It Stops:** Step `The tag must match the versions in the tree` (`node scripts/release.mjs verify ...`) inside `publish`, which runs **after** npm bootstrap and dependency installation (`npm i -g npm@latest` and `npm ci`) and **before** the release checks (`format:check`, `typecheck`, `vitest`, `npm pack --dry-run`) and package publish loop.
- **What You Observe:**
    - `verify` exits with status `1` and prints either:
        - `release: tag vX.Y.Z does not match @zenera/<pkg>@<ver>`, or
        - `release: @zenera/<pkg> depends on @zenera/<dep>@<range>, expected ^<version>`.
    - The checks, `Publish to npm`, `gh release create`, and the downstream `images` job never execute. Because validation rejects the mismatch before package publishing begins, no partial published release state is created on npm or GitHub Releases.

### Failure Mode B: Unbootstrapped New Package Hitting `ENEEDAUTH` Mid-Loop

- **Cause:** A new directory `packages/<new>` without `"private": true` is added and tagged before its initial version (`v0.x.y` or current lockstep `vX.Y.Z`) has been published once manually with `npm login` and configured on `npmjs.com` with an OIDC Trusted Publisher (`zenera-ai/ZeneraNeo`, `.github/workflows/release.yml`, environment `npm`). Notice `.github/workflows/release.yml` maps `NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}`, so when `NPM_TOKEN` is unset the workflow relies exclusively on GitHub OIDC (`id-token: write`).
- **Where It Stops:** Inside the `Publish to npm` shell loop (`bash` under GitHub Actions defaults to `errexit`) on the exact iteration that invokes `npm publish -w packages/<new> --access public`.
- **What You Observe:**
    - Earlier packages in topological order (for example `@zenera/sandbox`, `@zenera/neo`, `@zenera/engine`) succeed and appear live on npmjs.com.
    - When the loop reaches `@zenera/<new>`, npm rejects OIDC authentication for the unknown package with `npm error code ENEEDAUTH` (`You need to authorize this machine using npm login`), aborting the step immediately.
    - All packages ordered after `@zenera/<new>` (such as `@zenera/cli`, `@zenera/rag`, `@zenera/gym`, `@zenera/meta`), `gh release create`, and the `images` job never run, leaving the release half-published until the new package is published manually, Trusted Publisher is added, and `workflow_dispatch` re-runs the same tag (skipping already-published workspaces via `npm view` before creating the GitHub Release).

### Failure Mode C: Build / `prepack` Failure or Post-Publish Tarball Wait Timeout (`images`)

- **Cause:** Two related operational failure points exist around tarball creation and registry-to-image propagation:
    1. **Release check / `prepack` failure (`vitest` and `npm pack --dry-run`):** Most workspaces declare `"prepack": "tsc -b"`, while `@zenera/view` declares `"prepack": "tsc -b && node scripts/bundle.mjs"`. Separately, the preceding `npx vitest run --exclude '**/live-*'` step validates that committed Dockerfiles (`packages/cli/agent-runtime.Dockerfile` and `packages/sandbox/sandbox-base.Dockerfile`) match their TypeScript generators. If `vitest`, a workspace `prepack` script, or `npm pack --dry-run $(node scripts/release.mjs workspaces)` fails on clean checkout, `publish` aborts before publishing starts.
    2. **npm CDN propagation stall (`Wait for the packages on npm`):** Even after `publish` completes, npm CDN can briefly return metadata from `npm view <pkg>@<ver> dist.tarball` before `curl -fsSLI` receives `200 OK` on the `.tgz` artifact (or a prior partial publish left one of the `8` runtime packages unavailable). Note that the wait loop only runs on the `zenera-agent-runtime` matrix leg (`zenera-sandbox` has `NEEDS: ''` and skips it). Separately, `Makefile` (`make patch`/`make minor`) uses `set -e` and polls `npm view <last-pkg>@<version>` (which targets `@zenera/meta` at index 10) for up to `1200s`.
- **What You Observe and How to Recover:**
    - In `Wait for the packages on npm` (`zenera-agent-runtime` matrix leg), the runner sleeps in `10s` intervals up to `120` attempts (`20 minutes`) per package and eventually exits `1` with `<pkg>@<version> is not on npm`.
    - Meanwhile, `zenera-sandbox` runs independently (`fail-fast: false`, skipping the wait step) and either pushes `base-<N>` or prints `already pushed: ghcr.io/zenera-ai/zenera-sandbox:<tag>`. Because the npm packages and `gh release create "$TAG"` already succeeded, `zen` continues working by falling back to local container builds.
    - **Recovery note:** Because `publish` calls `gh release create "$TAG"` unconditionally without handling an existing release, triggering a fresh `workflow_dispatch` on the same tag will fail at the `GitHub release` step before `images` runs. Instead, use **Rerun failed jobs** directly on the existing workflow run so only the failed `images` job executes (or delete the existing GitHub Release first if re-dispatching the whole workflow).
