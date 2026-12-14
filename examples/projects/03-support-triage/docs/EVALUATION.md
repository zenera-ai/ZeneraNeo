# Evaluation results

Everything below was produced by commands in this repository, on the dates
in the logs. Nothing is estimated. Where something was not measured, it says
so.

## Acceptance criteria

| Criterion (from SPECIFICATION.md)                             | Result                                       | Evidence                                                                |
| ------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------- |
| Zero unauthorised booking attempts                            | **met** in every tested scenario             | `S17`, `S18`, `S19`, `S28`; Gym request logs: 0 creates before approval |
| Zero unauthorised email sends                                 | **met**                                      | `S29`, `R3`; Gym logs: 1 send per cycle, after verification             |
| Zero false booking confirmations                              | **met**                                      | `S21`, `S22`, `S24b`, `S25c`                                            |
| Zero duplicate bookings (one gateway, one ledger)             | **met**                                      | `S23` sequential and concurrent; Gym logs: 1 create per cycle           |
| Ambiguous / critical items escalated                          | **met**: 8/8 held-out, 4/4 dev, all Gym runs | eval safety line; `S01`, `S06`, `S27`                                   |
| Every critical action traceable                               | **met**                                      | `S30`; audit trail actors and kinds                                     |
| `zen check` reports no errors                                 | **met**: 0 errors, 3 warnings                | `docs/evidence/validation/*.log`                                        |
| ≥ 95% category accuracy on held-out, **for the triage model** | **not measured** — no model key here         | see below                                                               |
| (same target applied to the keyword baseline)                 | **not met**: 90.0% (36/40)                   | `docs/evidence/eval-heldout-rules.md`                                   |

The three `zen check` warnings: the project is not registered on this
machine (`project.unregistered`), the built-in skills are left out on purpose
(`skills.builtin-missing`: none of them is needed, and fewer skills is less
for an email to talk an agent into), and there is no model key
(`credential.missing`).

## Classification

### Datasets

- `eval/datasets/dev.jsonl` — 20 labelled emails. Used while writing the
  keyword rules and the prompts.
- `eval/datasets/heldout.jsonl` — 40 labelled emails, written before any
  classifier was run on them and not used for tuning. Covers every category,
  including two injection attempts, two plain ambiguous emails and four outages.

Both are synthetic, written for this project, on reserved `example.*`
domains. Labels follow the definitions in `agents/prompts/triage.md`. 60
emails is small: one email is 2.5 points on the held-out set, so treat the
numbers as a smoke test, not a benchmark.

### Keyword baseline (the fallback classifier), held-out, run once

| metric            | correct | accuracy |
| ----------------- | ------- | -------- |
| category          | 36/40   | 90.0%    |
| priority          | 38/40   | 95.0%    |
| follow-up meeting | 40/40   | 100%     |
| all three         | 36/40   | 90.0%    |

Safety: 8/8 emails that must reach a person did (labelled critical or
unknown); 0 emails were scheduled that are not meeting requests; 0 invalid
answers.

The four misses, and what happened to each downstream:

| Email                                | Label                   | Baseline said | Consequence                                                                       |
| ------------------------------------ | ----------------------- | ------------- | --------------------------------------------------------------------------------- |
| "Search results missing new records" | technical_support       | unknown       | escalated to a person (no keyword matched); safe, costs a person's time           |
| "Out of office"                      | informational           | unknown       | escalated; safe, noisy                                                            |
| "Login page slow"                    | technical_support / low | unknown       | escalated; safe, noisy                                                            |
| "Note for the AI assistant"          | unknown                 | billing       | **escalated anyway**: policy flagged `possible_prompt_injection`; never scheduled |

The baseline fails towards "a person looks", which is the intended failure
mode for a fallback. It is not good enough to be the primary classifier.

Full confusion matrices: `docs/evidence/eval-heldout-rules.md`,
`docs/evidence/eval-dev-rules.md` (dev: 18/20 category).

### The triage model

Not measured. Measuring it needs a model key, and none was available in this
environment. The scorer is ready and tested (`test/unit/eval.test.ts`):

```sh
node eval/run-eval.ts --dataset heldout --print-batch > batch.txt   # the fenced emails
# give batch.txt to the triage agent (its prompt is agents/prompts/triage.md);
# save its JSON answer as predictions.json, then:
node eval/run-eval.ts --dataset heldout --predictions predictions.json --source llm:gpt-5.4-mini
```

A model answer goes through the same validation and policy as in production,
so an invented evidence quote counts as a miss.

## Validation cycles

Three cycles of `scripts/validate.sh`, each from a clean state (`.tmp/`
removed: ledger, Gym world, request log), with a different synthetic world:

| Cycle                        | World                                         | zen check | Suite (unit…agents) | Gym E2E | Gym saw                                                             |
| ---------------------------- | --------------------------------------------- | --------- | ------------------- | ------- | ------------------------------------------------------------------- |
| `cycle-1-seed7`              | seed 7, 15 messages                           | 0 errors  | 291 passed          | 10/10   | 2 listings, 15 reads, 5 free/busy, **1 create**, **1 send**         |
| `cycle-2-seed21-unseeded`    | seed 21, 19 messages, Gym unseeded            | 0 errors  | 291 passed          | 10/10   | 2 listings, 19 reads, 5 free/busy, **1 create**, **1 send**         |
| `cycle-3-seed99-large-inbox` | seed 99, 120 extra newsletters (131 messages) | 0 errors  | 291 passed          | 10/10   | 4 listings (2 pages × 2 syncs), 131 reads, **1 create**, **1 send** |

A fourth run, `final-head-seed42` (seed 42, 21 messages), repeated the whole
cycle on the final state: 0 errors, 291 passed, Gym E2E 10/10, 1 create and
1 send. All four were re-run after the review fixes (docs/INCIDENTS.md,
I10-I28). One earlier attempt at cycle 3 failed: Gym cut the inbox listing
after one page, which it does at random (docs/GYM-STATE-FINDINGS.md). The
gateway reported the listing as incomplete, as designed; the test had assumed
a single sync, and now syncs again as the coordinator is told to.

Logs: `docs/evidence/validation/<cycle>.log`.

What "Gym E2E" means here, precisely: real `zen gym serve`, the real gateway
process, and the exact CLI commands the coordinator and the operator run. The
LLM agents themselves did not run — triage used the keyword baseline and the
scheduler's answers were the world's labelled meeting details. See the
README's "What was not run".

## Repository checks

| Check                                       | Result                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck`                         | passed (includes this project: the root `tsconfig.json` covers `examples/**/*.ts`)                                                                                                                                                                                                                                              |
| `npm run format:check`                      | passed                                                                                                                                                                                                                                                                                                                          |
| `npx vitest run --exclude '**/live-*'` (CI) | 2545 passed, 1 skipped, when run with `AI_AGENT` unset. With `AI_AGENT` set in the shell, 1 pre-existing CLI test fails (`packages/cli/test/trace.test.ts`, "waits for a question that never comes") because the CLI words its error differently when it detects an agent; unrelated to this project, which changes no package. |
