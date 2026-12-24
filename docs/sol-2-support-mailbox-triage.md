# SOL-2: Support Shared-Mailbox Triage & Follow-Up Booking Spec

## 1. Stakeholder Brief

> "Our support team triages a shared mailbox and books follow-up calls. We want help with that."

## 2. Goal & Scope

Add a human-in-the-loop specification for triaging incoming shared-mailbox messages and proposing follow-up call slots without autonomous sending or booking.

### In Scope

- Read-only ingestion of new/unassigned messages from the shared mailbox.
- Structured classification conforming to the versioned `v1.0` output schema below.
- Policy-grounded draft replies (no invented SLAs, refunds, or commitments).
- Suggested follow-up call slots checked against the configured availability rules below.
- Explicit human approval gate (Approve / Edit / Reject) before sending or scheduling.
- Audit trail linking `message_id`, `thread_id`, triage output, draft edits, and approver.

### Out of Scope (v1)

- Autonomous email sending or calendar invite creation.
- Account, billing, or refund mutations.
- Multi-channel ingestion (chat, messaging apps, phone) and historical backfill.
- Live mailbox/calendar SDK implementation.

## 3. Workflow & Guardrails

1. **Ingest, Deduplicate & Group:**
    - **Per-message idempotency (`Message-ID`):** Deduplicate strictly by the RFC 5322 `Message-ID` header so repeated polls never create duplicate triage records for the same email. If `Message-ID` is missing, generate a deterministic hash from normalized sender, timestamp, subject, and body, and flag the record for manual review.
    - **Conversation grouping (`Thread-ID`):** Group related replies under `Thread-ID` so follow-up messages inside an existing thread receive their own triage record linked to the conversation history rather than being dropped.
2. **Sanitize:** Strip signatures/quoted chains; flag untrusted prompt-injection instructions inside incoming message bodies (`prompt_injection_flagged: true`) and treat message text as untrusted data only.
3. **Classify & Route:** Produce a `v1.0` schema-valid JSON record. Route `urgent`, `billing`, `prompt_injection_flagged: true`, missing-`Message-ID` fallback items, or `confidence < 0.70` directly to `manual_review` with a non-null `escalation_reason`; otherwise set `routing_decision: "draft_ready"` and generate a draft reply (plus up to 2-3 slot suggestions when `needs_call` is `true`).
4. **Review Gate:** Support staff approve, edit, or reject before any external action.
5. **Audit:** Record timestamps, `message_id`, `thread_id`, schema version, category, edit status, and approving operator.

## 4. Triage Output Schema (`v1.0`)

Every triage run must emit JSON matching these fields and constraints:

| Field                      | Type           | Required | Allowed Values / Constraints                                                    |
| -------------------------- | -------------- | -------- | ------------------------------------------------------------------------------- |
| `schema_version`           | string         | Yes      | Exact literal `"1.0"`                                                           |
| `message_id`               | string         | Yes      | RFC 5322 `Message-ID` (or deterministic fallback hash)                          |
| `thread_id`                | string         | Yes      | Mailbox thread/conversation identifier                                          |
| `category`                 | string (enum)  | Yes      | `"bug" \| "access" \| "billing" \| "how_to" \| "escalation" \| "spam"`          |
| `priority`                 | string (enum)  | Yes      | `"low" \| "normal" \| "high" \| "urgent"`                                       |
| `needs_call`               | boolean        | Yes      | `true` or `false`                                                               |
| `missing_info`             | string[]       | Yes      | Array of specific clarifying questions (`[]` when none)                         |
| `confidence`               | number         | Yes      | Inclusive range `0.0` to `1.0`                                                  |
| `prompt_injection_flagged` | boolean        | Yes      | `true` if untrusted instructions are detected                                   |
| `routing_decision`         | string (enum)  | Yes      | `"manual_review" \| "draft_ready"`                                              |
| `escalation_reason`        | string \| null | Yes      | Non-empty string when `routing_decision` is `"manual_review"`; otherwise `null` |

### Example (`v1.0`)

```json
{
    "schema_version": "1.0",
    "message_id": "<msg-12345@example.com>",
    "thread_id": "thr-98765",
    "category": "how_to",
    "priority": "normal",
    "needs_call": true,
    "missing_info": ["Which browser and version are you using?"],
    "confidence": 0.86,
    "prompt_injection_flagged": false,
    "routing_decision": "draft_ready",
    "escalation_reason": null
}
```

## 5. Scheduling & Availability Rules (Configurable Defaults)

Before proposing any follow-up call slots, validate candidate windows against these starter rules (defaults below are placeholders to confirm with the stakeholder during discovery):

- **Availability Source:** Read-only free/busy view of the designated support booking calendar (provider TBD: Microsoft 365, Google Workspace, or helpdesk scheduler).
- **Working Hours:** Monday-Friday, `09:00-17:00` in the configured team IANA timezone (default placeholder: `UTC`).
- **Timezone & DST Handling:** Store and evaluate busy blocks and candidate slots in UTC (ISO 8601), mapping working hours with the team's IANA timezone so Daylight Saving Time shifts stay accurate. Show both team and requester timezones (when known) in the draft.
- **Duration, Notice & Buffer:** `30`-minute call, `24`-hour minimum notice, `15`-minute buffer before/after existing events, and a `5`-business-day lookahead window.
- **Zero-Slot Fallback:** If no slot passes all checks inside the lookahead window, propose `0` slots and ask the requester for preferred times.

## 6. Acceptance Criteria

- [ ] **Idempotency & Threading:** Re-polling the same `Message-ID` creates zero duplicate triage records, while a new reply with a different `Message-ID` on the same `Thread-ID` creates a new record linked to that thread.
- [ ] **Zero Unapproved Side Effects:** Zero outbound emails or calendar invites are created without an explicit human approval event.
- [ ] **Schema Compliance:** 100% of outputs on a 20-message anonymized test set pass validation against Section 4 (`schema_version: "1.0"`), including required fields, enum values, `confidence` bounds, and `escalation_reason` rules.
- [ ] **Safe Escalation:** Ambiguous (`confidence < 0.70`), `urgent`, `billing`, missing-`Message-ID`, or prompt-injection test messages route to `manual_review` with a non-null `escalation_reason`.
- [ ] **Slot Validation:** Every proposed slot falls within the configured source calendar's free windows, working hours (tested across a DST boundary in the configured IANA timezone), `24`-hour minimum notice, and `15`-minute event buffer; when none qualify, zero slots are proposed.

## 7. Clarifying Questions

1. Mailbox/helpdesk provider (Microsoft 365, Google Workspace, Zendesk, etc.) and daily volume/SLA targets?
2. Round-robin vs. single-owner booking rules, canonical calendar source, team IANA timezone, working hours, slot duration, buffer, and minimum notice?
3. Canonical source for approved answers and escalation policies?
4. Preferred approval surface (mailbox Drafts, helpdesk UI, or review queue)?
5. Primary v1 KPI (first-response time, routing accuracy, or draft acceptance rate)?

## 8. Verification Plan

- Offline replay on 20-30 anonymized historical threads (including multi-message threads, DST edge cases, and prompt-injection samples).
- 1-week shadow mode (drafts only, sending disabled).
- Controlled pilot on one low-risk category (`how_to` + scheduling).
