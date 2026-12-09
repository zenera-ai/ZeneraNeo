# Validating - `zen check`

It reads the project without running it, and spends a few tokens asking each
model to answer once; `--no-models` gives an answer that costs nothing at all.

## `zen check`

```
zen check [name|dir] [--project <name|dir>] [--no-sandbox] [--no-models] [--strict] [--quiet]
```

Aliases: `validate`, `doctor`.

Reads the project the way a run does and reports **in full**. Unlike a run it
does not stop at the first problem: the report lists everything it found, each
with a code, a location and the fix for it.

| Flag                    | Meaning                                             |
| ----------------------- | --------------------------------------------------- |
| `--project <name\|dir>` | Which project                                       |
| `--no-sandbox`          | Skip building and smoke-testing the container image |
| `--no-models`           | Skip asking each model to answer                    |
| `--strict`              | Warnings count as failure                           |
| `--quiet`               | The findings and nothing else                       |

The bare argument is a directory if one is there and a registered project name
otherwise, and it needs no `zenera.json`, so an unregistered directory can be
checked too. A word that is neither is a usage error (exit 2), not a report.

### What it checks

- `agents.yaml` parses and satisfies the schema, with unknown keys reported
  rather than ignored.
- Every file the configuration names is on disk and non-empty: the house rules
  under `agents/`, each agent's prompt, each skill's `SKILL.md`, each asset glob.
- Hand-offs and forks name agents that exist, and no agent hands off to itself.
- Tool selectors resolve against the real tool set, including a skill's own
  `tools:` frontmatter.
- Skills bind to a catalog that holds them, and every declared skill is
  reachable from some agent.
- Every declared model and embedding resolves to a provider, and that provider
  has a credential on this machine. The project's `.env` is read first, exactly
  as `zen run` reads it, so the verdict is the one a run would reach.
- Unless `--no-models`, every model that has a credential is **asked to answer**
  once. A key that authenticates says nothing about the id it is spent on, so
  this is the only way to catch a misspelt, retired or ungranted model. A refusal
  is an error (`model.refused`, `embedding.refused`); a model that never answered
  is a warning (`.unreachable`), because that is the network's problem and not
  the project's.
- The sandbox: paths stay inside the project, the Dockerfile and its context
  exist, and - unless `--no-sandbox` - the image **builds** and one command runs
  in it, against a temporary directory rather than your workspace. No container
  engine at all is a warning, not an error.
- The `@zenera/*` the Dockerfile installs are pinned to **this** `zen`. The pin
  is written once, by `zen init`, and nothing rewrites it afterwards, so it falls
  behind the host on the next upgrade and the container ends up holding a
  different `zen` than the session outside it. Read rather than run, so this one
  is reported with `--no-sandbox` too. `--fix` rewrites the pins to this `zen`'s
  version and touches nothing else in the Dockerfile.

### Findings

Each is `severity` (error, warning, note), a `code`, a `where` and a `message`,
with the fix alongside. Codes are namespaced by what went wrong:

```
root.missing          project.unregistered   config.missing / .invalid / .shadowed
house-rules.missing   agent.duplicate        agent.no-instructions
entry.unknown         entry.ambiguous        prompt.missing / .empty / .outside
tools.unresolved      tools.empty / .none    handoff.self / .unknown
fork.unknown          skills.missing         skill.unloadable / .no-skill-md
skills.no-catalog     skills.unreachable     skill.unused
assets.missing        assets.overbroad       sandbox.dockerfile.missing
sandbox.build         sandbox.smoke          sandbox.start / .unchecked
sandbox.pin.stale     sandbox.pin.absent
provider.invalid      model.none             model.unresolvable
model.knob            model.refused          model.unreachable
model.unusable        embedding.refused      embedding.unreachable
embedding.unusable    credential.*           service.credential
```

The report goes to **stdout** - it is the answer. `--json` gives the same
findings as data.

Exit codes: `0` nothing wrong, `3` at least one error, or with `--strict` at
least one warning. `5` if the container engine itself is missing when something
required it.

### What it cannot catch

Combinations that are only rejected by the provider at the first call. A knob
written for the wrong vendor is no longer one of them - `model.knob` names it,
and building the model refuses outright. The known one that remains:
**OpenAI reasoning and tools only meet on the responses API**, which is the
default for the `openai` provider. A model with `reasoningEffort` and tools on
`api: chat` (or a chat-era `gpt-4*` model) is a valid configuration that fails
at runtime with _"Function tools with reasoning_effort are not supported … in
/v1/chat/completions"_. Drop `api: chat`, or set `api: responses`.
