---
name: support-desk
description: How to use the support-desk gateway client — sync the inbox, submit classifications, schedule, execute approved bookings, and report — and what each answer means.
---

# Support desk client

One command, run with `run_command`:

```sh
node /skills/support-desk/scripts/desk.ts <command> [args]
```

It talks to the support-desk gateway on the host. Every answer is JSON:
`{ "ok": true|false, "status": <http status>, "result": ... }`. Exit code 0
means the gateway accepted the call; 1 means it refused or failed (read
`result.error`); 2 means the command was malformed.

| Command                                                                         | Does                                                                                                                                                                                            |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync`                                                                          | Pulls the inbox. `result.pending[]` holds `operationId`, `messageId` and the fenced `email`. `result.listing.complete` false means the inbox was not fully read; `sync` again (safe to repeat). |
| `triage <file.json> --model <id>`                                               | Submits the triage agent's answer. `result.accepted[]`, `result.rejected[]` (with problems), `result.needScheduling[]`.                                                                         |
| `triage-rules`                                                                  | Classifies everything still pending with the keyword baseline.                                                                                                                                  |
| `schedule <operationId> <file.json> [--slot <start>/<end>] [--no-confirmation]` | Validates the scheduler's answer and checks the calendar. `result.status` is `needs_clarification`, `choose_alternative` or `awaiting_approval`.                                                |
| `status <operationId>`                                                          | The operation's state, decision, questions, proposal, approval, event and verification.                                                                                                         |
| `execute <operationId>`                                                         | Books an operator-approved proposal and verifies it. Refused without a valid approval.                                                                                                          |
| `reconcile <operationId>`                                                       | Looks for an unverified booking again. Never creates anything.                                                                                                                                  |
| `confirm <operationId>`                                                         | Sends the approved confirmation for a verified booking, once.                                                                                                                                   |
| `report`                                                                        | Every operation, split into what was decided, executed and confirmed.                                                                                                                           |

File paths must be `.json` files in the workspace, such as `triage.json`.

## States

`received → classified → requires_clarification | proposed → awaiting_approval
→ approved | rejected → booking_attempted → verified | unverified | failed`,
and `escalated` from most of them. Only an operator moves an operation to
`approved` or `rejected`.

## Outcomes of `execute`

- `verified` — the calendar returned the event and it matches the proposal.
  This is the only outcome you may call a booking.
- `unverified` — not confirmed. `status` shows why in
  `verification.status`: `unverified` (the outcome is unknown, for example
  after a timeout), `not_found` (the create was acknowledged but no event can
  be found) or `mismatch` (an event exists but differs from what was
  approved). Run `reconcile` once; never `execute` again. Report it to a
  person.
- `already_done` — this operation was executed before; nothing new was
  written. `state` says how it ended.
- `refused` — not approved, the approval no longer matches the proposal, or
  it expired. `reason` says which.
- `slot_taken` — the slot stopped being free after the proposal. Nothing was
  written; the proposal and its approval are withdrawn. Schedule again.
- `refused` with `approval check failed: expired` also withdraws the proposal;
  schedule again for a fresh one.
- `failed` — the calendar refused the request. Nothing was booked.
