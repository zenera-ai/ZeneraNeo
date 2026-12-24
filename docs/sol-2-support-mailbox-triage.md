# SOL-2: Support Shared-Mailbox Triage & Follow-Up Booking Spec

## 1. Stakeholder Brief

> "Our support team triages a shared mailbox and books follow-up calls. We want help with that."

## 2. Goal & Scope

Add a human-in-the-loop specification for triaging incoming shared-mailbox messages and proposing follow-up call slots without autonomous sending or booking.

### In Scope

- Read-only ingestion of new/unassigned threads from the shared mailbox.
- Structured classification (`category`, `priority`, `needs_call`, `missing_info`, `confidence`).
- Policy-grounded draft replies (no invented SLAs, refunds, or commitments).
- Suggested follow-up call slots checked against approved availability windows.
- Explicit human approval gate (Approve / Edit / Reject) before sending or scheduling.
- Audit trail linking Thread-ID, triage output, draft edits, and approver.

### Out of Scope (v1)

- Autonomous email sending or calendar invite creation.
- Account, billing, or refund mutations.
- Multi-channel ingestion (chat, messaging apps, phone) and historical backfill.
- Live mailbox/calendar SDK implementation.

## 3. Workflow & Guardrails

1. **Ingest & Deduplicate:** Deduplicate by Message-ID / Thread-ID.
2. **Sanitize:** Strip signatures/quoted chains; flag and ignore prompt-injection text inside incoming messages.
3. **Classify & Route:** Route `urgent`, `billing`, flagged items, or `confidence < 0.70` directly to manual review; otherwise generate a draft reply and optional 2-3 slot suggestions.
4. **Review Gate:** Support staff approve, edit, or reject before any external action.
5. **Audit:** Record timestamps, category, edit status, and approving operator.

## 4. Acceptance Criteria

- [ ] Zero duplicate triage records across repeated polling runs.
- [ ] Zero outbound emails or calendar invites created without an explicit approval event.
- [ ] 100% schema-valid output across a 20-message anonymized test set.
- [ ] Ambiguous or injected messages safely escalate to manual triage.
- [ ] Proposed slots never overlap busy blocks or violate working hours/timezone.

## 5. Clarifying Questions

1. Mailbox/helpdesk provider (Microsoft 365, Google Workspace, Zendesk, etc.) and daily volume/SLA targets?
2. Round-robin vs. single-owner booking rules, working hours, timezone, and minimum notice?
3. Canonical source for approved answers and escalation policies?
4. Preferred approval surface (mailbox Drafts, helpdesk UI, or review queue)?
5. Primary v1 KPI (first-response time, routing accuracy, or draft acceptance rate)?

## 6. Verification Plan

- Offline replay on 20-30 anonymized historical threads.
- 1-week shadow mode (drafts only, sending disabled).
- Controlled pilot on one low-risk category (`how_to` + scheduling).
