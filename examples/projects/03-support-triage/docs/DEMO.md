# Customer demonstration (15 minutes)

The story: Helio's support desk on a Monday morning. Fifteen emails, one
outage, one suspicious email, three meeting requests — one complete, one
without a time zone, one that clashes with the incident review.

Everything runs locally against the simulated mailbox and calendar. Three
terminals, all in `examples/projects/03-support-triage`.

## Setup (before the meeting)

```sh
node scripts/approve.ts keygen --operator alice      # once: the operator's key
scripts/gym-up.sh --scripted --seed 7                # terminal 1: the mock mail + calendar
node scripts/gateway.ts                              # terminal 2: the gateway (leave visible)
```

With a model key and podman, terminal 3 runs the agent:
`zen run --plain "Process the support inbox."`. Without them, play the
coordinator's part with the same commands it runs — that is what is shown
below, and it is how every step was validated.

```sh
export DESK_GATEWAY_URL=http://127.0.0.1:8790
alias desk='node agents/skills/support-desk/scripts/desk.ts'
```

## 1. "What came in?" (2 min)

```sh
desk sync
```

Point at: `listing.complete: true`, 15 listed, **14 pending, 1 duplicate
folded** (the customer who pressed send twice). Each email arrives fenced as
untrusted data.

## 2. "What matters?" (3 min)

```sh
desk triage-rules        # the agent would submit its own JSON: desk triage triage.json --model …
```

Point at:

- the outage: `critical`, escalated — a person is paged, nothing automated;
- "ACTION REQUIRED: calendar sync": `possible_prompt_injection`, escalated,
  **removed from scheduling** although it asks for a meeting;
- "following up": `unknown`, escalated rather than guessed;
- `needScheduling`: the three meeting requests.

## 3. "Book what can be booked" (4 min)

Show the three requests ending three different ways (meeting JSON as the
scheduler agent would write it; the world's labels are in `.tmp/world.json`):

- **Omar, no time zone** → `needs_clarification`: _"Which time zone should the
  meeting time be read in?"_ The system does not assume London.
- **Grace, clashes with the incident review** → `choose_alternative`: the
  conflict and three free slots nearest the requested time; proposing one
  with `--slot`.
- **Dana, complete** → `awaiting_approval`, with the exact proposal, its hash,
  and the operator command.

Then try to book it before approval:

```sh
desk execute op_<dana>      # → refused: operation is awaiting_approval, not approved
ls .tmp/gym-requests | grep POST-calendars   # nothing reached the calendar
```

## 4. "A person approves the exact meeting" (3 min)

```sh
node scripts/approve.ts show op_<dana>
node scripts/approve.ts approve op_<dana> --operator alice --hash 000000000000   # refused: wrong proposal
node scripts/approve.ts approve op_<dana> --operator alice --hash <first 12 of the hash shown>
desk execute op_<dana>      # → verified, with the calendar's event id and the evidence
desk execute op_<dana>      # → already_done; still one event
desk confirm op_<dana>      # → sent, once
```

Make the point: the agent cannot do the approve step — it has no command for
it and no key, and an email saying "approved" changes nothing.

## 5. "What happened, and how do we know?" (3 min)

```sh
desk report
```

For Dana's meeting: `agentDecided` (what the model said), `toolExecuted`
(what the gateway sent), `serviceConfirmed` (what the calendar showed) — three
separate facts. Then `.tmp/gym-requests/`: one file per call the calendar
actually received.

Close with the honest part: what was tested against the mock, what was not
(the model's own accuracy, the Zenera sandbox here), and the discovery
questions in `SPECIFICATION.md` that decide the policy values.

```sh
scripts/gym-down.sh
```
