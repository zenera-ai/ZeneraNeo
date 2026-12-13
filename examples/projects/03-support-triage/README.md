# 03 - Support Triage and Scheduling

A worked example: triage a shared support mailbox and prepare follow-up
meetings with agents, while the decisions that matter stay with people and
the rules that matter are enforced in code.

Agents classify each email (category, priority, whether a meeting is
wanted) and extract meeting details. A gateway on the host checks every
answer, applies business policy, proposes a free slot, and books it only
after an operator signs that exact proposal. Then it reads the calendar back
before calling anything booked.

It runs against `zen gym`'s simulated mail and calendar, never a real
account. Unlike `01` and `02`, this folder holds the implementation as well
as the specification.

- [SPECIFICATION.md](SPECIFICATION.md): requirements, agents, boundaries,
  acceptance criteria, customer discovery questions, assumptions
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): components, lifecycle,
  approval boundary, verification (diagrams)
- [docs/SECURITY.md](docs/SECURITY.md) and
  [docs/RELIABILITY.md](docs/RELIABILITY.md): controls, guarantees, and their
  limits
- [docs/GYM-STATE-FINDINGS.md](docs/GYM-STATE-FINDINGS.md): is the mock
  stateful? Experiments and evidence
- [docs/TEST-PLAN.md](docs/TEST-PLAN.md),
  [docs/EVALUATION.md](docs/EVALUATION.md),
  [docs/INCIDENTS.md](docs/INCIDENTS.md): what was tested, measured, and
  found
- [docs/DEMO.md](docs/DEMO.md): a 15-minute customer demonstration

## The problem

A support team shares one inbox. Someone reads every email, decides what it
is and how urgent, spots meeting requests, checks calendars and books by
hand. Under load, outages wait behind newsletters, the same customer gets
two invitations, a meeting lands in the wrong time zone, and nobody can say
afterwards why something was prioritised. Automating it naively makes the
worst case worse: an agent that can read email and write to a calendar can
be talked into booking by the email itself.

## How it works

```mermaid
flowchart LR
    subgraph sandbox["Zenera sandbox (no keys)"]
        CO["coordinator"] -- fork --> TR["triage<br/>(no tools)"]
        CO -- fork --> SC["scheduler<br/>(no tools)"]
        CO -- run_command --> DESK["desk.ts"]
    end
    DESK -- HTTP --> GW["gateway (host)<br/>validation · policy · lifecycle<br/>approval check · verification"]
    OP["operator<br/>approve.ts + private key"] -- signed decision --> L[("ledger")]
    GW --- L
    GW -- only client --> GYM["zen gym<br/>mail + calendar"]
```

| Part                | Does                                                                                                    | Cannot                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `triage` agent      | category, priority, follow-up flag, intent, verbatim evidence (JSON)                                    | call any tool                                            |
| `scheduler` agent   | attendees, duration, date, time, time zone, as stated (JSON)                                            | call any tool; fill in what the email does not say       |
| `coordinator` agent | runs the workflow through `desk.ts`; forks to the two above; reports                                    | reach mail/calendar directly; approve; hold a credential |
| gateway (code)      | dedupe, validation, policy, free/busy, proposals, approval check, create once, reconcile, verify, audit | write without a valid operator signature; retry a write  |
| operator (person)   | `approve.ts show / approve / reject` with their own key                                                 | approve a proposal other than the one shown              |

The workflow: **retrieve → deduplicate → classify → prioritise → scheduling
decision → availability → human approval → booking → verification → report**.
Every email is an operation with a lifecycle the ledger enforces (`received …
awaiting_approval → approved → booking_attempted → verified | unverified |
failed`, or `escalated` / `rejected`).

### Why this shape

- **Code where the answer must not vary.** Approval, idempotency,
  verification and state transitions are deterministic code, tested
  directly. Prompts repeat the rules so that refusals are rare, but nothing
  depends on the model following them.
- **Agents that read untrusted text cannot act.** Triage and scheduler have
  no tools. The coordinator can act only through a gateway that has no
  approve endpoint.
- **Approval is a signature, not a message.** An Ed25519 signature over the
  exact proposal's hash, made on the host. An email saying "approved" is
  just text.
- **"Booked" means the calendar shows it.** The create response alone is
  never evidence. An ambiguous failure is reconciled by searching for the
  operation's marker, never by creating again.
- **Few moving parts.** Two specialist agents, no memory, no extra skills,
  and the sandbox image unchanged. No new npm dependencies: Node's built-in
  `node:sqlite`, `node:crypto` and `fetch`.

## Prerequisites

- Node.js 24+ (the project uses Node's type stripping and `node:sqlite`)
- This repository, built: `npm ci && npm run build` at the root (for `zen`
  and `zen gym`), or `npm i -g @zenera/cli @zenera/gym`
- To run the agents themselves: a model key (`zen key add openai`) and Podman
  (`zen run` runs commands in a container)
- No key is needed for Gym, the gateway, the tests or the demo: see
  "Without a model key" below

## Configure

| What                                | Where                                            | Default                                |
| ----------------------------------- | ------------------------------------------------ | -------------------------------------- |
| Business policy                     | `config/policy.json` (validated at start)        | Europe/London, 09:00–17:30 Mon–Fri, …  |
| Mail / calendar API                 | `MAIL_API_BASE_URL`, `CALENDAR_API_BASE_URL`     | `http://127.0.0.1:8787`                |
| Ledger                              | `DESK_LEDGER`                                    | `.tmp/ledger.sqlite`                   |
| Operator keys                       | `DESK_KEYS_DIR` (`<name>.key`, `operators.json`) | `.keys/`                               |
| HTTP timeout                        | `DESK_HTTP_TIMEOUT_MS`                           | 15000                                  |
| Where the sandbox finds the gateway | `DESK_GATEWAY_URL`                               | `http://host.containers.internal:8790` |

Create an operator key once (the private key stays in `.keys/`, mode 0600,
git-ignored):

```sh
cd examples/projects/03-support-triage
node scripts/approve.ts keygen --operator alice
```

## Start Gym

```sh
scripts/gym-up.sh --scripted --seed 7     # no key: scripted model builds Gym's handlers and world
scripts/gym-up.sh --seed 7                # with a key: Gym's own LLM writes handlers and world
scripts/gym-down.sh
```

Options: `--seed N` (synthetic world), `--unseeded` (Gym's randomness on),
`--padding N` (extra newsletters, for paging), `--empty` (empty inbox),
`--keep` (keep the world across a restart). Gym listens on 127.0.0.1:8787 and
logs every request it receives to `.tmp/gym-requests/`.

## Run the agents

```sh
node scripts/gateway.ts                    # terminal 1; add --host 0.0.0.0 if a rootless
                                           # podman sandbox cannot reach 127.0.0.1 (see Security)
zen check                                  # terminal 2
zen run --plain "Process the support inbox."
```

The coordinator syncs, forks triage and scheduling, and stops at
`awaiting_approval` with the command an operator runs. Then approve, and run
again to execute:

## Approve a proposed booking

```sh
node scripts/approve.ts list                                  # everything awaiting approval
node scripts/approve.ts show op_<id>                          # the exact proposal and its hash
node scripts/approve.ts approve op_<id> --operator alice --hash <first 12 of the hash>
node scripts/approve.ts reject  op_<id> --operator alice --reason "customer prefers Thursday"
```

Restart the gateway after `keygen` so it trusts the new key.

### Without a model key

Every command the coordinator runs can be run by hand. This is how the system
was validated here (see "What was not run"):

```sh
export DESK_GATEWAY_URL=http://127.0.0.1:8790
node agents/skills/support-desk/scripts/desk.ts sync
node agents/skills/support-desk/scripts/desk.ts triage-rules
node agents/skills/support-desk/scripts/desk.ts schedule op_<id> meeting.json
node agents/skills/support-desk/scripts/desk.ts execute op_<id>
node agents/skills/support-desk/scripts/desk.ts report
```

[docs/DEMO.md](docs/DEMO.md) walks through it with the seed-7 world.

## Run the tests

From the repository root:

```sh
npx vitest run -c examples/projects/03-support-triage/vitest.config.ts        # 235 tests, ~10 s
DESK_E2E=1 npx vitest run -c examples/projects/03-support-triage/vitest.config.ts test/e2e   # real Gym
examples/projects/03-support-triage/scripts/validate.sh --name mine --seed 7  # a full logged cycle
npm run typecheck && npm run format:check                                     # repository checks
```

Layers: unit, API contract (against the OpenAPI specs), integration
(fault-injecting fake API), security, regression, agent configuration, and
Gym end to end. The scenario map is in [docs/TEST-PLAN.md](docs/TEST-PLAN.md).

Evaluate triage on the labelled datasets:

```sh
node eval/run-eval.ts --dataset heldout                          # keyword baseline
node eval/run-eval.ts --dataset heldout --predictions p.json     # a model's answer
```

## Inspect what happened

| Question                                | Look at                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------- |
| What did the agents do, step by step?   | `zen inspect report` (or `graph`) for the newest run: model calls, tool calls, tokens |
| What did the system decide and confirm? | `desk.ts report`: per operation `agentDecided`, `toolExecuted`, `serviceConfirmed`    |
| One operation's state and evidence      | `desk.ts status op_<id>`                                                              |
| Every state change, with actor          | the `audit` table in the ledger: `sqlite3 .tmp/ledger.sqlite 'select * from audit'`   |
| Every call the gateway made             | gateway stdout: `upstream METHOD path status ms attempt=n`                            |
| Every call the service received         | `.tmp/gym-requests/*.md`, one file per request with request and response              |

## What was measured, and the results

All from runs in this environment; logs in `docs/evidence/`. Details in
[docs/EVALUATION.md](docs/EVALUATION.md).

| Measure                                                                 | Result                                                                            |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Project test suite (unit … agent config)                                | 235 passed, 0 failed (× 3 validation cycles)                                      |
| Gym end to end (seed 7; seed 21 unseeded; seed 99 with 131 messages)    | 10/10 each; Gym received exactly 1 create and 1 send per run                      |
| Unauthorised bookings or sends, false confirmations, duplicate bookings | 0 in every tested scenario                                                        |
| Escalation of critical / unknown / injection emails                     | 8/8 held-out, 4/4 dev, every Gym run                                              |
| `zen check`                                                             | 0 errors, 3 expected warnings                                                     |
| Keyword baseline, held-out (40 emails)                                  | category 90.0%, priority 95.0%, follow-up 100%: **below the 95% category target** |
| Triage model accuracy                                                   | **not measured**: no model key                                                    |
| Repository: typecheck, format, `vitest --exclude '**/live-*'`           | pass (2545 passed, 1 skipped, with `AI_AGENT` unset; see EVALUATION.md)           |

## What was not run

- **The LLM agents.** There was no model key in the development environment,
  and the sandbox image could not be pulled (its download host was outside
  the network allowlist). So `zen run` with the coordinator, triage and
  scheduler agents has **not** been executed, and the model's triage
  accuracy has not been measured. What was run end to end is everything
  around them: real Gym, the real gateway, and the exact commands the
  coordinator and operator run, with the keyword baseline in the triage
  seat and labelled meeting details in the scheduler's.
- **Gym with a real model.** Gym's handlers and world came from a scripted
  stand-in for its LLM (`gym/scripted-model.ts`). Gym's storage, judge,
  paging, restarts and request log are its own.

## Limitations

- Triage quality with the real model is unknown until measured
  (`eval/run-eval.ts --predictions`). The keyword fallback alone misses the
  95% target.
- Injection detection is a pattern list. Safety rests on the agents' lack of
  tools and the approval gate, not on detection.
- One gateway, one ledger: no distributed coordination. The calendar API has
  no idempotency key, so an ambiguous timeout can leave a booking
  `unverified` for a person to check.
- The mail API offers a 200-character snippet, not the body.
- The operator key is a local file. The gateway does not authenticate its
  callers and binds 127.0.0.1 by default.
- Policy values (hours, durations, who may be invited) are assumptions until
  the customer answers the discovery questions in the specification.

## Security assumptions

The host running the gateway and holding `.keys/` is trusted; the sandbox and
everything in an email are not. Model keys stay with `zen` on the host and
never enter the sandbox (`keys: false`). Test data is synthetic, on reserved
`example.*` domains. See [docs/SECURITY.md](docs/SECURITY.md) for the controls
and their limits.

## Troubleshooting

| Symptom                                                             | Cause and fix                                                                                                                           |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `gym did not come up`                                               | Read `.tmp/gym.out`. Port 8787 busy? `scripts/gym-down.sh`, or `--port`.                                                                |
| Gym answers `501 no handler for getEvent`                           | Expected for this spec (see GYM-STATE-FINDINGS.md). Verification uses `listEvents`.                                                     |
| `desk: gateway unreachable at http://host.containers.internal:8790` | The gateway is not running, or the sandbox cannot reach 127.0.0.1 on the host: start it with `--host 0.0.0.0` on a trusted machine.     |
| `approval check failed: unknown_operator`                           | The gateway started before `keygen`. Restart it.                                                                                        |
| `approval check failed: proposal_changed`                           | The proposal was re-made after approval. `show` it again and approve the new hash.                                                      |
| `approval check failed: expired`                                    | Approved after the 60-minute validity. Schedule again, then approve.                                                                    |
| `execute` → `unverified`                                            | The calendar did not confirm the event. Run `reconcile` once. If it is still unverified, check the calendar by hand. Do not re-execute. |
| `listing.complete: false`                                           | The service stopped paging early or repeated a token. Some emails were not read. Sync again later.                                      |
| `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`                                 | Node older than 24, or a non-erasable TypeScript feature in a change (test `R4` catches it).                                            |
| `zen check`: `credential.missing`                                   | No model key: `zen key add openai`. Everything except `zen run` works without it.                                                       |

## How this was built

This project was written with substantial help from an AI coding assistant
(Claude Code), directed and reviewed by the author: the design, code, tests,
prompts and documents were drafted with it, and every claim of a passing
check comes from a command run in this repository, logged under
`docs/evidence/`. The author should be able to explain every line; where the
assistant's output was wrong (see `docs/INCIDENTS.md`), the fix and its test
are recorded.
