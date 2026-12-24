# Generated from sandboxBaseDockerfile() in src/base.ts - edit that, then run
# `npm run sandbox-base:dockerfile -w packages/sandbox`. The base every zen project's
# sandbox/Dockerfile starts FROM: ghcr.io/zenera-ai/zenera-sandbox:base-14. Bump
# SANDBOX_BASE_VERSION with every change. zen is not here: a sandbox gets it from zen's runtime.
#
# Python and Node both, because an agent asked to look at a repository does not
# get to choose which one it finds.

FROM docker.io/library/node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node
FROM ghcr.io/astral-sh/uv:0.13.12@sha256:9a080616fc96583cc7014041433121eec66b0e00d255a25b4d9ba81397716fbb AS uv
FROM docker.io/library/python:3.14-slim-bookworm@sha256:4d84f2ac464feeb211ba2fdc3e8766446938404b01ab71b16171404119d20b85

# Resolve Debian and Playwright's --with-deps packages against one dated snapshot.
RUN sed -i \
        -e 's#deb.debian.org/debian-security#snapshot.debian.org/archive/debian-security/20261220T000000Z#g' \
        -e 's#deb.debian.org/debian#snapshot.debian.org/archive/debian/20261220T000000Z#g' \
        /etc/apt/sources.list.d/debian.sources \
    && printf '%s\n' 'Acquire::Check-Valid-Until "false";' > /etc/apt/apt.conf.d/99snapshot \
    && touch -d '@0' /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list.d \
        /etc/apt/apt.conf.d/99snapshot /etc/apt/apt.conf.d /etc/apt /etc

# uv installs Python packages: `uv pip install <pkg>` into the system Python, or into ~/.local
# for a user who cannot write it (and for `--user`), as pip would: `uv` on PATH is a script
# that adds `--prefix ~/.local` then. It never downloads a Python of its own, and keeps no
# cache: installed files are copies, not links into one. pip stays, for Dockerfiles that call it.
COPY --from=uv /uv /uvx /usr/local/libexec/uv/
RUN printf '%s\n' \
        '#!/bin/sh' \
        '# The zen sandbox base: uv pip install as pip would do it, into ~/.local when the system' \
        '# site-packages is not writable or --user is given (uv has neither). The real uv: /usr/local/libexec/uv/uv.' \
        'real=/usr/local/libexec/uv/uv' \
        '# An active virtual environment is where uv installs, as pip does: UV_SYSTEM_PYTHON would' \
        '# otherwise send every install to the system Python.' \
        'if [ -n "${VIRTUAL_ENV:-}" ]; then' \
        '    exec env -u UV_SYSTEM_PYTHON "$real" "$@"' \
        'fi' \
        'if [ "$1" = pip ] && [ "$2" = install ]; then' \
        '    user= located=' \
        '    for a do' \
        '        shift' \
        '        case "$a" in' \
        '            --user) user=1; continue ;;' \
        '            --prefix|--prefix=*|--target|--target=*|-t|--python|--python=*|-p|--system) located=1 ;;' \
        '        esac' \
        '        set -- "$@" "$a"' \
        '    done' \
        '    if [ -z "$located" ] && { [ -n "$user" ] || [ ! -w "$(python3 -c "import site; print(site.getsitepackages()[0])")" ]; }; then' \
        '        shift 2' \
        '        exec "$real" pip install --prefix "${HOME:-/tmp}/.local" "$@"' \
        '    fi' \
        'fi' \
        'exec "$real" "$@"' \
        > /usr/local/bin/uv \
    && chmod 755 /usr/local/bin/uv \
    && ln -s /usr/local/libexec/uv/uvx /usr/local/bin/uvx \
    && touch -d '@0' /usr/local /usr/local/bin /usr/local/libexec /usr/local/libexec/uv /usr/local/bin/uv \
    && touch -h -d '@0' /usr/local/bin/uvx
ENV UV_SYSTEM_PYTHON=1 UV_PYTHON_DOWNLOADS=never UV_LINK_MODE=copy UV_NO_CACHE=1

# Command-line tools agents reach for first: fetching, JSON, searching, archives (zip, xz, bzip2,
# zstd, 7z), what a file is (file), PDFs (pdftotext, pdftoppm, qpdf) and SQLite. Debian's 7zip
# installs `7zz`; `7z` is what agents type.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl jq ripgrep \
       unzip zip xz-utils bzip2 zstd 7zip file poppler-utils qpdf sqlite3 \
    && ln -s /usr/bin/7zz /usr/local/bin/7z \
    && rm -rf /var/lib/apt/lists/* /var/log/apt/* /var/log/dpkg.log \
    && touch -d '@0' /usr/local /usr/local/bin /usr/local/libexec /usr/local/libexec/uv

# Copy Node.js runtime and global modules from official Node image
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/include/node /usr/local/include/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules

# Symlink npm and npx executables
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# The direct npm dependency manifest and lock include all transitive versions and integrity
# hashes. Keep these in the build context so npm ci installs the same tree on every build.
COPY sandbox-npm/package.json sandbox-npm/package-lock.json /opt/sandbox-npm/
RUN npm ci --prefix /opt/sandbox-npm --omit=dev \
    && rm -rf /root/.npm
ENV NODE_PATH=/opt/sandbox-npm/node_modules PATH=/opt/sandbox-npm/node_modules/.bin:$PATH

# A browser for `zen page` (the html-page skill's check: a page's errors, screenshots, clicks):
# Chromium's headless shell and the libraries it needs, for the Playwright @zenera/browser pins, and
# fonts so text and emoji draw as on a desktop.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN playwright-core install --with-deps --only-shell chromium \
    && apt-get install -y --no-install-recommends \
       fonts-liberation fonts-noto-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/* /var/log/apt/* /var/log/dpkg.log /root/.npm

# Libraries agents' scripts commonly reach for: HTTP clients, JSON Schema validation, YAML,
# dates, HTML. `python` and `python3` must be one interpreter, the one uv installs into.
# Global npm packages resolve for require() through NODE_PATH; ESM import does not read it
# (built-in fetch needs nothing).
COPY sandbox-python.lock /tmp/sandbox-python.lock
RUN uv pip sync --require-hashes /tmp/sandbox-python.lock \
    && p3="$(python3 -c 'import os, sys; print(os.path.realpath(sys.executable))')" && test -n "$p3" && test "$(python -c 'import os, sys; print(os.path.realpath(sys.executable))')" = "$p3" \
    && python -c "import bs4, dateutil, jsonschema, requests, yaml, numpy, pandas, scipy, matplotlib, PIL, lxml"

# Package caches go to /tmp, never HOME: a session's sandbox HOME is kept with the chat, and a
# download cache there (hundreds of MB after one npm install) counts against the user's storage.
# uv keeps none (UV_NO_CACHE above).
ENV npm_config_cache=/tmp/.npm PIP_NO_CACHE_DIR=1

LABEL zenera.sandbox-base=base-14 \
      org.opencontainers.image.source=https://github.com/zenera-ai/ZeneraNeo
