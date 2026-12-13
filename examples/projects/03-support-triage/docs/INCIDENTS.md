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
