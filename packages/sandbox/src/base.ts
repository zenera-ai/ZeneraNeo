import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrepareOptions } from './contract.ts';
import type { Runner } from './process.ts';

// ---------------------------------------------------------------------------
// The sandbox base image
//
// What every project's sandbox/Dockerfile used to install itself — Python,
// Node, the libraries agents' scripts reach for, and zen page's browser — built
// once and published as ghcr.io/zenera-ai/zenera-sandbox:<SANDBOX_BASE_VERSION>
// (CI, RELEASE.md). A project's Dockerfile starts `FROM` it and adds only its
// own needs, so a new project pulls a few layers instead of running npm for
// minutes.
//
// zen is not in it. The base is versioned on its own and changes only when what
// it holds changes, so a zen release leaves the base, and every project layer
// built on it, cached. zen reaches a sandbox from its release's runtime image
// instead: mounted read-only into a podman sandbox (engine sandbox.ts), copied
// into an agent image (cli container.ts). Older bases were tagged with the zen
// they held (`:1.3.45`); `zen check --fix` moves a project off them.
//
// When the image cannot be pulled (offline, air-gapped, not public yet), the
// build makes it here from the same Dockerfile and tags it as the name the
// project asked for — slower, never broken.
// ---------------------------------------------------------------------------

/**
 * The base's version, its tag. Bump it with every change to sandboxBaseDockerfile(): CI publishes
 * a tag once and never again, and projects move to the new one on `zen check --fix`.
 */
export const SANDBOX_BASE_VERSION = 'base-3';

export const SANDBOX_BASE_REPO = 'ghcr.io/zenera-ai/zenera-sandbox';

/** `FROM [--platform=…] ghcr.io/zenera-ai/zenera-sandbox:<version>`: the version is the tag. */
const BASE_FROM =
    /^\s*FROM\s+(?:--platform=\S+\s+)?ghcr\.io\/zenera-ai\/zenera-sandbox:([^\s@]+)/gim;

/**
 * The Playwright whose browser the base carries, for `zen page`: the version @zenera/browser pins
 * (a test keeps them equal), since a Playwright drives only the browser build it was made for.
 */
export const PLAYWRIGHT_VERSION = '1.65.1';

/**
 * The uv the base carries: Python packages are installed with `uv pip install`, which fetches
 * them in parallel (pip fetches one at a time, a few minutes for a data stack on a slow link).
 */
export const UV_VERSION = '0.13.12';

/** Where the base keeps that browser; an ENV of the image, so every command finds it. */
export const PLAYWRIGHT_BROWSERS_PATH = '/opt/ms-playwright';

/** Where the base keeps the real uv; `uv` on PATH is UV_SHIM in front of it. */
export const UV_REAL = '/usr/local/libexec/uv/uv';

/**
 * `uv` as the base runs it. uv has no `--user` and, unlike pip, does not fall back to the user's
 * own site-packages when the system's is not writable, so a model writing `uv pip install pandas`
 * (or the `pip install --user` habit, as `uv pip install --user`) as an unprivileged user would
 * be refused. This puts such an install where pip would: under ~/.local, which the session's
 * home keeps and python finds. A location asked for (`--prefix`, `--target`, `--python`,
 * `--system`) and every other command go to uv unchanged; with a virtual environment active,
 * uv installs into it (UV_SYSTEM_PYTHON, the base's default, would send it to the system's).
 * No single quote anywhere: the Dockerfile writes it with printf '…'.
 */
export const UV_SHIM = `#!/bin/sh
# The zen sandbox base: uv pip install as pip would do it, into ~/.local when the system
# site-packages is not writable or --user is given (uv has neither). The real uv: ${UV_REAL}.
real=${UV_REAL}
# An active virtual environment is where uv installs, as pip does: UV_SYSTEM_PYTHON would
# otherwise send every install to the system Python.
if [ -n "\${VIRTUAL_ENV:-}" ]; then
    exec env -u UV_SYSTEM_PYTHON "$real" "$@"
fi
if [ "$1" = pip ] && [ "$2" = install ]; then
    user= located=
    for a do
        shift
        case "$a" in
            --user) user=1; continue ;;
            --prefix|--prefix=*|--target|--target=*|-t|--python|--python=*|-p|--system) located=1 ;;
        esac
        set -- "$@" "$a"
    done
    if [ -z "$located" ] && { [ -n "$user" ] || [ ! -w "$(python3 -c "import site; print(site.getsitepackages()[0])")" ]; }; then
        shift 2
        exec "$real" pip install --prefix "\${HOME:-/tmp}/.local" "$@"
    fi
fi
exec "$real" "$@"
`;

/** A text as the printf arguments of a Dockerfile RUN, one quoted line each. */
function printfLines(text: string): string {
    if (text.includes("'")) throw new Error('a printf-written file cannot hold a single quote');
    return text
        .trimEnd()
        .split('\n')
        .map((line) => `        '${line}' \\\n`)
        .join('');
}

const REAL_EXECUTABLE = `-c 'import os, sys; print(os.path.realpath(sys.executable))'`;

/**
 * Shell that fails unless `python` and `python3` are both on PATH and are one interpreter:
 * a script's `#!/usr/bin/env python` must run where `uv pip install` put its packages.
 * Every image zen builds passes it (the base, a project's sandbox image, an agent image).
 */
export const SAME_PYTHON_CHECK =
    `p3="$(python3 ${REAL_EXECUTABLE})" && test -n "$p3" ` +
    `&& test "$(python ${REAL_EXECUTABLE})" = "$p3"`;

/**
 * The base image's Dockerfile, SANDBOX_BASE_VERSION's content.
 * packages/sandbox/sandbox-base.Dockerfile is this, kept in step by a test.
 */
export function sandboxBaseDockerfile(): string {
    return `# Generated from sandboxBaseDockerfile() in src/base.ts - edit that, then run
# \`npm run sandbox-base:dockerfile -w packages/sandbox\`. The base every zen project's
# sandbox/Dockerfile starts FROM: ${SANDBOX_BASE_REPO}:${SANDBOX_BASE_VERSION}. Bump
# SANDBOX_BASE_VERSION with every change. zen is not here: a sandbox gets it from zen's runtime.
#
# Python and Node both, because an agent asked to look at a repository does not
# get to choose which one it finds.

FROM docker.io/library/node:24-bookworm-slim AS node
FROM ghcr.io/astral-sh/uv:${UV_VERSION} AS uv
FROM docker.io/library/python:3.14-slim-bookworm

# uv installs Python packages: \`uv pip install <pkg>\` into the system Python, or into ~/.local
# for a user who cannot write it (and for \`--user\`), as pip would: \`uv\` on PATH is a script
# that adds \`--prefix ~/.local\` then. It never downloads a Python of its own, and keeps no
# cache: installed files are copies, not links into one. pip stays, for Dockerfiles that call it.
COPY --from=uv /uv /uvx /usr/local/libexec/uv/
RUN printf '%s\\n' \\
${printfLines(UV_SHIM)}        > /usr/local/bin/uv \\
    && chmod 755 /usr/local/bin/uv \\
    && ln -s /usr/local/libexec/uv/uvx /usr/local/bin/uvx
ENV UV_SYSTEM_PYTHON=1 UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy UV_NO_CACHE=1

# Command-line tools agents reach for first: fetching, JSON, searching, archives (zip, xz, bzip2,
# zstd, 7z), what a file is (file), PDFs (pdftotext, pdftoppm, qpdf) and SQLite. Debian's 7zip
# installs \`7zz\`; \`7z\` is what agents type.
RUN apt-get update \\
    && apt-get install -y --no-install-recommends ca-certificates curl jq ripgrep \\
       unzip zip xz-utils bzip2 zstd 7zip file poppler-utils qpdf sqlite3 \\
    && ln -s /usr/bin/7zz /usr/local/bin/7z \\
    && rm -rf /var/lib/apt/lists/*

# Copy Node.js runtime and global modules from official Node image
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/include/node /usr/local/include/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules

# Symlink npm and npx executables
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \\
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# The third-party libraries of @zenera/{cli,engine,neo,rag,view}, from when zen itself was
# installed here: agents' scripts may still require() them through NODE_PATH.
RUN npm install -g \\
    "@anthropic-ai/sdk@^0.120.0" \\
    "@apidevtools/swagger-parser@^12.0.0" \\
    "@google/genai@^2.30.0" \\
    "@inkjs/ui@^2.0.0" \\
    "@lancedb/lancedb@^0.38.0" \\
    "@openrouter/sdk@^1.4.25" \\
    "@types/hast@^3.0.5" \\
    "google-auth-library@^10.0.0" \\
    "graphology@^0.26.0" \\
    "ink@^7.1.1" \\
    "lowlight@^3.3.0" \\
    "mermaid@^12.2.0" \\
    "openai@^6.0.0" \\
    "react@^19.2.8" \\
    "rehype-sanitize@^6.0.0" \\
    "rehype-slug@^6.0.0" \\
    "remark-frontmatter@^5.0.0" \\
    "remark-gfm@^4.0.1" \\
    "remark-parse@^11.0.0" \\
    "remark-rehype@^11.1.2" \\
    "unified@^11.0.5" \\
    "yaml@^2.9.1" \\
    "yauzl@^3.4.0" \\
    "yazl@^3.3.1" \\
    "zod@^4.6.7"

# The html-page skill's build (/skills/html-page/scripts/build.ts): it type-checks a page's
# app.tsx, bundles it with React and the skill's kit, and writes the page as one index.html.
RUN npm install -g \\
    "esbuild@^0.28.2" \\
    "typescript@^5.9.3" \\
    "react@^19.2.8" \\
    "react-dom@^19.2.8" \\
    "@types/react@^19.2.18" \\
    "@types/react-dom@^19.2.3"

# A browser for \`zen page\` (the html-page skill's check: a page's errors, screenshots, clicks):
# Chromium's headless shell and the libraries it needs, for the Playwright @zenera/browser pins, and
# fonts so text and emoji draw as on a desktop.
ENV PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH}
RUN npx -y "playwright-core@${PLAYWRIGHT_VERSION}" install --with-deps --only-shell chromium \\
    && apt-get install -y --no-install-recommends \\
       fonts-liberation fonts-noto-core fonts-noto-color-emoji \\
    && rm -rf /var/lib/apt/lists/* /root/.npm

# Libraries agents' scripts commonly reach for: HTTP clients, JSON Schema validation, YAML,
# dates, HTML. \`python\` and \`python3\` must be one interpreter, the one uv installs into.
# Global npm packages resolve for require() through NODE_PATH; ESM import does not read it
# (built-in fetch needs nothing).
RUN uv pip install \\
        "requests>=2.32,<3" \\
        "jsonschema>=4,<5" \\
        "pyyaml>=6,<7" \\
        "python-dateutil>=2.9,<3" \\
        "beautifulsoup4>=4.12,<5" \\
    && ${SAME_PYTHON_CHECK} \\
    && python -c "import bs4, dateutil, jsonschema, requests, yaml" \\
    && npm install -g "axios@^1"
ENV NODE_PATH=/usr/local/lib/node_modules

# The data stack agents install most (analysis, charts, images, HTML/XML). Installed at run time
# it lands in the container's own filesystem, which is thrown away, so every turn fetched it again.
RUN uv pip install \\
        "numpy>=2,<3" \\
        "pandas>=3.1,<4" \\
        "scipy>=1.14,<2" \\
        "matplotlib>=3.9,<4" \\
        "pillow>=11,<14" \\
        "lxml>=5,<7" \\
    && python -c "import numpy, pandas, scipy, matplotlib, PIL, lxml"

# Package caches go to /tmp, never HOME: a session's sandbox HOME is kept with the chat, and a
# download cache there (hundreds of MB after one npm install) counts against the user's storage.
# uv keeps none (UV_NO_CACHE above).
ENV npm_config_cache=/tmp/.npm PIP_NO_CACHE_DIR=1

LABEL zenera.sandbox-base=${SANDBOX_BASE_VERSION} \\
      org.opencontainers.image.source=https://github.com/zenera-ai/ZeneraNeo
`;
}

/** The base images a Dockerfile starts FROM, as `{ image, version }`. */
export function sandboxBasesOf(dockerfile: string): { image: string; version: string }[] {
    const found = new Map<string, string>();
    for (const match of dockerfile.matchAll(BASE_FROM)) {
        const version = match[1]!;
        found.set(`${SANDBOX_BASE_REPO}:${version}`, version);
    }
    return [...found].map(([image, version]) => ({ image, version }));
}

const PULL_MS = 600_000;
const BUILD_MS = 1_800_000;

/**
 * Puts every zenera base image the Dockerfile names on the engine: present, pulled, or — when
 * the pull fails — built here and tagged as that name, so the project's own build finds it.
 * A base that cannot be built either is left to the project's build to report.
 */
export async function ensureSandboxBases(
    engine: string,
    run: Runner,
    dockerfilePath: string,
    opts: PrepareOptions = {},
): Promise<void> {
    let text: string;
    try {
        text = readFileSync(dockerfilePath, 'utf8');
    } catch {
        return;
    }
    const say = (line: string): void => opts.onProgress?.(line);
    for (const { image } of sandboxBasesOf(text)) {
        const present = await run(engine, ['image', 'exists', image], { timeoutMs: 30_000 });
        if (present.code === 0) {
            continue;
        }
        say(`pulling the sandbox base ${image}`);
        const pulled = await run(engine, ['pull', image], {
            timeoutMs: PULL_MS,
            signal: opts.signal,
        });
        if (pulled.code === 0) {
            say(`  pulled ${image}`);
            continue;
        }
        const why = (pulled.stderr.trim() || `exit ${pulled.code}`).split('\n').at(-1)!;
        say(`  could not pull it (${why.slice(0, 200)})`);
        say(`  building it here instead (several minutes, once)`);
        // Whatever tag the project names, this is the current base: an old one is not kept.
        const ctx = mkdtempSync(join(tmpdir(), 'zen-sandbox-base-'));
        try {
            writeFileSync(join(ctx, 'Dockerfile'), sandboxBaseDockerfile());
            const built = await run(
                engine,
                ['build', '--tag', image, '--file', join(ctx, 'Dockerfile'), ctx],
                { timeoutMs: BUILD_MS, signal: opts.signal },
            );
            if (built.code !== 0) {
                say(`  building the base failed too; the project's build will say why`);
            }
        } finally {
            rmSync(ctx, { recursive: true, force: true });
        }
    }
}
