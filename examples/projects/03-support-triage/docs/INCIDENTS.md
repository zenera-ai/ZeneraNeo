# Incidents found while building and validating

Each was found by a test or an experiment, not by inspection afterwards.
Where code changed, a regression test pins it.

## I1 — Gym cannot build `getEvent` for this spec (upstream)

- **Seen:** every `GET /calendars/{calendarId}/events/{eventId}` answers
  `501 no handler for getEvent`, seeded or not.
- **Cause:** Gym's judge probes the operation with `eventId: "ada"` and
  requires a schema-valid 200 that echoes the path id. `Event.id` must match
  `^[a-v0-9]{5,1024}$`; `"ada"` cannot. No handler passes both checks.
- **Impact:** read-after-write by id is impossible against Gym. A design that
  needed it would either report every booking unverified or — worse — trust
  the create response.
- **Response:** verification also searches `listEvents` for the operation's
  marker; the unavailable endpoint is recorded as evidence (`S20b`). If no
  read answers, the result is `unverified`. Reported upstream-worthy in
  `GYM-STATE-FINDINGS.md`. The mock was not changed.

## I2 — A Gym listing cut short without a page token

- **Seen once:** the first seeded experiment run listed 1 page of 4 ids,
  without `nextPageToken`, while `resultSizeEstimate` said 16. Later clean
  runs did not reproduce it.
- **Impact:** a naive client stops and believes it has read the whole inbox
  — emails silently never triaged.
- **Response:** an estimate larger than what was listed marks the listing
  incomplete with a warning (`S09b`), and the coordinator is told never to
  present an incomplete listing as complete. Cause not found; evidence kept.

## I3 — Reused page tokens are not stable in Gym

- **Seen:** reusing a token returns the page without its continuation token
  the first time and an empty page the second time.
- **Response:** the client never reuses a token, stops on a repeated one
  (`S09`), and reports the listing incomplete.

## I4 — The keyword baseline's evidence failed its own validation (fixed, R1)

- **Seen:** a unit test fed a baseline answer back through
  `validateClassification` and it was rejected: the quoted evidence spanned
  the subject and the text (`"call?. Could we schedule…"`), which is not a
  verbatim quote of either.
- **Impact:** every baseline answer for such an email would have been
  rejected, leaving it unclassified — exactly when the fallback is needed.
- **Fix:** the score still uses subject and text together, but evidence is
  taken from one field at a time. Regression test `R1`.

## I5 — A second `confirm` after an ambiguous send (fixed, R3)

- **Seen in review of `Executor.confirm`:** any stored confirmation status
  returned `already_sent`, including `attempted` and `unknown` — so the
  report could say "sent" for an email whose fate was unknown.
- **Fix:** `sent` → `already_sent`; `attempted`/`unknown` → `unknown`, not
  resent; `failed` (a definite refusal) may be tried again. Regression test
  `R3` sends slowly, times out, calls `confirm` twice, and checks one email
  went out and both answers were `unknown`.

## I6 — Node's type stripping refused a TypeScript feature (fixed, R4)

- **Seen:** the gateway crashed on start with
  `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` (a constructor parameter property),
  while the type checker and the test runner were happy.
- **Fix:** plain fields. Regression test `R4` runs Node's own
  `stripTypeScriptTypes` over every `.ts` file in the project.

## I7 — The scripted Gym model built the wrong handler (fixed, R2)

- **Seen:** Gym's builder brief mentions sibling operations; matching the
  first operation name in the text picked the wrong one.
- **Fix:** the operation is read from the brief's `operationId:` line only.
  Regression test `R2`.

## I8 — The approval tests did not isolate the signature check

- **Seen:** with the executor's approval and state checks removed by hand,
  only one test failed, because the ledger's transition table still refused
  the booking.
- **Fix:** security tests force an operation into `approved` with a missing,
  forged, untrusted or rejecting signature and assert the executor refuses
  each (`S28`). See `SECURITY.md`, "The mutation run".

## I9 — A stale Gym request log broke the end-to-end counts (fixed)

- **Seen:** the first Gym E2E run counted 5 creates; four were from earlier
  experiments, kept in `.tmp/gym-requests`.
- **Fix:** `gym-up.sh` clears the request log whenever it resets the world, so
  a clean run's log is that run's alone.

## I10–I19 — Findings of the first code review (fixed)

An automated review of the pull request raised ten findings. Each was checked
against the code before changing anything; all ten were real. Every fix has a
test that fails on the code before the fix (37 tests in all) and passes after
it: `test/regression/review-findings.test.ts` and new rows in the unit tests.

| #   | Finding                                                                                                                                                                                                                        | Fix                                                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| I10 | The confirmation send was marked `attempted` by a read and a separate write. One gateway process could not interleave there (no `await` between them), but two processes on one ledger file could both send.                   | `Ledger.claimConfirmation` reads and marks in one transaction; only the caller that claims it sends. Tests: two ledgers on one file; five concurrent HTTP confirms send one email.                     |
| I11 | Rescheduling an approved operation with an incomplete request, or to a time that needs a choice, kept the old proposal and its valid signature: `execute` could still book the meeting the latest request no longer described. | Both paths now move the operation to `requires_clarification` and drop the proposal and approval (new edges from `awaiting_approval` and `approved`). `execute` refuses; nothing reaches the calendar. |
| I12 | The policy loader checked only some values. `slotStepMinutes: 0` passed and the slot search never ended.                                                                                                                       | Every numeric value is a bounded whole number (`slotStepMinutes` 5..1440, `alternatives` 1..20, …); weekdays, domains, sender and confidence are type-checked.                                         |
| I13 | `desk.ts` accepted absolute `.json` paths such as `/etc/x.json`, and a symlink inside the workspace could lead out.                                                                                                            | The path must be relative, contain no `..` segment, and resolve (after following symlinks) inside the working directory.                                                                               |
| I14 | `listEvents` treated a malformed `nextPageToken` (for example a number), a repeated token or the page limit as the end of the listing. Verification could then call a booked event missing.                                    | Only an absent token ends a listing; anything else that cannot be followed is a `malformed` error, which verification records as "could not check", not as "not found".                                |
| I15 | The slot claim and the `approved → booking_attempted` transition were two writes. If the transition lost a race, the claim stayed and blocked that meeting.                                                                    | The claim is made inside `Ledger.transition`, in the same transaction: both commit or neither does.                                                                                                    |
| I16 | After an ambiguous create, the reconciliation read ran outside error handling. If it failed too, the gateway answered 500 and left the operation in `booking_attempted`.                                                       | The operation moves to `unverified` with the reason recorded; `reconcile` also turns a failed read into `unverified` instead of an error, and finishes the job once the calendar answers.              |
| I17 | `Date.parse` rolls impossible dates over (`2026-09-31` is read as 1 October), and `dateTo` was not parsed at all.                                                                                                              | `isCalendarDate` requires the parsed date to round-trip unchanged, for both ends; a range running past the booking horizon is refused, which also bounds the day-by-day slot search.                   |
| I18 | `Number(item.confidence)` accepted `"0.99"` and `null` (as 0).                                                                                                                                                                 | Confidence must already be a JSON number in 0..1.                                                                                                                                                      |
| I19 | The schema accepted up to five evidence quotes; the specification and the prompt say one to three.                                                                                                                             | The limit is three.                                                                                                                                                                                    |

What this says about the earlier work: the happy path and the documented
failure cases were tested; the gaps were at the edges of input validation and
in two places where "one transaction" was assumed but not written. The review
also noted that it may not have covered every file, so it is not evidence that
nothing else is wrong.

## I20–I28 — Findings of an independent review of the core files (fixed)

The automated review noted that it may not have covered `executor.ts`,
`gateway.ts` and `ledger.ts`, so those files were reviewed again separately,
looking for places where the code breaks its own documented guarantees. Each
finding below was reproduced with a script before it was fixed; each fix has
a test that fails on the previous commit (11 tests) and passes after it.

| #   | Finding                                                                                                                                                                                                                                                      | Fix                                                                                                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I20 | A confirmation answered 5xx was recorded `failed`, and `failed` may be sent again. A proxy that delivered the email and answered 502 produced two emails.                                                                                                    | One rule for both writes (`isAmbiguousWriteError`): timeout, malformed or 5xx other than 501 means "may have happened" — recorded `unknown`, never resent. A 4xx is still a definite failure.                 |
| I21 | After `slot_taken` or an expired approval, the operation went back to `proposed`, from which nothing could move it: `schedule` answered 409 and `approve.ts` needs `awaiting_approval`. The operator could also approve a proposal that had already expired. | Both now move to `requires_clarification`, withdrawing the proposal and approval; scheduling again works. `approve.ts` refuses an expired proposal. A `proposed` left by an interrupted call can be replaced. |
| I22 | When the older copy of a resent email was fetched after the newer one (its first read failed), it became a second work item: deduplication named the older copy the original.                                                                                | Within a group of copies, the one that already has an operation stays the work item; the late copy is recorded as its duplicate.                                                                              |
| I23 | A message with no quotable keyword hit (subject "Hi", or only "P1") got a rules classification with no evidence, which validation rejects: it stayed `received` and never reached a person.                                                                  | The fallback quotes the subject or the start of the text; a message the rules fallback still cannot classify validly is escalated as `unclassifiable`.                                                        |
| I24 | The 200-per-call cap applied to the rules fallback's whole backlog (413 for ever above 200 pending), and a wrapped `{classifications: […]}` skipped the cap.                                                                                                 | The cap applies to classifications sent in, wrapped or not; the rules fallback classifies the backlog itself.                                                                                                 |
| I25 | `approve.ts` printed the email subject and the proposal summary raw: escape sequences could rewrite what the operator reads next to the hash.                                                                                                                | `printable` replaces control and bidirectional-override characters and caps the length of everything email-derived shown to the operator.                                                                     |
| I26 | `schedule.extracted` put the meeting summary and attendee addresses in the audit trail, which the specification says holds no email text. Verification mismatches named them too.                                                                            | The audit trail records which fields were extracted, counts and dates; mismatches say what differs, not the text.                                                                                             |
| I27 | A local database error just after a successful create (say, the ledger locked by `approve.ts` for over 5 s) was taken for a refusal: the operation was marked `failed` and its slot freed, though the event existed.                                         | Only the create call is inside the error handling; recording its result happens after. The operation stays `booking_attempted` and `reconcile` finishes it.                                                   |
| I28 | `/v1/schedule` decided on the state it read before awaiting the calendar; an overlapping call could change the operation in between.                                                                                                                         | After the calendar answers, a changed operation version means 409 "schedule again"; the transitions also carry the expected version.                                                                          |

Checked and found sound by the same review: the compare-and-set and slot
claim on booking, the hash-and-signature binding in `checkApproval`, the
ambiguity rule for creates, positive-evidence verification, and the bounds on
paging and retries.
