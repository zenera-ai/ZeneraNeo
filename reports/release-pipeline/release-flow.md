# Release Pipeline Map and Failure Modes

End-to-end trace of the monorepo release path from `npm run release` (`scripts/release.mjs`) through `.github/workflows/release.yml` to published npm packages and GHCR container images, verified against `main` (`v1.4.3` across all `10` publishable workspaces under `packages/`).

## 1. End-to-End Release Flow

```mermaid
flowchart TD
    A["Developer runs npm run release -- patch/minor/major/x.y.z"] --> B["Preflight: clean working tree and no existing tag vX.Y.Z"]
    B -->|Dirty tree, lockstep drift, or tag exists| B_ERR["Abort: release error exit 1, tree untouched"]
    B -->|All 10 packages share version| C["Rewrite version and internal @zenera/* ranges to ^X.Y.Z"]
    C -->|--dry-run| C_DRY["Restore manifests with git checkout -- and exit 0"]
    C -->|Write mode| D["Refresh package-lock.json via npm install --package-lock-only"]
    D --> E["Commit release: vX.Y.Z via .githooks/pre-commit and cut annotated tag"]
    E --> F["Push tag: git push --follow-tags or make patch/minor"]
    F --> G["GitHub Actions: .github/workflows/release.yml concurrency group release"]
    G --> H["Job 1 publish: checkout tag, Node 24, npm@latest, npm ci"]
    H --> I["node scripts/release.mjs verify tag"]
    I -->|Tag or @zenera/* range mismatch| I_ERR["Abort before tests or publish"]
    I -->|10 packages match| J["format:check, typecheck, vitest --exclude live-*, npm pack --dry-run"]
    J -->|Checks or prepack tsc -b fail| J_ERR["Abort before npm publish; tag remains pushed"]
    J -->|Checks pass| K["Sequential publish loop over topological workspace order"]
    K --> L{"npm view pkg@version exists?"}
    L -->|Yes| M["Log already published and skip to next workspace"]
    L -->|No| N["npm publish -w dir --access public via OIDC id-token: write"]
    N -->|Published| M
    N -->|Auth or registry error| N_ERR["Stop loop; remaining packages left unpublished"]
    M -->|Loop complete| O["gh release create tag --generate-notes"]
    O --> P["Job 2 images: needs publish, matrix agent-runtime and sandbox-base"]
    P --> Q["Wait for 8 runtime tarballs via npm view dist.tarball + curl HEAD"]
    Q -->|All tarballs 200 OK| R["Check ghcr.io tag; buildx push amd64/arm64 if absent"]
    Q -->|20m timeout| Q_ERR["Fail agent-runtime image job; zen falls back to local build"]
```

## 2. Topological Publish Order

`scripts/release.mjs` (`order(dirs)`) scans every non-private directory under `packages/` in lexicographical directory order (`browser`, `cli`, `engine`, `gym`, `meta`, `neo`, `rag`, `sandbox`, `server`, `view`) and performs a post-order depth-first traversal over internal `@zenera/*` dependencies so every dependency reaches npm before its dependents:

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

At `1.4.3`, all `10` directories under `packages/` are non-private and move in lockstep. Note that `images` (`zenera-agent-runtime`) waits specifically for the `8` runtime dependencies baked into `packages/cli/agent-runtime.Dockerfile` (`@zenera/cli`, `@zenera/rag`, `@zenera/server`, `@zenera/sandbox`, `@zenera/neo`, `@zenera/view`, `@zenera/engine`, `@zenera/browser`), while `@zenera/gym` and `@zenera/meta` are published at the tail of the `publish` job.

## 3. Three Failure Modes and Observed Symptoms

### Failure Mode A: Out-of-Lockstep Manifests or Mismatched Tag (`scripts/release.mjs verify`)

- **Cause:** A release tag (e.g., `v1.4.4`) is pushed manually without running `npm run release -- <bump>`, or one workspace's `version` or internal `"@zenera/*": "^..."` dependency range diverges from the rest of the tree.
- **Where It Stops:** Step `The tag must match the versions in the tree` (`node scripts/release.mjs verify ...`) inside `publish`, before `format:check`, `typecheck`, `vitest`, or any npm call runs.
- **What You Observe:**
    - `verify` exits with status `1` and prints either:
        - `release: tag vX.Y.Z does not match @zenera/<pkg>@<ver>`, or
        - `release: @zenera/<pkg> depends on @zenera/<dep>@<range>, expected ^<version>`.
    - `Publish to npm`, `gh release create`, and the downstream `images` job never execute. Because the workflow rejects the mismatch before touching npm, no partial registry state is created.

### Failure Mode B: Unbootstrapped New Package Hitting `ENEEDAUTH` Mid-Loop

- **Cause:** A new directory `packages/<new>` without `"private": true` is added and tagged before its initial version (`v0.x.y` or current lockstep `vX.Y.Z`) has been published once manually with `npm login` and configured on `npmjs.com` with an OIDC Trusted Publisher (`zenera-ai/ZeneraNeo`, `.github/workflows/release.yml`, environment `npm`). Notice `.github/workflows/release.yml` leaves `NPM_TOKEN` unset and relies exclusively on GitHub OIDC (`id-token: write`).
- **Where It Stops:** Inside the `Publish to npm` shell loop (`set` under GitHub Actions defaults to `errexit`) on the exact iteration that invokes `npm publish -w packages/<new> --access public`.
- **What You Observe:**
    - Earlier packages in topological order (for example `@zenera/sandbox`, `@zenera/neo`, `@zenera/engine`) succeed and appear live on npmjs.com.
    - When the loop reaches `@zenera/<new>`, npm rejects OIDC authentication for the unknown package with `npm error code ENEEDAUTH` (`You need to authorize this machine using npm login`), aborting the step immediately.
    - All packages ordered after `@zenera/<new>` (such as `@zenera/cli`, `@zenera/rag`, `@zenera/gym`, `@zenera/meta`), `gh release create`, and the `images` job never run, leaving the release half-published until the new package is published manually, Trusted Publisher is added, and `workflow_dispatch` re-runs the same tag (skipping already-published workspaces via `npm view`).

### Failure Mode C: Dirty `dist` / `prepack` Build Failure or Post-Publish Tarball Wait Timeout (`images`)

- **Cause:** Two related operational failure points exist around tarball creation and registry-to-image propagation:
    1. **Tarball / `prepack` failure (`npm pack --dry-run`):** Every workspace declares `"prepack": "tsc -b"`, and `@zenera/cli` / `@zenera/sandbox` also run tests or checks tying generated Dockerfiles (`agent-runtime.Dockerfile`, `sandbox-base.Dockerfile`) to source code. If a TypeScript build or workspace `files` packaging rule breaks on clean checkout, `npm pack --dry-run $(node scripts/release.mjs workspaces)` fails before publishing starts.
    2. **npm CDN propagation stall (`Wait for the packages on npm`):** Even after `publish` completes, npm CDN can briefly return metadata from `npm view <pkg>@<ver> dist.tarball` before `curl -fsSLI` receives `200 OK` on the `.tgz` artifact (or a canceled/partial publish leaves one of the `8` runtime dependencies missing). Also note `Makefile` (`make patch`/`make minor`) uses `set -e` and polls `npm view <last-pkg>@<version>` (which targets `@zenera/meta` at index 10) for up to `1200s`.
- **What You Observe:**
    - In `Wait for the packages on npm` (`zenera-agent-runtime` matrix leg), the runner sleeps in `10s` intervals up to `120` attempts (`20 minutes`) per package and eventually exits `1` with `<pkg>@<version> is not on npm`.
    - Meanwhile, `zenera-sandbox` runs independently (`fail-fast: false`) and either pushes `base-<N>` or prints `already pushed: ghcr.io/zenera-ai/zenera-sandbox:<tag>`. Because the npm packages and GitHub Release already succeeded, `zen` continues working by falling back to local container builds until the `Release` workflow is re-dispatched for that tag.
