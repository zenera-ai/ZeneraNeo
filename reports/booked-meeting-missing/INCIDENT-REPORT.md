# Incident report: "The agent told me it booked the call, but the meeting is not in the calendar"

- Spec under test: [`examples/mock-apis/specs/calendar.yaml`](../../examples/mock-apis/specs/calendar.yaml) (`insertEvent`, `getEvent`, `listEvents`)
- Reproduction: [`packages/gym/test/booking-trace.test.ts`](../../packages/gym/test/booking-trace.test.ts)
- Change that ships with this report: every Gym response carries `x-gym-request-id`, and the Gym log line prints the same id ([`server.ts`](../../packages/gym/src/server.ts), [`logger.ts`](../../packages/gym/src/logger.ts))

## 1. How I reproduced it

```sh
npm run build
npx vitest run packages/gym/test/booking-trace.test.ts
```

The suite starts `@zenera/gym` on the real `calendar.yaml` contract with fixed handlers and seed 7, so every run gives the same answers. It reproduces three ways a customer ends up saying the sentence above:

1. **The write is answered, nothing is kept.** `POST /calendars/primary/events` returns 200 with a schema-valid `Event` (`id: "evt99001"`, `status: "confirmed"`). The next `GET /calendars/primary/events` returns `items: []` and `GET /calendars/primary/events/evt99001` returns 404. An agent that takes the 200 as proof reports "booked".
2. **The write lands on another calendar.** `POST /calendars/alex.rivera@northwind.io/events` stores `evt12345`, and a read-back on that same calendar finds it. The customer looks at `primary` and sees nothing.
3. **The call never reaches an operation.** `POST /calendars/primary/event` (singular) returns 404. Gym writes request dumps only for matched operations, so this call leaves no file in `--requests-dir`. An agent that drops the error can still say "booked".

The "agent" in these tests is a scripted tool layer, not a live model: one path trusts the 200, the other (`bookWithReadback`) reads the event back before it says yes. I kept the model out because its wording is not what is under test; the question is what the tool layer sees and what it is allowed to conclude.

### Which kind of "wrong" each case is

Separating three kinds of "wrong":

| Case | Contract (body breaks the schema) | Semantics (valid, but about the wrong thing) | State (two calls disagree because the mock remembers nothing) |
| ---- | --------------------------------- | -------------------------------------------- | ------------------------------------------------------------- |
| 1    | no                                | no                                           | **yes**: expected from a mock without memory                  |
| 2    | no                                | **yes**: the agent picked the wrong calendar | no                                                            |
| 3    | no                                | no                                           | no: a correct 404 that the agent ignored                      |

I found no contract defect in the mock. Case 1 matters for a different reason: on this mock a read-back can never prove a booking, because the mock does not keep it. So the evidence has to come from what the service received, not from what it returns later.

## 2. How to tell what the agent did from what the service did

The agent's final message is a claim, not evidence. Four questions separate the two sides:

| Question                                | Agent side                                                  | Service side                                                                           |
| --------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Did the agent make a tool call at all?  | Tool-call trace: arguments, HTTP status, `x-gym-request-id` | A dump in `--requests-dir` whose file name ends in that id, `operationId: insertEvent` |
| Which calendar did the service receive? | The `calendarId`, times and time zone the agent passed      | `pathParams.calendarId` and the request body in that dump                              |
| Did the write persist?                  | Whether the agent read the event back after the 200         | In production: `GET .../events/{eventId}`. On the mock: not answerable (case 1)        |
| Was the call rejected?                  | Status and request id recorded by the tool wrapper          | The Gym log line with the same id and its `[CLIENT_ERROR: ...]` tag                    |

With the request id recorded on both sides, the triage is short:

- No tool call in the trace and no dump: the model claimed a booking it never attempted.
- Tool call with 400/404/405 and a matching log line: the agent got an error and reported success.
- Dump shows a 200 on calendar X while the customer checks Y: target mismatch.
- Dump shows a 200 on the right calendar and the event is still missing later: the backend lost it (on the mock this is case 1 and expected).

## 3. Most likely causes, ranked

This ranking is my judgement for a production deployment; the tests show each cause is possible and how it looks, not how often it happens.

1. **A 200 was taken as a booking without a read-back.** Case 1 shows the agent has no way to notice when the write does not stick. In a real deployment the same symptom comes from asynchronous calendar sync, a staging backend, or a restarted sandbox. It ranks first because nothing in a typical booking tool checks for it.
2. **Wrong target calendar or time zone.** Case 2 passes its own read-back and still fails the customer. A service account's `primary` calendar instead of the user's calendar produces exactly this report.
3. **The agent ignored a failed call.** Case 3. Before this change a 404 left no dump and no id, so support could not prove the call failed; now the response and the log line share an id.

## 4. What I would say to the customer

> Hi Alex,
>
> Thanks for flagging this. I checked, and the meeting is not on your primary calendar.
>
> The booking step got a confirmation back, so the agent told you it was booked, but the event did not show up when we looked at the calendar itself. We are now checking whether it went to a different calendar or was never saved.
>
> I have not sent new invites, so nobody gets a duplicate. If 14:00 Berlin time tomorrow with Sarah and Marcus still works, reply "go ahead" and I will book it and check it is on your primary calendar before I confirm.
>
> Mike

It confirms what the customer saw, says what we know and what we are checking, avoids duplicate invites, and asks for one thing.

## 5. What I would change so the next report takes minutes

### Shipped here

- `x-gym-request-id` on every response, errors included. Gym already generated this id for each request and used it in the dump file name, but never gave it to the caller, so matching a tool call to a dump meant guessing by timestamp.
- The same id in the Gym log line, including the line for an unexpected 500. A 404 has no dump file, so without this the id on an error response pointed at nothing.
- The header is listed in the CLI skill reference (`packages/cli/templates/editor/.github/skills/zen-cli/references/gym.md`).

### For the booking tool and the agent (shown in `bookWithReadback`)

1. After a 200 on `POST .../events`, read the event back and require the same `id` and `summary` before returning `booked: true`. Against case 1 it returns `read-after-write failed (404)` instead of "booked".
2. Keep a receipt per write in the run trace: `postRequestId`, `verifyRequestId`, `calendarId`, `eventId`, start time, status. Support can then tell a model claim, a wrong calendar and a lost write apart in one lookup.
3. Resolve the target calendar and time zone explicitly and repeat them in the confirmation the customer sees.
