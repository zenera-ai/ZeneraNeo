# Sandbox base build record

## OPS-4 Implementation Status

This document records the implementation of OPS-4 (Pin the Sandbox Image), which aims to make sandbox image builds reproducible by pinning base images, dependencies, and recording build inputs.

### Implemented (✅)

| Item | Implementation |
| --- | --- |
| **FROM images pinned by digest** | Node, uv, and Python base images are pinned with immutable SHA256 digests in `src/base.ts` |
| **Debian apt packages** | Pinned to a dated snapshot (`20261220T000000Z`) from `snapshot.debian.org` |
| **npm packages** | Exact versions in `sandbox-npm/package.json`; transitive versions and integrity hashes in `sandbox-npm/package-lock.json`; installed via `npm ci` |
| **Python packages** | Exact versions in `sandbox-python.in`; resolved versions and cryptographic hashes in `sandbox-python.lock`; installed via `uv pip sync --require-hashes` |
| **Version enforcement** | Test in `base.test.ts` enforces that Dockerfile changes bump `SANDBOX_BASE_VERSION` |

### Remaining Issue (⚠️ - Resolved in base-14)

**uv layer reproducibility (prior to base-14)**: Despite normalization attempts (`touch -d '@0'` on timestamps), the layer that copies uv binaries with `--mount=from=uv` and `cp -p` could differ between builds. This was a known limitation where Docker/Podman layer metadata may include non-deterministic information even with file timestamp normalization.

**Fix applied in base-14**: Changed from `--mount=from=uv` with `cp -p` to `COPY --from=uv`, which is more deterministic. **Verified**: Two builds of base-14 produced identical manifest and config digests. The reproducibility issue is resolved.

### Known Limitations (ℹ️)

| Item | Why it cannot be fully pinned | Cost of leaving it unpinned |
| --- | --- | --- |
| **Playwright's Chromium and FFmpeg** | Playwright's CDN URLs include the version but archive bytes are not independently hashed here | A CDN replacement could change the binary, though unlikely for a given version |
| **apt package versions** | Debian snapshot provides time-bound reproducibility but not per-package hash verification | Security patches in the snapshot timeframe could change package versions |

## Pinned inputs

| Input | Pinned value |
| --- | --- |
| Node image | `docker.io/library/node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202` |
| uv image | `ghcr.io/astral-sh/uv:0.13.12@sha256:9a080616fc96583cc7014041433121eec66b0e00d255a25b4d9ba81397716fbb` |
| Python image | `docker.io/library/python:3.14-slim-bookworm@sha256:4d84f2ac464feeb211ba2fdc3e8766446938404b01ab71b16171404119d20b85` |
| Debian repositories | Snapshot `20261220T000000Z` |
| npm dependencies | Exact direct versions in `sandbox-npm/package.json`; transitive versions and integrity hashes in `sandbox-npm/package-lock.json`, installed by `npm ci` |
| Python dependencies | Exact direct versions in `sandbox-python.in`; resolved versions and hashes in `sandbox-python.lock`, installed by `uv pip sync --require-hashes` |
| uv copy method | `COPY --from=uv` (changed from `--mount=from=uv` with `cp -p` in base-14 for improved reproducibility) |

## How to check if two builds match

### Method 1: Compare image digests

```bash
# Build the image twice with --no-cache --provenance=false
docker buildx build --no-cache --provenance=false -f sandbox-base.Dockerfile -t test-1 .
docker buildx build --no-cache --provenance=false -f sandbox-base.Dockerfile -t test-2 .

# Compare image IDs
docker inspect test-1 --format '{{.Id}}'
docker inspect test-2 --format '{{.Id}}'
```

If the IDs match, the builds are reproducible for that platform and inputs.

### Method 2: Compare layer digests

```bash
docker buildx imagetools inspect ghcr.io/zenera-ai/zenera-sandbox:base-13 --format '{{json .Manifest}}'
```

The manifest digest uniquely identifies the image. A re-run of the same tag should produce the same digest if builds are reproducible.

### Method 3: Compare root filesystem layers

```bash
docker image inspect test-1 --format '{{json .RootFS.Layers}}'
docker image inspect test-2 --format '{{json .RootFS.Layers}}'
```

Matching layer digests indicate identical filesystem layers.

## Historical build comparison

### base-12 (before fix)

Two `linux/amd64` builds of `base-12` were run with `--no-cache --provenance=false`. Their image IDs differed due to the uv copy layer issue:

| Build | Image ID |
| --- | --- |
| one | `sha256:23ddc7fd97b166e0bd20799490713f5a300acaaff06bccb7ee73afa8b314e5b5` |
| two | `sha256:01624bac1f5f8708d9586510ea263cb12730df29f2f89cc1b89c9fb399df3efd` |

The first six root filesystem layers matched. The seventh (uv copy layer) differed.

### base-14 (after fix)

Two `linux/amd64` builds of `base-14` were run with `--no-cache --provenance=false`. Both builds produced identical digests:

| Build | Manifest Digest | Config Digest |
| --- | --- | --- |
| one | `sha256:46171615d5fa169004009bd3acade0bd36c261c5e3d5218138429da602f65d78` | `sha256:587a40d7238290f63fffbd3dcb77217a541bb24ac0fe0b035137d1a984c5529a` |
| two | `sha256:46171615d5fa169004009bd3acade0bd36c261c5e3d5218138429da602f65d78` | `sha256:587a40d7238290f63fffbd3dcb77217a541bb24ac0fe0b035137d1a984c5529a` |

**Conclusion**: The change from `--mount=from=uv` with `cp -p` to `COPY --from=uv` successfully resolved the reproducibility issue. The builds are now reproducible.

| Build | Image ID |
| --- | --- |
| one | `sha256:23ddc7fd97b166e0bd20799490713f5a300acaaff06bccb7ee73afa8b314e5b5` |
| two | `sha256:01624bac1f5f8708d9586510ea263cb12730df29f2f89cc1b89c9fb399df3efd` |

The first six root filesystem layers matched. The seventh (uv copy layer) differed. This is the known reproducibility issue documented above. Future builds with improved normalization or alternative approaches may resolve this.
