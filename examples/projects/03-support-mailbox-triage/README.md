# 03 - Support Mailbox Triage

A specification written from a one-line brief:

> "Our support team triages a shared mailbox and books follow-up calls. We want
> help with that."

[SPECIFICATION.md](SPECIFICATION.md) is the result. This file holds what the
brief did not say: the questions to ask the customer first, and what the
specification assumes until they answer. Each assumption names the line in the
specification it affects, so an answer becomes a one-line edit.

The specification is written against the mock APIs in
[`examples/mock-apis`](../../mock-apis): the mail and calendar contracts, the
Northwind story and its handbook. Like
[02 - API Integration](../02-api-integration/README.md), it is the input to
`zen init` and `/spec-sync-project`, not a generated project.

## What the contracts decide before the customer does

Reading `mail.yaml` and `calendar.yaml` settles three things the brief leaves
open, and the specification is built around them:

- **There is no message body.** `Message` has a `snippet` of at most 200
  characters and no body field. Triage works from sender, subject, snippet and
  labels, and has to say so. A category that needs the full text is `unclear`.
- **Triage cannot be written back to the mailbox.** `listLabels` lists labels,
  but nothing applies one, archives, marks read or drafts. The only mail write
  is `sendMessage`, which sends. Triage results can only be a report.
- **A booking cannot be undone.** The calendar has `insertEvent` and no update
  or delete. A duplicate or wrong event stays. That is why the specification
  checks `listEvents` before booking and reads the event back with `getEvent`
  before it says "booked".

## Questions for the customer

Asked in this order. The first three change the design. The rest change values.

1. **What does "triage" produce for you today?** A label, an owner, a reply, a
   ticket in another system? The mock cannot write any of these back to the
   mailbox, so the answer decides whether a report is enough or a ticketing
   integration is the real first step.
2. **Who confirms a booking, and how?** One person on shift, or whoever runs
   the agent? Is a confirmation typed in the same session enough, or does it
   need a second person for external customers?
3. **Is this a shared mailbox the whole team reads, or one person's?** The mock
   mailbox belongs to Alex Rivera, an engineering lead. If several people work
   the same mailbox, two of them can triage the same message or book the same
   call. The duplicate check in the specification covers bookings only.
4. **What categories do you use now**, and is there one you would add? Billing,
   bug report and feature request are common ones not in the list.
5. **How long is a follow-up call, and in which hours do you take them?** The
   handbook gives lengths for internal meetings only.
6. **Who attends a follow-up call?** The requester, the person who owns the
   account, an engineer on escalations?
7. **Can the agent see external attendees' calendars?** Customers like Acme
   Logistics are outside `northwind.io`.
8. **What does the confirmation mail say, and who may it go to?** Is sending to
   a customer allowed, or internal only?
9. **How much mail arrives in a day**, and how often would you run a pass?
10. **Which 30 messages would you trust as a test set**, and who on the team
    can label them?

## What the specification assumes meanwhile

| #   | Assumption                                                                                                                                     | Where in the specification         | Changes if                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------- |
| A1  | Triage output is a report in the run. Nothing is written to the mailbox.                                                                       | Scope; Out of scope                | Q1 names a label, owner or ticket system           |
| A2  | The person running the agent confirms bookings in the same run, by accepting the exact time and recipients.                                    | Tools and boundaries, confirmation | Q2 asks for a second approver                      |
| A3  | The Alex Rivera mailbox (`me`) stands in for the shared mailbox.                                                                               | Integrations                       | Q3 gives a shared mailbox address or several users |
| A4  | Six categories: `escalation`, `call-request`, `needs-reply`, `fyi`, `automated`, `unclear`. Escalations follow the `[ESC-NNNN]` handbook rule. | Scope, category table              | Q4 adds or renames categories                      |
| A5  | Calls are 30 minutes, 09:00-17:00 Berlin, weekdays, within five working days, never over the Tuesday and Thursday deep work block.             | Scope                              | Q5                                                 |
| A6  | Attendees are the sender of the source message and the mailbox owner.                                                                          | Scope, proposal                    | Q6                                                 |
| A7  | Only `@northwind.io` attendees are checked for availability. External ones are named as unchecked.                                             | Scope                              | Q7                                                 |
| A8  | One confirmation mail, to the confirmed recipients, in the source thread.                                                                      | Tools and boundaries               | Q8                                                 |
| A9  | A pass covers at most 100 messages. Larger windows are refused with the count.                                                                 | Scope                              | Q9 gives real volumes                              |
| A10 | The evaluation set is 30 messages from the mock with `--seed 42`, labelled by a person before any run. Target agreement is 27 of 30.           | Done means                         | Q10, or the customer sets another bar              |
| A11 | Both agents use the model from the API integration example.                                                                                    | Models                             | The customer has a model or provider requirement   |

## Not settled by this specification

- **How the mock behaves between calls.** `docs/integrations.md` describes Gym
  as stateful (what a POST writes, the next GET reads). The specification does
  not rely on it: a booking is only "booked" when `getEvent` returns a matching
  event, and a mismatch is reported, not explained away.
- **Triage quality on full emails.** With snippets only, some messages will be
  `unclear` that a person would sort at a glance. The evaluation set shows how
  many.
- **Severity from the handbook.** `kb/support.md` says calendar sync bugs that
  shift times are always S2. The specification still reports severity only
  when the message states it, because the agents do not read the handbook and
  a rule applied from a snippet is a guess. Whether `triage` should apply that
  rule is a question for customer success, who own severity.
