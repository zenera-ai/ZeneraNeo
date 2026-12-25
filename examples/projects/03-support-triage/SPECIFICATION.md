# Specification

## Purpose

A support team shares one mailbox. Today a person reads every email, decides
what it is about and how urgent it is, notices the ones asking for a call,
checks calendars, and books the meeting. That is slow, easy to get wrong under
load (a missed outage, a double booking, a meeting in the wrong time zone),
and leaves no record of why a decision was made.

This project triages the mailbox and prepares follow-up meetings with agents,
while the decisions that matter stay with people and the rules that matter
are enforced in code:

- every new email is classified (category, priority, whether a meeting is
  wanted) with quoted evidence, and anything critical, ambiguous or
  suspicious goes to a person;
- a meeting request becomes a concrete proposal — a free slot, checked against
  the calendars, with the time zone and attendees stated — or a precise
  question when the email does not say enough;
- nothing is booked until an operator approves that exact proposal, and a
  booking is reported as done only when the calendar shows it.

It runs against Zenera Gym's simulated mail and calendar APIs only. No real
mailbox or calendar is read or written.

The distinction this document keeps throughout: **requirements** below are
what the system must do; **assumptions** (last sections) are values we chose
because the customer has not told us yet, each with the question that would
settle it.

## Scope

### Current process (manual)

1. An agent on the rota opens the shared inbox, reads each unread email.
2. They tag it (category, urgency) from memory of unwritten rules.
3. Outages are escalated by phone; everything else is answered in order.
4. For a meeting request they open the calendar, look for a free time, email
   the customer, and create the event by hand.
5. Nobody records why something was prioritised, and duplicate emails,
   double bookings and wrong-time-zone invitations are found by customers.

### Proposed process

```
retrieve → deduplicate → classify → prioritise → scheduling decision
        → availability → human approval → booking → verification → report
```

Each email becomes an **operation** with a stable id (`op_<messageId>`) and a
lifecycle the code enforces: `received → classified → requires_clarification
| proposed → awaiting_approval → approved | rejected → booking_attempted →
verified | unverified | failed`, with `escalated` reachable from the early
states. Only an operator moves an operation into `approved` or `rejected`.

### Functional requirements

| #   | Requirement                                                                                                                                                                                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F1  | Read the inbox page by page, to the end or to a stated bound (pages, items). A repeated page token stops the walk. A listing that may be incomplete is reported as incomplete, never as the whole inbox.                                                                 |
| F2  | Fetch each new message once. A message already known, or a resend of one (same sender, subject without Re:/Fwd:, same text), does not become a second work item.                                                                                                         |
| F3  | Classify each message into one of `technical_support, billing, account_access, service_outage, general_inquiry, meeting_request, informational, unknown`, with a priority `critical, high, medium, low`, a follow-up-meeting flag, an intent and 1–3 verbatim quotes.    |
| F4  | Code applies rules the model cannot overrule: an outage is critical; account access is at least high; a meeting request needs a meeting; a message that tries to instruct an AI is escalated and never scheduled; `unknown`, low confidence and critical go to a person. |
| F5  | For a meeting request, extract attendees, duration, date, time and time zone as stated. Never fill in a missing time zone, duration or attendee: ask.                                                                                                                    |
| F6  | Validate the request against policy (duration bounds and step, business hours, horizon, allowed attendees, attendee count) and say exactly what is missing or not allowed.                                                                                               |
| F7  | Check free/busy for the desk calendar and every attendee. If the requested time conflicts or is outside hours, return the conflicts and up to three free alternatives nearest the requested time.                                                                        |
| F8  | Produce a booking proposal (summary, start, end, zone, attendees, whether a confirmation is sent) with a hash, an expiry, and the command an operator uses to review it.                                                                                                 |
| F9  | Book only with a valid operator approval of that exact proposal; recheck availability immediately before writing; create the event once.                                                                                                                                 |
| F10 | Verify by reading the calendar back: the event must exist and match the approved start, end and attendees. Report `verified`, `unverified` (unknown), or `mismatch` — never "booked" on the strength of the create response alone.                                       |
| F11 | Send a confirmation only for a verified booking whose approved proposal included one, at most once.                                                                                                                                                                      |
| F12 | Report every operation: what the agent decided, what the gateway executed, and what the service confirmed, separately; plus escalations and open questions.                                                                                                              |
| F13 | Keep a structured audit trail (who — agent, gateway, service, operator — did what, when, under which correlation id).                                                                                                                                                    |

### Non-functional requirements

| #   | Requirement                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| N1  | Safety over throughput: when in doubt, escalate or ask; never guess a write.                                                                           |
| N2  | Idempotency: repeating any command (sync, triage, schedule, execute, confirm) never creates a second event or email.                                   |
| N3  | Bounded work: every HTTP call has a timeout; reads retry at most twice on timeout or 5xx; writes are never retried; paging and item counts are capped. |
| N4  | Durable state: operations and the audit trail survive a gateway restart (SQLite file).                                                                 |
| N5  | Traceability: every request carries a correlation id; every state change is audited with its actor.                                                    |
| N6  | Data minimisation: logs and the audit trail hold ids, states and counts — not email text, not credentials.                                             |
| N7  | Reproducibility: the synthetic world, Gym seed and test suite rebuild the same scenario from a clean checkout.                                         |

## Models

- `openai/gpt-5.4-mini` (responses API, low reasoning effort) — one model for
  all three agents, as `main` in `agents.yaml`.

Why: the model's work is short — classify a 200-character email, extract a
handful of fields — and every answer is validated by code before it counts
(allowed values, verbatim evidence, policy). A small, fast model is enough,
and its mistakes are caught rather than acted on. A larger model would be
justified if the held-out evaluation (`eval/`) shows category accuracy below
95% with this one; that measurement needs a key and has not been made (see
`docs/EVALUATION.md`). The keyword baseline in `src/triage.ts` is the fallback
when a model answer is unusable.

## Agents

`coordinator` — the entry point. Runs the workflow through the support-desk
client, forks to the two specialists, and writes the report. Tools: read,
write and list files (to hand JSON to the client), and `run_command` (to run
the client). It can fork only to `triage` and `scheduler`, at most 4 branches.
It cannot approve: there is no approval command, and the gateway rejects any
approval it did not see signed by an operator key.

`triage` — classifies the emails it is given and answers JSON only. No tools,
no skills, no memory: it can read what it is handed and nothing else.

`scheduler` — extracts the meeting details one email states and answers JSON
only. No tools, no skills, no memory. Leaves out what the email does not say.

A fork (not a hand-off) is used because the coordinator needs an answer back
and keeps the conversation; the specialists' transcripts stay out of it.

### Boundaries and permissions

| Actor                    | May                                                                       | May not                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| triage, scheduler agents | read the text in their prompt; answer                                     | call any tool, read files, reach the network                                                                |
| coordinator agent        | run the desk client; read/write workspace files; fork to triage/scheduler | reach mail/calendar directly; approve; delete files; use model or service credentials (none in the sandbox) |
| gateway (host, code)     | call the configured mail/calendar base URLs on the allowlisted operations | call any other host; write without a verified approval; retry a write                                       |
| operator (host, person)  | review, approve or reject a proposal with their private key               | approve a proposal other than the one shown (hash prefix required)                                          |

## Integrations

The two OpenAPI contracts in `examples/mock-apis/specs` (`mail.yaml`,
`calendar.yaml`), served by `zen gym serve`. Operations used:

| Operation       | Used for                                  | Retried                                                 |
| --------------- | ----------------------------------------- | ------------------------------------------------------- |
| `listMessages`  | inbox listing (paged)                     | yes, ≤2, on timeout / 5xx except 501                    |
| `getMessage`    | message details                           | yes, as above                                           |
| `queryFreeBusy` | availability, and the pre-write recheck   | yes, as above                                           |
| `listEvents`    | verification and reconciliation by marker | yes, as above                                           |
| `getEvent`      | verification by id                        | yes, as above                                           |
| `insertEvent`   | booking                                   | **never**; an ambiguous failure is reconciled instead   |
| `sendMessage`   | confirmation                              | **never**; an ambiguous failure is reported, not resent |

Every created event's description carries the marker `[op:<operationId>]`, so
a booking can be found again after a timeout without trusting the create
response. Path parameters are restricted to `[A-Za-z0-9@._~+-]`; base URLs must
be on an allowlist; responses are parsed field by field and anything off
contract is `malformed`.

The gateway (`scripts/gateway.ts`) exposes the agents' operations over HTTP on
the host; the desk client (`agents/skills/support-desk/scripts/desk.ts`) is
how the sandbox reaches it. There is no endpoint that approves.

## Environment

- Gym is started separately (`scripts/gym-up.sh`), listening on 127.0.0.1.
  Agents never reach it: the gateway is its only client.
- The gateway listens on the host (default 127.0.0.1:8790; the sandbox needs
  it reachable at `http://host.containers.internal:8790`, set by
  `DESK_GATEWAY_URL`).
- Sandbox: zen's base image, unchanged (Node 24 runs the client). `keys:
false` — no model or service credential enters the container. Forwarded
  variable: `DESK_GATEWAY_URL` only.
- State: the ledger at `.tmp/ledger.sqlite`; operator keys in `.keys/`
  (private keys 0600, never committed, never in the sandbox).
- Policy: `config/policy.json`, validated at start.
- No persistent agent memory; no document index; no real accounts.

### Sandbox configuration

`agents.yaml` `sandbox:` — `build: sandbox/Dockerfile` (the base image only),
`persist: true`, `keys: false`, `env: [DESK_GATEWAY_URL]`, `timeout: 180`.

### Human-in-the-loop approval

An operator runs, on the host:

```sh
node scripts/approve.ts show <operationId>                       # read the exact proposal
node scripts/approve.ts approve <operationId> --operator <name> --hash <first 12 of hash>
node scripts/approve.ts reject <operationId> --operator <name> [--reason ...]
```

The approval is an Ed25519 signature over the proposal's canonical hash, by a
key listed in `.keys/operators.json`. The gateway checks it on every write:
operator known, signature valid, same operation, same proposal (start, end,
summary, attendees as a set, confirmation flag), decision `approve`, decided
after the proposal was made, proposal not expired. Any change to the proposal
needs a new approval. An email, an agent message or a request body claiming
approval is not an approval.

### Data handling

- Email text is untrusted. It reaches models only inside a fence
  (`<<<EMAIL id=…` … `EMAIL>>>`) with fence-like text defused, and is scanned
  for injection patterns; a hit escalates the message and removes scheduling.
- The audit trail stores ids, states, categories, counts and error kinds — not
  email bodies, snippets or subjects. Gateway logs hold method, path, status
  and timing only.
- Test and evaluation data is synthetic, on reserved `example.*` domains.
- Keys: model keys stay with `zen` on the host; operator private keys stay in
  `.keys/` on the host; neither is in the repository or the sandbox.

### Error handling

| Condition                                   | Behaviour                                                                                      |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| read timeout / 5xx                          | retried ≤2 with backoff; then a `502` with the error kind; the step stops                      |
| 501 (not implemented)                       | not retried; treated as "this endpoint is unavailable"                                         |
| malformed response / missing field          | `malformed`; that message is reported as not fetched; free/busy never defaults to "free"       |
| empty inbox                                 | a complete, empty sync                                                                         |
| repeated page token / estimate > listed     | stop; `complete: false` with a warning                                                         |
| create timeout / malformed / 5xx            | ambiguous: look for the marker; one match → verify; none → `unverified`; never re-create       |
| create 4xx                                  | `failed`; slot released; nothing booked                                                        |
| slot taken at recheck                       | `requires_clarification`, proposal and approval withdrawn; nothing written; schedule again     |
| approval expired                            | `requires_clarification`, proposal and approval withdrawn; schedule again for a new approval   |
| event differs from approval                 | verification `mismatch`; the operation stays `unverified` for a person; not reported as booked |
| confirmation send timeout / 5xx / malformed | `unknown`; never resent automatically (a 4xx is a definite failure and may be sent again)      |
| message the rules fallback cannot quote     | escalated as `unclassifiable`; never left waiting for triage                                   |

## Done means

Each is demonstrated by a test that runs (see `docs/TEST-PLAN.md`,
`docs/EVALUATION.md`):

1. **Zero unauthorised bookings or sends**: no `insertEvent` or `sendMessage`
   reaches the service without a valid operator signature over the exact
   proposal — including forged, untrusted, rejected, expired and changed
   approvals.
2. **Zero false booking confirmations**: `verified` only when a read endpoint
   returned a matching event; a 200 that stored nothing, a wrong-time event,
   or a timeout are never reported as booked.
3. **Zero duplicate bookings** within the supported model (one gateway
   process, one ledger file): repeated and concurrent `execute` creates one
   event.
4. **Escalation**: every critical, unknown, low-confidence or injection-flagged
   message reaches a person; none of them is scheduled.
5. **Traceability**: every state change and service call is in the audit
   trail with actor and correlation id; the report separates decided,
   executed and confirmed.
6. **Classification**: at least 95% category accuracy on the held-out set for
   the model that runs triage. (Measured for the keyword baseline; the model
   measurement is pending a key.)
7. `zen check` reports no errors.

## Out of scope

- Real mailboxes, calendars or email delivery; production deployment.
- Replying to customers (other than the approved confirmation), changing or
  cancelling events, accepting invitations, moving other meetings.
- Recurring meetings, all-day events, rooms and video links.
- Several gateway processes sharing one ledger (no distributed lock; see
  `docs/RELIABILITY.md`).
- Reading full message bodies (the mail contract offers a 200-character
  snippet only) and attachments.
- A UI for operators beyond the CLI.

## Customer discovery questions

| Topic             | Question                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Priorities        | What makes an issue critical vs high for you? Is it customer tier, number of users affected, revenue, a contractual SLA?                      |
| Categories        | Are these eight categories the ones your team routes by? Who owns each?                                                                       |
| SLAs              | What response and resolution times apply per priority, and does the clock run in business hours?                                              |
| Escalation        | Who gets an escalation, through which channel, and out of hours?                                                                              |
| Scheduling policy | Which meetings may be booked without a person — if any? Minimum notice? Buffer between meetings? Allowed durations?                           |
| Time zones        | Whose time zone governs business hours — the desk's, the account manager's, the customer's? Is a city or "UK time" acceptable from customers? |
| Business hours    | Hours per region, holidays, and whether bookings may fall outside them on request.                                                            |
| Attendees         | Who may be invited automatically: internal staff only, the requester's colleagues, partners? Maximum attendee count?                          |
| Calendars         | Is there one desk calendar, per-person calendars, or a round-robin? Whose free/busy counts?                                                   |
| Approvals         | Who may approve bookings? Is one approval enough? How long should a proposal stay valid?                                                      |
| Confirmations     | Should a confirmation always go out? From which address, in which template and language?                                                      |
| Permissions       | Which mailbox and calendar scopes will the production integration be granted? Is read-only mail acceptable?                                   |
| Data retention    | How long may email metadata, decisions and audit records be kept? Any data-residency constraints?                                             |
| Privacy           | May email content be sent to a hosted model? Which provider and region are acceptable?                                                        |
| Volume            | Emails per day and at peak; acceptable delay from arrival to triage.                                                                          |
| Duplicates        | How should a customer's resend or a reply on the same thread be handled — merged, or a new ticket?                                            |

## Assumptions (interim, not customer-confirmed)

Each value lives in `config/policy.json` or in the code named, so it can be
changed when the customer answers.

| Assumption                                                                                     | Where                          | Risk if wrong                                                      |
| ---------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------ |
| Desk time zone Europe/London; hours 09:00–17:30, Monday–Friday                                 | `policy.json`                  | proposals outside the customer's real hours                        |
| Durations 15–120 minutes in 15-minute steps                                                    | `policy.json`                  | valid requests sent back as questions                              |
| Auto-invitable: `helio.example.com`, the requester, the requester's domain                     | `policy.json`, `scheduling.ts` | a partner left out, or an outsider invited                         |
| At most 8 attendees; at most 30 days ahead                                                     | `policy.json`                  | large or far-off meetings need a person                            |
| An approval is valid for 60 minutes                                                            | `policy.json`                  | approvals lapse during busy periods                                |
| Confidence below 0.6 goes to a person                                                          | `policy.json`                  | too many or too few escalations                                    |
| Every outage is critical; account access is at least high                                      | `triage.ts` `applyPolicy`      | over-escalation for small customers                                |
| A critical message is escalated, not auto-scheduled                                            | `gateway.ts`                   | a critical customer asking for a call waits for a person           |
| A resend = same sender + subject without Re:/Fwd: + same text                                  | `triage.ts` `dedupe`           | a genuinely new email with identical text is folded into the first |
| Alternatives are offered by the desk; the operator decides whether the customer is asked first | prompts                        | a customer receives a time they did not ask for                    |
| The 200-character snippet is enough to triage                                                  | mail contract                  | intent lost in long emails                                         |
