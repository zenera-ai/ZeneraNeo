# Reliability and idempotency

## What is guaranteed, and under which execution model

**Supported model: one gateway process with one ledger file.** Agents may run
commands any number of times, in any order, concurrently through that
gateway. Under that model:

| Guarantee                              | How                                                                                                                                                                                                             | Test                      |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| One work item per email                | Operation id is `op_<messageId>`; `receive` is idempotent; resends are folded by fingerprint into the copy that already has an operation, whichever arrives first                                               | `S10`, unit ledger, `I22` |
| At most one create per operation       | Only `approved → booking_attempted` leads to a create, via compare-and-set on the row version; a second `execute` returns `already_done`                                                                        | `S23`                     |
| At most one active booking per meeting | Unique slot key (start, end, sorted attendees) claimed in the same transaction as `approved → booking_attempted`; a different operation for the same meeting is refused, and a lost race leaves no claim behind | `S23`, unit ledger, `I15` |
| No blind retries of a write            | `JsonClient.write` never retries; an ambiguous create is reconciled by marker                                                                                                                                   | `S24`, `S24b`, `S25c`     |
| At most one confirmation               | `claimConfirmation` reads and marks the send in one transaction before any network call; `sent` → `already_sent`; `attempted`/`unknown` → not resent                                                            | `R3`, `S29`, `I10`        |
| State survives restart                 | SQLite file, WAL                                                                                                                                                                                                | unit ledger               |

**Not guaranteed:**

- **Several gateways sharing one ledger, or several ledgers.** SQLite
  serialises writers on one file, and the compare-and-set, the slot claim
  and the confirmation claim are each one transaction, so they would hold for
  gateways on one machine sharing the file. Only the confirmation claim was
  tested that way (two ledgers on one file); running several gateways is not
  supported. Across machines nothing coordinates them.
- **Exactly-once at the calendar.** The calendar API has no idempotency key.
  If a create times out _and_ the event is not yet visible when we look, the
  operation stays `unverified` and a person decides. We never create again
  automatically, so the failure mode is "maybe zero events, flagged", never
  "two events".
- **Crash between "create sent" and "result recorded".** The operation is
  left in `booking_attempted`. `reconcile` finds the event by its marker, or
  reports it unverified. It does not re-create.

## Ambiguous failures: reconcile, don't retry

```
insertEvent
 ├─ 200 + id            → verify
 ├─ 4xx                 → failed (definite: nothing was created), slot released
 └─ timeout / 5xx (not 501) / malformed body
        → the create may have happened
        → listEvents q=[op:<id>] in a window around the slot
              ├─ exactly one → verify that one
              ├─ none / several → unverified (a person decides; reconcile can be re-run)
              └─ the read itself fails → unverified, reason recorded (reconcile can be re-run)
```

A listing is used as evidence only if it is complete: a page token that is
malformed, repeats, or runs past the page limit makes the read fail instead
of quietly ending it, so "not in the listing" never comes from half a listing.

The same rule (`isAmbiguousWriteError`) applies to the confirmation email:
a send that timed out, answered 5xx (other than 501) or answered malformed
is recorded as `unknown` and is not resent. Only a 4xx is a definite failure.

## Verification

`verified` requires positive evidence from the service: `getEvent` or
`listEvents` (by marker) returns an event with the approved start, end and
attendees, and no read contradicts it. Otherwise:

- `not_found` — reads answered, the event is not there (a "200 that stored
  nothing", `S21`);
- `mismatch` — an event exists but differs (`S22`);
- `unverified` — no read endpoint answered.

All three leave the operation `unverified`, and none is reported as booked.

## Bounded work

| Limit               | Value                                | Where                |
| ------------------- | ------------------------------------ | -------------------- |
| HTTP timeout        | 15 s (`DESK_HTTP_TIMEOUT_MS`)        | `src/runtime.ts`     |
| Read retries        | 2, backoff 250 ms × 2ⁿ, not on 501   | `src/http.ts`        |
| Write retries       | 0                                    | `src/http.ts`        |
| Inbox pages / items | 20 / 200 per sync (caller may lower) | `src/gateway.ts`     |
| Event listing pages | 10                                   | `src/calendar.ts`    |
| Gateway body        | 256 KB                               | `src/gateway.ts`     |
| Proposal validity   | 60 min                               | `config/policy.json` |
| Desk client call    | 120 s                                | `desk.ts`            |
