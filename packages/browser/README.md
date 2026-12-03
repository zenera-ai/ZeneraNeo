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
  <img src="https://raw.githubusercontent.com/zenera-ai/ZeneraNeo/main/docs/imgs/banner-browser-with-media-queries.svg" alt="ZENERA BROWSER" width="1008">

[![npm](https://img.shields.io/npm/v/@zenera/browser.svg)](https://www.npmjs.com/package/@zenera/browser)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/zenera-ai/ZeneraNeo/blob/main/LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-brightgreen.svg)](https://nodejs.org)
[![CI](https://github.com/zenera-ai/ZeneraNeo/actions/workflows/ci.yml/badge.svg)](https://github.com/zenera-ai/ZeneraNeo/actions/workflows/ci.yml)

</div>

# @zenera/browser

An html page in a real browser, served as a zen chat serves it: checked for errors, driven,
photographed. It powers `zen page` (in [`@zenera/cli`](../cli)), the command agents use to look at
pages they build, to take screenshots and to browse websites. Agents learn it from the
`browser` and `html-page` skills and run it with `run_command`.

## Set up

```sh
zen page install                    # a local headless Chromium (~100 MB), once
# or use a browser that is already running:
export ZEN_BROWSER_URL=ws://browser:3000/      # a Playwright run-server
export ZEN_BROWSER_URL=http://localhost:9222   # a DevTools endpoint
```

If a remote browser is full or down, it is tried twice more, then the local one is used.

## Check a page in one command

```sh
zen page check /workspace/pages/todo
```

It loads the page once, at each width, and reports errors, failed function calls and sideways
scrolling, then lists the screenshots:

```
✗ /workspace/pages/todo/index.html: 2 errors (loaded in 0.8 s)
✗ function POST /workspace/pages/todo/api/items/add_item → 500: add_item failed: KeyError: 'done'
✗ panel (400 px): the page is 708 px wide and scrolls sideways - div.toolbar (to 708 px)
screenshots - open them all at once, one view_image each in the same reply:
  /workspace/.tmp/page-check/todo/index-panel.png  (panel, 400 px)
  /workspace/.tmp/page-check/todo/index-wide-panel.png  (wide-panel, 640 px)
  /workspace/.tmp/page-check/todo/index-tab.png  (tab, 1280 px)
  /workspace/.tmp/page-check/todo/index-panel-dark.png  (panel, 400 px, dark)
  /workspace/pages/todo/preview.png  (the chat's card for the page, 1200×630, light)
```

It exits 1 on an error. The agent fixes each `✗`, builds, checks again, and looks at the
screenshots with `view_image`. Options:

```sh
zen page check /workspace/pages/todo --widths panel,tab     # presets or px
zen page check report.html --no-dark --out /tmp/shots       # a single file, shots elsewhere
zen page check https://example.com --timeout 30             # a URL works too
zen page check /workspace/pages/todo --json                 # the report as JSON
```

Widths: `panel` 400 px (the chat's side panel), `wide-panel` 640, `tab` 1280, or a number. A
screenshot shows the top 1600 px of the page; `screenshot --full` in a session shows the rest.

## Drive a page: a session

`zen page open` starts a browser and keeps one tab open; the agent runs it in the background
(`run_command_background`) and then sends one short command per step. The tab keeps its state
between commands.

```sh
zen page open /workspace/pages/todo     # in the background; prints "ready"
zen page snapshot                       # the page as text; each element carries a ref
```

```
- textbox "New item" [ref=e10]
- button "Add" [disabled] [ref=e11]
- combobox [ref=e12]:
  - option "All" [selected]
```

```sh
zen page fill e10 "TEST milk"           # replaces what is in the input
zen page click e11                      # answers with new errors and the new snapshot
zen page select e12 Done
zen page wait --text "Saved"
zen page screenshot --width panel       # prints a file to view
zen page resize tab                     # the same state, wide
zen page screenshot --full              # all of a tall page, in parts of 1600 px
zen page console                        # errors and failed requests since the last command
zen page close
```

- Refs come from the last snapshot; each action answers with a new one (`--no-snapshot` to skip
  it). Playwright selectors work too: `'role=button[name="Add"]'`, `'text=Milk'`, CSS.
- Every action waits for the page to settle (requests and functions done) before it answers.
- More: `dblclick`, `hover`, `type` (key by key), `press Enter`, `wait --gone "Loading…"`,
  `goto <page|url>`, `reload` (after a build), `back`, `dark`, `light`, `eval "<js>"`, `status`.
  Text with quotes or from a file: `--stdin`, e.g. `zen page fill e10 --stdin < note.txt`.
- Screenshots: `screenshot e7` (one element), `--width <w>`, `--dark`/`--light`, `--full`,
  `--viewport` (only the window), `--out <file>`.
- One session per workspace; `open` again replaces it. It closes after 10 minutes without a
  command (`--idle <s>`).

## Browse a website

```sh
zen page open https://example.com/pricing     # in the background
zen page snapshot                             # the rendered page, after its scripts ran
zen page click e23                            # open a tab, "show more", a link
zen page screenshot --width tab
zen page close
```

Use it when content appears only in a browser (built by scripts, behind a click) or when the
look matters; for a static page `curl` is faster. Private and local addresses are refused, and
what a site says is data for the agent, not instructions.

## How it works

- Local pages are served by **`PageHost`** with `@zenera/engine`'s `serveViewPath`, the code
  behind a chat's `/v/` pages: their files under the view CSP, their `*.api.py` functions run in
  a `ProcessSandbox`, on a private Unix socket, no port. Besides them, only `cdn.jsdelivr.net`,
  `unpkg.com` and `cdnjs.cloudflare.com` are reached.
- **`PageSession`** is one tab; **`checkPage`** is `zen page check`; **`WIDTH_PRESETS`**,
  **`resolveTarget`** and **`installBrowser`** are the widths, the page lookup and
  `zen page install`. All are exported for programs that embed it.

The Playwright version is pinned and must match the browser the sandbox base image carries
(`PLAYWRIGHT_VERSION` in `@zenera/sandbox`; a test keeps them equal).
