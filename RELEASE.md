# Releasing

Six packages are published from this repository:

| package                               | what it is                         | installed as            |
| ------------------------------------- | ---------------------------------- | ----------------------- |
| [`@zenera/neo`](packages/neo)         | the library                        | a dependency            |
| [`@zenera/engine`](packages/engine)   | runs a project: keys, sandbox, run | a dependency of the CLI |
| [`@zenera/view`](packages/view)       | the live file viewer (`zen view`)  | a dependency of the CLI |
| [`@zenera/browser`](packages/browser) | a page in a browser (`zen page`)   | a dependency of the CLI |
| [`@zenera/cli`](packages/cli)         | the `zen` command                  | `npm i -g @zenera/cli`  |
| [`@zenera/meta`](packages/meta)       | the `zen meta` subcommand          | `npm i -g @zenera/meta` |
| [`@zenera/gym`](packages/gym)         | the `zen gym` subcommand           | `npm i -g @zenera/gym`  |
| [`@zenera/rag`](packages/rag)         | the `zen rag` subcommand + tools   | `npm i -g @zenera/rag`  |

The repository root is `private: true` and is never published.

Nothing lists them by hand: [scripts/release.mjs](scripts/release.mjs) takes every
directory under `packages/` whose `package.json` is not `private`, and sorts them so a
package comes after the siblings it depends on. `node scripts/release.mjs workspaces`
prints that list as `-w` flags (`--paths` for bare directories), and the pack and publish
commands use it. To publish a new package, drop `"private": true` from it and follow
[Adding a new package](#adding-a-new-package) - its first version is published by hand,
because CI's credential does not exist until the package does.

## The strategy in one paragraph

**Versions move in lockstep, a git tag is the release, and CI does the publishing.**
The packages depend on each other by range, so their versions are always identical:
one number, one tag, one release. `npm run release -- patch` writes the numbers and cuts
the tag; pushing the tag starts the `Release` workflow, which re-runs every check, proves
the tag matches the tree, and publishes each package after the siblings it depends on.
Nothing reaches npm from a laptop.

Two rules the tooling exists to enforce:

- **Order.** A package is published after everything it depends on: `@zenera/neo`, then
  `@zenera/cli`, then the subcommand packages that depend on both. Out of order, a package
  ships asking for a sibling version that does not exist yet.
- **The dependency ranges.** When the version moves, every internal `"@zenera/*": "^x.y.z"`
  must move with it. `npm version --workspaces` does _not_ do this - it bumps each
  workspace and leaves every dependent pointing at the old version. That is the whole
  reason [scripts/release.mjs](scripts/release.mjs) exists.

## Cutting a release

```bash
git switch main && git pull
npm run release:check          # format, typecheck, offline tests, pack dry-run
npm run release -- patch       # minor | major | 1.4.0 are also accepted
git push --follow-tags
```

`make patch` (or `make minor`) does all of the above, pushes only the new tag, then waits - printing as it
goes - until the new version is `latest` on npm.

**One tag at a time.** `--follow-tags` pushes every unpushed tag, so bumping twice before
pushing starts two workflow runs at once; they race to write the same packument and the
registry answers `409 Failed to save packument`, leaving a release half published. The
workflow now has a `concurrency: release` group, but do not rely on it - push the tag you
meant to cut.

`npm run release -- patch`:

1. refuses to run on a dirty tree, or if the packages are already out of lockstep,
   or if the tag already exists;
2. writes the new version into every `package.json` and rewrites every internal
   `@zenera/*` range;
3. refreshes `package-lock.json`;
4. commits `release: vX.Y.Z` and annotates the tag `vX.Y.Z`.

Add `--dry-run` to see the numbers it would write and have it put the files back.
**`--dry-run` restores the package manifests with `git checkout --`, so uncommitted edits
to them are lost.** Add `--no-tag` to commit without tagging.

Pushing the tag is what publishes. Until then nothing has left the machine.

## What CI does

[.github/workflows/release.yml](.github/workflows/release.yml) runs on any `v*.*.*` tag
(and on `workflow_dispatch` with a tag name, to re-run a failed release):

1. `node scripts/release.mjs verify <tag>` - the tag must name the version in every
   package, and each internal `@zenera/*` range must match it. A mismatched tag fails
   here, before anything is published.
2. `format:check`, `typecheck`, `vitest run --exclude '**/live-*'`.
   Live tests need real provider credentials and are excluded rather than skipped, so a
   missing key cannot pass as green.
3. `npm pack --dry-run` for every package.
4. one `npm publish -w <dir> --access public --tag next` per package, in dependency order,
   **skipping any `name@version` the registry already has** - so re-running a partially
   failed release finishes it instead of dying on the first already-published package.
   The new version goes out under the `next` dist-tag: `npm install` still gets the old
   `latest`, so a release that stops half-way is invisible to users.
5. `gh release create <tag> --generate-notes`.
6. `node scripts/release.mjs status <tag>`, written to the run's summary - also when an
   earlier step failed. One line per package: on npm or missing, and which run built it.
7. Job `promote`: moves `latest` to the new version on every package, **only when `status`
   says `COMPLETE`** - every package on npm, each built by this workflow from this tag - and
   never backwards or to a deprecated version. Its own job, so _Re-run failed jobs_ repeats
   only the label move. See [Fixing a bad release](#fixing-a-bad-release) for its exit codes.
8. Job `images` (one per image): once npm serves the version, builds for linux/amd64 and
   linux/arm64 and pushes (skipped when already pushed):

- `ghcr.io/zenera-ai/zenera-agent-runtime:<version>` from `packages/cli/agent-runtime.Dockerfile`:
  `zen server build` copies the agent runtime from it instead of installing and compiling it,
  and a podman sandbox mounts it for its `zen` (`/opt/zenera/path/zen`);
- `ghcr.io/zenera-ai/zenera-sandbox:<base version>` from `packages/sandbox/sandbox-base.Dockerfile`:
  the base new projects' `sandbox/Dockerfile` starts `FROM` (Python, Node, the npm packages, no
  zen), so `zen init`/`zen check` pull it instead of installing for minutes. Its tag is
  `SANDBOX_BASE_VERSION` (`packages/sandbox/src/base.ts`, e.g. `base-1`), read off the
  Dockerfile's `zenera.sandbox-base` label: a release that did not change the base pushes
  nothing for it. **Changing the base means bumping `SANDBOX_BASE_VERSION`** (a test pins the
  Dockerfile's hash to it), or the new content never ships.

If this job fails, nothing breaks: zen builds either image itself, just slower. Re-run the
workflow with the tag.

> **Both images must be public.** Each first push creates a private package on ghcr:
> _github.com/orgs/zenera-ai/packages → zenera-agent-runtime / zenera-sandbox → Package
> settings → Change visibility → Public_ (once each). Until then, pulls fail and zen builds
> them itself.
>
> The Dockerfiles are generated: edit `agentRuntimeDockerfile()` (`packages/cli/src/container.ts`)
> or `sandboxBaseDockerfile()` (`packages/sandbox/src/base.ts`), then
> `npm run agent-runtime:dockerfile -w packages/cli` / `npm run sandbox-base:dockerfile -w
packages/sandbox` (a test fails while they differ).

> **CI has no npm token.** `NPM_TOKEN` is unset; the workflow authenticates with npm
> **trusted publishing** (OIDC, `id-token: write` + npm >= 11.5.1), which also signs a
> provenance statement automatically - the repository is public, so npm accepts it.
> The `promote` job moves dist-tags the same way, which npm allows only when the package's
> trusted publisher has **Allow npm dist-tag** turned on (npm >= 11.21.0). Without it, promote
> stops with a hint to check that setting, and `latest` stays on the previous release.
>
> **A package npm has never seen has no trusted publisher, so its first version cannot be
> published by CI.** The run fails with `npm error code ENEEDAUTH`
> (`You need to authorize this machine using npm login`) exactly where the new package's
> turn comes up - and the publish loop stops there, so every package after it in the
> order is left unpublished too. See [Adding a new package](#adding-a-new-package).

Every package has a `prepack: tsc -b`, so a stale or missing `dist` cannot be published.
None ships `src`, and the `.js.map` / `.d.ts.map` files are excluded with it - their
`../src/*.ts` references would not resolve inside the tarball. Maps are still emitted into
`dist` for local work; they are only kept out of the published files.

## Adding a new package

A new package's first version cannot come from CI (see above), and it has to exist on npm
**before** the tag is pushed - otherwise CI publishes the packages ahead of it, dies on it,
and leaves the rest of the release unpublished. Its first version is the next release, so
bootstrap it between cutting the tag and pushing it:

```bash
npm view @zenera/<new> version               # E404: npm has never seen it
npm run release:check
npm run release -- patch                     # commits + tags vX.Y.Z; nothing pushed yet
npm login                                    # once per machine; 2FA prompts for an OTP
npm publish -w packages/<new> --access public
```

Then, on npmjs.com: _@zenera/<new> → Settings → Trusted Publisher → GitHub Actions_,
repository `zenera-ai/ZeneraNeo`, workflow `release.yml`, environment `npm`. Now push
the tag (`git push origin vX.Y.Z`); CI skips the package as already published and
releases the rest. Every later release goes through CI like the others.

- Publish from the release commit, so the new package carries the tagged version and
  ranges. Until CI publishes its siblings a few minutes later, its `@zenera/*` ranges
  point at versions not on npm yet - harmless, nothing installs it directly in that window.
- Forgot, and CI already died on `ENEEDAUTH`? Publish it by hand from the tag
  (`git switch --detach vX.Y.Z`), add the trusted publisher, then re-run the workflow
  with the same tag - it finishes the rest.
- The release that brings a new package is never promoted by CI: the hand-published version
  has no provenance, so `status` says `UNVERIFIED` and `promote` stops (exit 3). Check the
  status table - only the new package should be `by-hand` - then move `latest` by hand
  (the loop in [Fixing a bad release](#fixing-a-bad-release), with the new version). From the
  next release on, CI publishes the package and promotes it like the others.

## First Gym publication

Bootstrap `@zenera/gym` using [Adding a new package](#adding-a-new-package):
publish `packages/gym` from the release commit, configure its trusted publisher,
then push the tag so CI releases the matching CLI and remaining packages.

## Publishing by hand

When CI cannot ([release:publish](package.json) is the same command):

```bash
npm login                                    # once per machine; 2FA prompts for an OTP
npm run release:check
npm run release:publish                      # under `next`; or: npm publish -w packages/<new> --access public
node scripts/release.mjs status vX.Y.Z       # every package on npm?
npm_config_otp=<code> node scripts/release.mjs promote vX.Y.Z   # move `latest`
```

`promote` runs `npm dist-tag add` without a terminal, so pass the 2FA code through
`npm_config_otp`. A version published from a laptop has no provenance, so `promote` stops at
`UNVERIFIED` (exit 3): check the table, then move `latest` with the loop in
[Fixing a bad release](#fixing-a-bad-release).

- A bare `npm publish` at the root fails - the root is private. Always name a workspace.
- Publish in dependency order; `release.mjs workspaces` already emits it.
- The version must be the one the tag names, or the tree is no longer in lockstep.
- In the VS Code terminal sandbox `npm pack`/`npm publish` fail with `EPERM` on
  `~/.npm/_cacache/tmp`. Add `--cache "$TMPDIR/npm-cache"`, or run in a normal terminal.

## Fixing a bad release

npm packages are immutable - a published version is never replaced.

`node scripts/release.mjs status vX.Y.Z` shows where a release stands, read-only: one line per
package (on npm or missing, built by which run, where `latest` points). It and `promote` exit
with the same codes:

| exit | means                                                             | who acts |
| ---- | ----------------------------------------------------------------- | -------- |
| 0    | complete (status) / promoted or already promoted (promote)        | nobody   |
| 1    | could not tell: network, registry or git error - never "missing"  | retry    |
| 2    | packages missing, or promote moved only some labels               | re-run   |
| 3    | a package has no provenance, or it names another repo/ref/commit  | a person |
| 4    | refused: `latest` is newer than this release, or it is deprecated | a person |

- **The workflow failed before publishing:** fix, then re-run the workflow from the
  Actions tab with the same tag. Nothing was published, the tag is still good.
- **Some packages published and a later one failed (exit 2):** users see nothing - the new
  version is only under `next`. _Re-run failed jobs_ on the run. The publish step skips what
  is already on the registry and publishes the rest; promote then moves `latest`.
    - Too old to re-run? Dispatch the workflow with **Use workflow from: `vX.Y.Z`** - the tag,
      not `main`. The provenance names the workflow's ref and commit, so a dispatch from
      `main` builds the tag's tree under `main`'s name: `status` says `UNVERIFIED` and
      promote stops.
    - Tags cut before the promote gate (v1.4.3 and older) carry the old workflow. It publishes
      straight to `latest` with no promote gate. Do not re-run or dispatch those from their own
      tag; cut a new patch instead.
    - The workflow itself is broken? Fix it on `main` and cut the next patch; leave the
      half release behind. It is only under `next`, so nobody installed it -
      `npm deprecate` its versions to keep them out of the way.
- **Promote moved only some labels (exit 2):** _Re-run failed jobs_ on the run. Packages already
  on the new `latest` are skipped; the rest move.
- **`UNVERIFIED` (exit 3):** promote moved nothing. The status table names the package and what
  is wrong (no provenance, or another repository, ref or commit). A person decides; if the
  version is good, move `latest` with the loop below.
- **A broken version is live:** a person takes it back, on every package together:

    ```bash
    good=1.4.3                                  # the last good version
    for dir in $(node scripts/release.mjs workspaces --paths); do
        npm dist-tag add "$(node -p "require('./$dir/package.json').name")@$good" latest
    done
    # then, for every package: npm deprecate @zenera/<pkg>@<bad> "<reason>"
    ```

    Then cut the next patch. Deprecating matters: `promote` refuses a deprecated version, so a
    re-run of the bad tag cannot make it `latest` again. Moving `latest` back only changes new
    installs - whoever already installed the bad version keeps it until the patch. A package new
    in the bad release has no earlier version: deprecate it only. Only reach for
    `npm unpublish` within 72 hours and when nothing depends on the version.

Never move a tag that CI has already consumed.

## Checklist

- [ ] `main` is green and pulled
- [ ] READMEs and [docs/](docs) match the code being shipped
- [ ] package READMEs use **absolute** GitHub URLs (relative links break on npmjs.com)
- [ ] breaking changes → `major`; new surface → `minor`; fixes → `patch`
- [ ] `npm run release:check` passes
- [ ] `npm run release -- <bump>`
- [ ] a package new to npm? publish it by hand now - [Adding a new package](#adding-a-new-package)
- [ ] `git push --follow-tags` - exactly one new tag
- [ ] the `Release` workflow's `publish` and `promote` jobs are green, and
      `node scripts/release.mjs status vX.Y.Z` says `COMPLETE`
- [ ] `npm i -g @zenera/cli@latest && zn --version` from outside the repo
