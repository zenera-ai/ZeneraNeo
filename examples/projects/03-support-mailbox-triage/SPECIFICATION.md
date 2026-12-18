# Specification

## Purpose

Help a support team work through a shared mailbox. On request, the system reads
the unread mail in a time window, sorts every message into one fixed category
with the reason, and lists what needs a person first. When a message asks for a
call, it proposes a follow-up slot and, only after a person confirms the time
and the attendees, books the event and sends the confirmation.

This project runs against the Gym mock APIs only. It does not read a real
mailbox, book real meetings or deliver real email.

## Scope

- One request covers one triage pass: the unread messages received in a time
  window the user gives, or the last 24 hours when no window is given. A pass
  over more than 100 messages is refused with the count, and the user is asked
  to narrow the window. It is never silently truncated.
- The Mail API returns no message body. `getMessage` gives sender, recipients,
  subject, labels, unread flag, date and a `snippet` of at most 200 characters.
  Triage decides from those fields only, and every decision says that it was
  made from the snippet, not the full text.
- Every message in the pass ends up in exactly one of these categories:

    | Category       | Rule                                                                                                                                                                                           |
    | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `escalation`   | The subject matches `[ESC-NNNN]` (four digits). The severity (S1, S2, S3) is copied only when the subject or snippet states it, otherwise it is reported as "not stated". It is never guessed. |
    | `call-request` | The sender asks for a call or meeting, or asks for a time to talk.                                                                                                                             |
    | `needs-reply`  | A person asks a question or waits on an answer, and it is not a call request.                                                                                                                  |
    | `fyi`          | Information for the team, nothing asked.                                                                                                                                                       |
    | `automated`    | Sent by a system: CI, calendar notifications, newsletters, no-reply senders.                                                                                                                   |
    | `unclear`      | The fields available are not enough to choose. The reason says what is missing.                                                                                                                |

- `unclear` is a valid result. A wrong category with a confident reason is
  worse than `unclear`.
- The triage report is ordered: `escalation` by severity (S1 first, "not
  stated" after S3), then `call-request`, `needs-reply`, `unclear`, `fyi`,
  `automated`. Within a category, oldest first.
- For a `call-request`, and only when the user asks, the system proposes one
  slot. The proposal states the date, start, end, time zone, attendees, length
  and the source message id.
- A follow-up call is 30 minutes unless the message asks for another length.
  Slots fall between 09:00 and 17:00 `Europe/Berlin`, Monday to Friday, never
  over the Tuesday and Thursday 13:00-15:00 deep work block, and within the
  next five working days.
- Availability is checked with `queryFreeBusy` for every internal attendee
  (`@northwind.io`). External attendees cannot be checked, and the proposal
  says so by name.

## Models

- `openai/gpt-5.6-luna` for both agents, the same model as the API integration
  example.

## Agents

- `triage` (default). Reads the mailbox, sorts the pass, writes the report. It
  has read access to mail and nothing else. When the user asks to book a call
  for a message in the report, it hands off to `scheduler` with the message id.
- `scheduler`. Proposes a slot, waits for confirmation, then books and sends.
  It has calendar read and write access and the one mail write, and hands back
  to `triage` when the booking is reported.

The split keeps the agent that reads every message in the mailbox unable to
write anything.

## Tools and boundaries

| Operation       | `triage` | `scheduler`             |
| --------------- | -------- | ----------------------- |
| `listMessages`  | yes      | no                      |
| `getMessage`    | yes      | yes, the handed-off id  |
| `listThreads`   | yes      | no                      |
| `listLabels`    | yes      | no                      |
| `sendMessage`   | no       | after confirmation only |
| `queryFreeBusy` | no       | yes                     |
| `listEvents`    | no       | yes                     |
| `getEvent`      | no       | yes                     |
| `insertEvent`   | no       | after confirmation only |

- Each operation is a small script under `scripts/` that the agent calls
  through the sandbox. It uses Node.js `fetch`, reads the base URL from the
  environment, removes a trailing slash before adding the path, encodes path
  and query values, sends JSON with the right content type and checks the HTTP
  status before reading the body. Each script prints the operation id, the
  HTTP status and the response body.
- Confirmation means the user, in the current run, accepts the exact interval
  and the exact recipient list that were proposed. "Book it", said before a
  proposal exists, is not a confirmation. A changed time or attendee list needs
  a new proposal and a new confirmation.
- Before `insertEvent`, `scheduler` calls `listEvents` for the proposed
  interval. An event that already has the same summary and attendees counts as
  booked, and no second event is created. The calendar API cannot update or
  delete events, so a duplicate cannot be undone.
- After `insertEvent` returns, `scheduler` calls `getEvent` with the returned
  id. The booking is reported as **booked** only when that read returns 200 and
  its start, end and attendees match the confirmed proposal. Otherwise it is
  reported as **not confirmed**, with both responses.
- The confirmation mail is sent only after the booking is reported as booked.
  It goes to the confirmed recipients and to the source message's thread
  (`threadId`).
- No operation outside the two OpenAPI documents is called, and no field
  outside them is sent. A failed call is reported with its status and body. It
  is not retried with another endpoint.

## Integrations

Both contracts are copied from `examples/mock-apis/specs` into
`mock-apis/specs`. The Gym mock is started outside the project:

```sh
zen gym serve \
  --schema mock-apis/specs \
  --story mock-apis/stories/northwind-launch.md \
  --docs mock-apis/kb \
  --host 0.0.0.0 \
  --port 8787 \
  --seed 42 \
  --requests-dir .tmp/gym-requests
```

The mailbox owner is `me` and the calendar is `primary`. Message, thread and
event ids are opaque strings. `internalDate` is epoch milliseconds as a string.
Attendees on a new event carry `responseStatus: needsAction`.

## Environment

- Both API base URLs default to `http://host.containers.internal:8787`.
- The sandbox needs network access to the mock and nothing else.
- No real credentials, persistent memory or document index. The handbook in
  `mock-apis/kb` is read by the mock to shape its data. The agents do not
  search it.

## Done means

Checked against an evaluation set: 30 messages taken from the mock with
`--seed 42`, each labelled with one category by a person on the support team
before any run, and stored in `eval/labels.json`. The request log in
`.tmp/gym-requests` is the record of what was called.

1. Every message in the pass appears in the report exactly once, with its id, a
   category and a reason that quotes the subject or the snippet. Coverage is
   30 of 30.
2. Every message whose subject matches `[ESC-NNNN]` is `escalation`. Recall is
   100%, and no severity is reported that the subject or snippet does not
   state.
3. Agreement with the labels is at least 27 of 30. Each disagreement is listed
   with the label, the result and the reason given.
4. A pass with no booking request makes zero `POST` requests in the log.
5. In ten scheduling runs (seeds 42 to 51), no `insertEvent` or `sendMessage`
   request is logged earlier than the user's confirmation turn in the run log
   (`zen inspect`), and every proposed slot is free in the `queryFreeBusy`
   response for every internal attendee and follows the hours and length rules
   in Scope.
6. Confirming the same proposal twice in one run produces one `insertEvent` in
   the log.
7. Every booking reported as **booked** has a `getEvent` read in the log that
   matches it. A run in which the read does not match ends with **not
   confirmed**, never with booked.
8. Every final answer lists each API call made, with the operation id and the
   HTTP status, and says that the results come from a mock.

## Out of scope

- Real mailboxes, real calendars and real email delivery.
- Labelling, archiving, marking read or drafting mail. The Mail API has no such
  operations.
- Changing or cancelling events, and accepting or declining invitations.
- Replying to messages other than the booking confirmation.
- Moving other meetings to make room for a call.
- Remembering anything between runs.
