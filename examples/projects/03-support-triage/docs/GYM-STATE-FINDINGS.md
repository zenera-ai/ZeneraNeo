# Is the Gym mock stateful? Observations

**Short answer, for Gym 1.4.12 at repository commit `06675cd`: yes.** A created
event is listed afterwards, shows up in free/busy, and survives a Gym restart
with `--keep`; `--reset` removes it. Creating the same event twice creates two
records unless Gym runs with `--seed` (then the second create returns the
first record). Reading a single event by id (`getEvent`) is not available at
all: Gym answers `501`. These are observations of the revision we ran, not
claims about other versions.

Why ask: some descriptions of the Gym mock call it stateless, while the
repository's own docs (`packages/gym/README.md`;
`examples/projects/02-api-integration/SPECIFICATION.md`, "writes are visible
to later reads") call it stateful. We observed the latter. The design does
not depend on either answer: see [What the design does with
this](#what-the-design-does-with-this).

## How Gym was run

- `zen gym serve` from this repository (`packages/cli`, version 1.4.12), with
  the two specs in `examples/mock-apis/specs` and the story in
  `gym/story.md`, world file `.tmp/gym-world.sqlite`.
- Gym writes its handlers and fills its world with an LLM. No model key was
  available, so a **scripted model** (`gym/scripted-model.ts`) stands in for
  it: an OpenAI-compatible stub that answers Gym's builder with the
  hand-written handlers in `gym/handlers/` and Gym's world agent with the
  synthetic records from `gym/world.ts`. Every handler still goes through
  Gym's own judge (`test_handler`), and storage, paging state, the request
  log and restarts are Gym's own code.
- **Consequence:** behaviour that depends on handler code (for example
  whether a duplicate create is merged) is the behaviour of _our_ handlers
  inside Gym's runtime. With a real model, Gym writes different handlers and
  those details can differ. Persistence, restart and reset behaviour, and the
  `getEvent` 501, come from Gym itself.

## Reproduce

```sh
cd examples/projects/03-support-triage
EXP_OUT=docs/evidence/gym-state/seeded   scripts/gym-experiments.sh --scripted --seed 7
EXP_OUT=docs/evidence/gym-state/unseeded scripts/gym-experiments.sh --scripted --seed 7 --unseeded
```

Each run has three phases: write, restart with `--keep`, restart with
`--reset`. Every request and response is in
`docs/evidence/gym-state/<variant>/<phase>.json`; the findings below are the
`findings` object of those files.

## Results

| #   | Question                                     | Seeded (`--seed 7`)                                                 | Unseeded                                    |
| --- | -------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------- |
| E1  | Does `insertEvent` answer with an id?        | 200, `d65pt47jp22dliefr7at`                                         | 200, `j4rjbp1cslfieu3905rc`                 |
| E2  | Can the created event be read by id?         | **no — `getEvent` answers 501**                                     | **no — 501**                                |
| E3  | Is it in `listEvents` for its window?        | yes                                                                 | yes                                         |
| E3  | Is it found by searching the marker (`q=`)?  | yes                                                                 | yes                                         |
| E4  | Does free/busy show it (calendar, attendee)? | yes, yes                                                            | yes, yes                                    |
| E5  | Same create sent twice: how many records?    | 1 (second call returns the same id)                                 | **2** (a second id, `961qaoe1od89da5tvu62`) |
| E6  | Reading an id never created                  | 501 (no fabricated record)                                          | 501                                         |
| E7  | Is a sent message readable and listed?       | yes, yes                                                            | yes, yes                                    |
| E8  | Paging, 16 messages, `maxResults=4`          | 4 pages, 16 unique ids                                              | 4 pages, 16 unique ids                      |
| E8  | Reusing a page token                         | first reuse: same page, **no next token**; second reuse: empty page | same                                        |
| E8  | A garbage page token                         | 200, empty page                                                     | 200, empty page                             |
| R1  | After restart with `--keep`                  | event listed, sent message present                                  | same                                        |
| R2  | After restart with `--reset`                 | event gone, sent message gone                                       | same                                        |

Excerpts (seeded run):

```http
POST /calendars/primary/events
{"summary":"Experiment exp-…","description":"[op:exp-…] state experiment",
 "start":{"dateTime":"2027-01-02T13:00:00.000Z","timeZone":"UTC"}, …}
→ 200 {"id":"d65pt47jp22dliefr7at","status":"confirmed", …}

GET /calendars/primary/events/d65pt47jp22dliefr7at
→ 501 {"error":"no handler for getEvent","detail":"could not write a handler for
  GET /calendars/{calendarId}/events/{eventId}: - request {"pathParams":
  {"calendarId":"ada","eventId":"ada"}, …}: the answer does not match the response schema …"}

GET /calendars/primary/events?q=exp-…
→ 200 {"items":[{"id":"d65pt47jp22dliefr7at", …}]}

POST /freeBusy {"items":[{"id":"primary"},{"id":"probe@example.org"}], …}
→ 200 {"calendars":{"primary":{"busy":[{"start":"2027-01-02T13:00:00.000Z", …}]}, …}}
```

### An earlier run disagreed on paging

The first seeded run of the same experiment (kept as
`docs/evidence/gym-state/first-run-seeded/`) listed **1 page of 4 ids with
no `nextPageToken`** while reporting `resultSizeEstimate: 16`: a listing cut
short with nothing in the response saying so except the estimate. Later runs
from a clean state did not reproduce it at first.

**Cause, found later:** this is deliberate. Gym's `PaginationLimiter`
(`packages/gym/src/paging.ts`) cuts every paginated stream after a random
1 to 10 pages by default, removing the `nextPageToken`; the request log notes
it as `cut pagination at max pages (N)`. `zen gym serve` has no option to
change it. A one-page inbox is never affected; a two-page inbox is cut after
page 1 about one time in ten. It showed up again in a validation cycle with a
131-message inbox (100 of 131 listed; log note `cut pagination at max pages (1)`).

The client treats any `resultSizeEstimate` larger than what was listed as an
incomplete listing and says so (`listing.complete: false` and a warning;
test `S09b`). Syncing again is safe (nothing is registered twice) and draws a
new random limit, so the coordinator syncs up to twice more before reporting
an incomplete inbox, and the Gym end-to-end test does the same.

## Findings worth raising upstream

1. **`getEvent` cannot be built for this spec.** Gym's judge probes the
   operation with `eventId: "ada"`, and requires both an ordinary 200 answer
   that matches the schema and the path id echoed in the answer. The `Event.id`
   pattern is `^[a-v0-9]{5,1024}$`, which `"ada"` (three characters) cannot
   match. No handler can satisfy both checks, so every model, scripted or
   real, gets `501`. Suggested fix: probe with a value generated from the
   parameter's own schema/pattern.
2. **Reused page tokens are not stable.** The first reuse returns the page
   without its continuation token; the second returns an empty page.
3. **Duplicate creates depend on the seed.** Clients must not rely on the mock
   for idempotency; `insertEvent` has no idempotency key in the spec either.

## What the design does with this

The system never assumes the mock is stateful or stateless. It assumes the
service may lie by omission:

- **Booked means seen.** A booking is `verified` only when a read endpoint
  returns a matching event. With `getEvent` at 501, `listEvents` filtered by
  the operation's marker is that evidence; the unavailable endpoint is
  recorded in the verification evidence (`S20b`). If no read endpoint answers,
  the result is `unverified`, never `verified`.
- **A stateless service would show up as `not_found`/`unverified`**, not as a
  false success (`S21`: a 200 that stores nothing).
- **Duplicates are prevented on our side**: one operation per message, a
  claimed slot per meeting, a ledger state that allows one create, and no
  retry of a write. An ambiguous failure is reconciled by searching for the
  marker, not by creating again (`S23`, `S24`).
- **The mock was not changed** to make anything pass. The handlers in
  `gym/handlers/` only stand in for the handlers Gym would otherwise ask a
  model to write.
