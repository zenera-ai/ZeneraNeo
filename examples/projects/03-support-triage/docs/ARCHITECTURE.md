# Architecture

## The idea in one paragraph

Three agents decide; one piece of code acts. The agents read untrusted email
and produce structured opinions (a classification, a meeting request). A
small HTTP service on the host — the **gateway** — is the only thing that
talks to the mail and calendar APIs, and it applies every rule that must not
depend on a model behaving: schema validation, business policy, the
operation lifecycle, operator approval, idempotency, and read-after-write
verification. A model that is wrong, or talked into something by an email,
can make the gateway refuse; it cannot make it act.

## Components

```mermaid
flowchart LR
    subgraph host["Host (operator's machine)"]
        OP["Operator<br/>scripts/approve.ts<br/>(holds private key)"]
        GW["Gateway<br/>scripts/gateway.ts<br/>policy · lifecycle · approval check<br/>idempotency · verification"]
        LEDGER[("Ledger<br/>SQLite: operations,<br/>duplicates, audit")]
        GYM["Zenera Gym<br/>mail + calendar mock<br/>127.0.0.1:8787"]
    end
    subgraph sandbox["Zenera sandbox (no keys)"]
        CO["coordinator agent<br/>tools: read/write/list file,<br/>run_command"]
        DESK["desk.ts client"]
    end
    TR["triage agent<br/>(no tools)"]
    SC["scheduler agent<br/>(no tools)"]

    CO -- fork --> TR
    CO -- fork --> SC
    CO -- run_command --> DESK
    DESK -- "HTTP /v1/*" --> GW
    GW --> LEDGER
    OP -- "signed approve / reject" --> LEDGER
    GW -- "allowlisted operations" --> GYM
```

| Component    | File(s)                                         | Responsibility                                                                             |
| ------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------ |
| coordinator  | `agents/prompts/coordinator.md`                 | Runs the workflow, forks to specialists, writes the report                                 |
| triage       | `agents/prompts/triage.md`                      | Category, priority, follow-up flag, evidence quotes (JSON)                                 |
| scheduler    | `agents/prompts/scheduler.md`                   | Meeting fields the email states (JSON)                                                     |
| desk client  | `agents/skills/support-desk/scripts/desk.ts`    | The agent's only door: thin HTTP client, argument validation                               |
| gateway      | `src/gateway.ts`, `scripts/gateway.ts`          | Routes; turns agent output into validated, audited state changes                           |
| triage rules | `src/triage.ts`                                 | Dedupe, fencing, injection signals, answer validation, policy, keyword baseline            |
| scheduling   | `src/scheduling.ts`, `src/time.ts`              | Request validation, business hours in the policy zone, free slots, conflicts, alternatives |
| approval     | `src/approval.ts`, `scripts/approve.ts`         | Canonical proposal hash, Ed25519 sign/verify, the approval check                           |
| executor     | `src/executor.ts`                               | Recheck, claim, create once, reconcile, verify, confirm                                    |
| ledger       | `src/ledger.ts`                                 | Durable operations, legal transitions (compare-and-set), slot claims, audit trail          |
| API clients  | `src/http.ts`, `src/mail.ts`, `src/calendar.ts` | Allowlist, timeouts, bounded read retries, no write retries, strict response parsing       |

### Why this many agents, and no more

The three responsibilities in the brief — triage, scheduling, execution and
verification — map to two agents and one piece of code. Execution and
verification are not an agent: they need no judgement, only rules, and the
rules are the part that must not be argued with. Triage and scheduling are
separate agents because they need different instructions and nothing else
(no tools), which keeps each prompt short and each answer easy to validate.
The coordinator forks to them rather than handing off, so the conversation
and the report stay in one place.

## Workflow and lifecycle

```mermaid
stateDiagram-v2
    [*] --> received: sync (new, not a duplicate)
    received --> classified: triage answer validated
    received --> escalated
    received --> failed
    classified --> escalated: critical / unknown / low confidence / injection
    classified --> requires_clarification: missing or invalid details,<br/>or time not free
    classified --> proposed: free slot found
    requires_clarification --> proposed: details given / alternative chosen
    requires_clarification --> escalated
    proposed --> awaiting_approval
    proposed --> requires_clarification: interrupted proposal, new request incomplete
    proposed --> escalated
    awaiting_approval --> approved: operator signs (host)
    awaiting_approval --> rejected: operator signs (host)
    awaiting_approval --> proposed: proposal replaced
    awaiting_approval --> requires_clarification: new request incomplete<br/>or time not free (proposal and approval dropped)
    awaiting_approval --> escalated
    approved --> booking_attempted: recheck free + claim slot (one transaction)
    approved --> proposed: proposal replaced
    approved --> requires_clarification: slot taken / approval expired /<br/>new request incomplete (proposal and approval dropped)
    approved --> escalated
    booking_attempted --> verified: event read back and matches
    booking_attempted --> unverified: unknown / not found / mismatch
    booking_attempted --> failed: create refused (4xx)
    unverified --> verified: reconcile finds a matching event
    unverified --> escalated
    unverified --> failed
    verified --> [*]
    rejected --> [*]
    failed --> [*]
    escalated --> [*]
```

`TRANSITIONS` in `src/ledger.ts` is this diagram; every move goes through
`Ledger.transition`, which refuses an edge that is not in it and a stale
version. `booking_attempted` can only be entered from `approved`.

## The approval boundary

```mermaid
sequenceDiagram
    autonumber
    participant A as coordinator (sandbox)
    participant G as gateway (host)
    participant L as ledger
    participant O as operator (host)
    participant C as calendar (Gym)

    A->>G: schedule op_x (scheduler's JSON)
    G->>C: queryFreeBusy
    G->>L: proposal + hash, state awaiting_approval
    G-->>A: proposal, hash, "operator runs approve.ts show op_x"
    Note over A,O: the agent has no approve command and no key
    O->>L: approve.ts show op_x (reads the proposal)
    O->>L: approve.ts approve op_x --hash <prefix> (Ed25519 signature)
    A->>G: execute op_x
    G->>G: checkApproval: known key, valid signature,<br/>same op, same proposal hash, not expired
    G->>C: queryFreeBusy (recheck)
    G->>L: claim slot, state booking_attempted
    G->>C: insertEvent (description carries [op:op_x])
    G->>C: getEvent / listEvents q=[op:op_x]
    G->>L: verified | unverified (+ evidence)
    G-->>A: outcome
```

## Booking verification

```mermaid
flowchart TD
    A[insertEvent] -->|200 with id| V
    A -->|timeout / 5xx / malformed:<br/>may have happened| R[listEvents q=marker]
    A -->|4xx: definitely not| F[failed, slot released]
    R -->|exactly one| V
    R -->|none or several| U[unverified — never re-created]
    V[verify: getEvent + listEvents by marker] -->|a read matches, nothing contradicts| OK[verified]
    V -->|reads answer, event absent| NF[not_found → unverified]
    V -->|event differs| MM[mismatch → unverified]
    V -->|no read endpoint answers| U
```

## Decided, executed, confirmed

The report (`GET /v1/report`, `desk.ts report`) keeps three things apart for
each operation:

- `agentDecided` — what the model proposed (category, priority, source,
  confidence), and `policyAdjusted` — what code changed;
- `toolExecuted` — whether the gateway sent a write (`calendar.insertEvent`);
- `serviceConfirmed` — what a read of the calendar showed (`status`,
  `eventId`, evidence).

## Observability

| Signal                    | Where                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------ |
| correlation id            | every gateway request (`req_…`, or a caller-supplied one); on every audit entry                  |
| source message id         | operation id `op_<messageId>`; report `messageId`                                                |
| agent decision            | audit `triage.proposed`, `schedule.extracted`; report `agentDecided`                             |
| policy changes            | audit `triage.policy`; report `policyAdjusted`                                                   |
| tool invocation           | gateway log `upstream METHOD path status ms attempt=n` (no bodies)                               |
| service evidence          | audit `inbox.listed`, `schedule.freebusy`, `booking.create_acknowledged`, `booking.verification` |
| approval                  | audit `state.approved` / `state.rejected` with actor `operator`; report `approval`               |
| booking / verification    | report `toolExecuted`, `serviceConfirmed`; `status` shows `verification.evidence/problems`       |
| errors / escalation       | audit `*.error`, `*.refused`, `state.escalated` with reason                                      |
| duration                  | gateway log per request; Gym's request log per service call                                      |
| model tokens              | in the Zenera session trajectory (`zen inspect`), when run with a model — not measured here      |
| what the service received | Gym's request log, `.tmp/gym-requests/*.md`, one file per request                                |
