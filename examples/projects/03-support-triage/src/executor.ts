// ---------------------------------------------------------------------------
// Execution and verification: the only code that writes to the calendar
//
// The rule this module exists to keep: a booking is reported as done only
// when the calendar service, read back independently, shows an event that
// matches what the operator approved. A 200 from the create call is a claim,
// not evidence; a timeout is "unknown", not "failed", and is never retried
// blindly — the service is asked first.
// ---------------------------------------------------------------------------

import { checkApproval, proposalHash } from './approval.ts';
import type { CalendarApi, CalendarEvent } from './calendar.ts';
import { ApiError } from './http.ts';
import { ConflictError, type Ledger, type OperationRow } from './ledger.ts';
import type { MailApi } from './mail.ts';
import type { Approval, BookingProposal, VerificationStatus } from './types.ts';
import { overlaps } from './scheduling.ts';

export interface ExecutorDeps {
    ledger: Ledger;
    calendar: CalendarApi;
    mail: MailApi;
    trustedOperators: Readonly<Record<string, string>>;
    clock?: () => number;
}

export type ExecuteOutcome =
    | { outcome: 'verified'; eventId: string; evidence: string[] }
    | { outcome: 'unverified'; eventId?: string; reason: string; evidence: string[] }
    | { outcome: 'refused'; reason: string }
    | { outcome: 'slot_taken'; conflicts: { start: string; end: string }[] }
    | { outcome: 'failed'; reason: string }
    | { outcome: 'already_done'; state: string; eventId?: string };

/** The marker written into every event and confirmation, so the service can be searched for it. */
export const marker = (operationId: string): string => `[op:${operationId}]`;

/** Drops a proposal and its approval so neither can be booked; keeps the old one for the record. */
export function withdrawn(op: OperationRow, why: string): Record<string, unknown> {
    return {
        proposal: null,
        approval: null,
        supersededProposal: op.data.proposal ?? null,
        questions: [
            { field: 'slot', problem: why, question: 'Which time should be proposed now?' },
        ],
    };
}

export function proposalOf(op: OperationRow): BookingProposal | undefined {
    return op.data.proposal as BookingProposal | undefined;
}

/** Field-by-field differences between an event the service returned and the approved proposal. */
export function compareEvent(event: CalendarEvent, p: BookingProposal): string[] {
    const diff: string[] = [];
    if (event.summary !== p.summary) diff.push('summary differs');
    if (Date.parse(event.start.dateTime) !== Date.parse(p.start))
        diff.push(`start ${event.start.dateTime} != ${p.start}`);
    if (Date.parse(event.end.dateTime) !== Date.parse(p.end))
        diff.push(`end ${event.end.dateTime} != ${p.end}`);
    const got = new Set((event.attendees ?? []).map((a) => a.email.toLowerCase()));
    const want = new Set(p.attendees.map((a) => a.toLowerCase()));
    const missing = [...want].filter((a) => !got.has(a));
    const extra = [...got].filter((a) => !want.has(a));
    // counts, not addresses: this text goes into the audit trail
    if (missing.length) diff.push(`attendees missing: ${missing.length}`);
    if (extra.length) diff.push(`attendees not approved: ${extra.length}`);
    if (!(event.description ?? '').includes(marker(p.operationId)))
        diff.push('operation marker absent');
    if (event.status === 'cancelled') diff.push('event is cancelled');
    return diff;
}

/**
 * After a write fails, may it still have taken effect? Yes for a timeout, a
 * malformed answer and a 5xx other than 501 ("no handler"); no for a 4xx or
 * a request refused before it was sent.
 */
export function isAmbiguousWriteError(err: unknown): boolean {
    return (
        err instanceof ApiError &&
        (err.ambiguous ||
            err.kind === 'malformed' ||
            (err.kind === 'unavailable' && err.status !== 501))
    );
}

export class Executor {
    readonly #d: ExecutorDeps;
    readonly #now: () => number;

    constructor(deps: ExecutorDeps) {
        this.#d = deps;
        this.#now = deps.clock ?? Date.now;
    }

    /** Book an approved proposal. Safe to call twice: the second call does not create anything. */
    async execute(operationId: string): Promise<ExecuteOutcome> {
        const { ledger } = this.#d;
        const op = ledger.get(operationId);
        if (!op) return { outcome: 'refused', reason: 'no such operation' };
        const cid = op.correlationId;
        const proposal = proposalOf(op);
        const approval = op.data.approval as Approval | undefined;

        if (['booking_attempted', 'verified', 'unverified'].includes(op.state)) {
            ledger.audit(cid, operationId, 'gateway', 'booking.duplicate_request', {
                state: op.state,
            });
            return {
                outcome: 'already_done',
                state: op.state,
                eventId: op.data.eventId as string | undefined,
            };
        }
        if (op.state !== 'approved' || !proposal) {
            ledger.audit(cid, operationId, 'gateway', 'booking.refused', {
                reason: 'not_approved',
                state: op.state,
            });
            return { outcome: 'refused', reason: `operation is ${op.state}, not approved` };
        }
        const check = checkApproval(approval, proposal, this.#d.trustedOperators, this.#now());
        if (!check.ok) {
            ledger.audit(cid, operationId, 'gateway', 'booking.refused', { reason: check.reason });
            if (check.reason === 'expired') {
                ledger.transition(operationId, 'requires_clarification', {
                    reason: 'approval expired; schedule again',
                    expectVersion: op.version,
                    patch: withdrawn(op, 'the approved proposal expired before booking'),
                });
            }
            return { outcome: 'refused', reason: `approval check failed: ${check.reason}` };
        }

        // Availability may have changed since the proposal: ask again, right before writing.
        let busy: { start: string; end: string }[];
        try {
            const fb = await this.#d.calendar.freeBusy(proposal.start, proposal.end, [
                'primary',
                ...proposal.attendees,
            ]);
            busy = Object.values(fb).flat();
        } catch (err) {
            ledger.audit(cid, operationId, 'service', 'booking.recheck_failed', {
                error: String(err),
            });
            return {
                outcome: 'failed',
                reason: 'could not recheck availability; nothing was written',
            };
        }
        const s = Date.parse(proposal.start);
        const e = Date.parse(proposal.end);
        const conflicts = busy.filter((b) =>
            overlaps(s, e, Date.parse(b.start), Date.parse(b.end)),
        );
        if (conflicts.length > 0) {
            ledger.audit(cid, operationId, 'service', 'booking.slot_taken', { conflicts });
            ledger.transition(operationId, 'requires_clarification', {
                reason: 'slot no longer free; schedule again',
                expectVersion: op.version,
                patch: withdrawn(op, 'the approved slot was no longer free'),
            });
            return { outcome: 'slot_taken', conflicts };
        }

        // Claim: one operation, one meeting. The slot claim and the state change
        // are one transaction: if either fails, neither is left behind.
        let claimed: OperationRow;
        try {
            claimed = ledger.transition(operationId, 'booking_attempted', {
                expectVersion: op.version,
                claimSlot: {
                    start: proposal.start,
                    end: proposal.end,
                    attendees: proposal.attendees,
                },
                patch: {
                    attemptAt: new Date(this.#now()).toISOString(),
                    proposalHash: proposalHash(proposal),
                },
            });
        } catch (err) {
            if (err instanceof ConflictError) {
                ledger.audit(cid, operationId, 'gateway', 'booking.conflict', {
                    error: err.message,
                });
                return { outcome: 'refused', reason: err.message };
            }
            throw err;
        }

        let eventId: string | undefined;
        let created: CalendarEvent | undefined;
        try {
            created = await this.#d.calendar.insertEvent({
                summary: proposal.summary,
                description: `${marker(operationId)} Booked by the support desk after operator approval.`,
                start: { dateTime: proposal.start, timeZone: proposal.timeZone },
                end: { dateTime: proposal.end, timeZone: proposal.timeZone },
                attendees: proposal.attendees.map((email) => ({
                    email,
                    responseStatus: 'needsAction',
                })),
            });
        } catch (err) {
            const ambiguous = isAmbiguousWriteError(err);
            ledger.audit(cid, operationId, 'service', 'booking.create_error', {
                error: String(err),
                ambiguous,
            });
            if (!ambiguous) {
                ledger.transition(operationId, 'failed', {
                    reason: `create refused: ${String(err)}`,
                    expectVersion: claimed.version,
                    releaseSlot: true,
                });
                return { outcome: 'failed', reason: String(err) };
            }
            // The create may have happened. Do not retry: look for it.
            let found: CalendarEvent[];
            try {
                found = await this.#findByMarker(proposal);
            } catch (readErr) {
                // The check itself failed: the outcome stays unknown, recorded as such,
                // and `reconcile` can ask again later.
                const reason = `create outcome unknown, and the reconciliation read failed: ${String(readErr)}`;
                ledger.audit(cid, operationId, 'service', 'booking.reconcile_failed', {
                    error: String(readErr),
                });
                ledger.transition(operationId, 'unverified', {
                    reason,
                    patch: { verification: { status: 'unverified', reason } },
                });
                return { outcome: 'unverified', reason, evidence: [] };
            }
            if (found.length === 1) {
                eventId = found[0]!.id;
                ledger.audit(cid, operationId, 'service', 'booking.reconciled', {
                    eventId,
                    via: 'listEvents',
                });
                ledger.annotate(operationId, { eventId, reconciled: true });
            } else {
                const reason =
                    found.length > 1
                        ? 'more than one event carries this operation marker'
                        : 'create outcome unknown (timeout); no event found yet';
                ledger.transition(operationId, 'unverified', {
                    reason,
                    patch: { verification: { status: 'unverified', reason } },
                });
                return { outcome: 'unverified', reason, evidence: [] };
            }
        }
        if (created) {
            // Recorded outside the try: a local error here must not be mistaken
            // for the service refusing the create (the event exists).
            eventId = created.id;
            ledger.audit(cid, operationId, 'service', 'booking.create_acknowledged', { eventId });
            ledger.annotate(operationId, { eventId, createAcknowledged: true });
        }
        return this.verify(operationId, eventId!);
    }

    /**
     * Read-after-write: the event must be readable from the service and match
     * the approved proposal. getEvent and listEvents are asked separately;
     * either one showing a matching event is evidence, any mismatch is not.
     */
    async verify(operationId: string, eventId: string): Promise<ExecuteOutcome> {
        const { ledger } = this.#d;
        const op = ledger.get(operationId)!;
        const proposal = proposalOf(op)!;
        const cid = op.correlationId;
        const evidence: string[] = [];
        const problems: string[] = [];
        let readable = 0;

        try {
            const got = await this.#d.calendar.getEvent(eventId);
            readable++;
            const diff = compareEvent(got, proposal);
            if (diff.length === 0) evidence.push('getEvent returned a matching event');
            else problems.push(`getEvent: ${diff.join('; ')}`);
        } catch (err) {
            const kind = err instanceof ApiError ? err.kind : 'unavailable';
            if (kind === 'not_found') {
                readable++;
                problems.push('getEvent: not found');
            } else {
                evidence.push(`getEvent unavailable (${String(err)})`);
            }
        }

        try {
            const listed = await this.#findByMarker(proposal);
            readable++;
            const mine = listed.find((e) => e.id === eventId);
            if (!mine)
                problems.push('listEvents: no event with this id and marker in the booked window');
            else {
                const diff = compareEvent(mine, proposal);
                if (diff.length === 0) evidence.push('listEvents shows a matching event');
                else problems.push(`listEvents: ${diff.join('; ')}`);
            }
            if (listed.length > 1)
                problems.push(`listEvents: ${listed.length} events carry this operation marker`);
        } catch (err) {
            evidence.push(`listEvents unavailable (${String(err)})`);
        }

        let status: VerificationStatus;
        let reason: string | undefined;
        if (problems.length === 0 && evidence.some((e) => e.includes('matching'))) {
            status = 'verified';
        } else if (readable === 0) {
            status = 'unverified';
            reason = 'no read endpoint answered; the booking could not be checked';
        } else if (problems.every((p) => p.includes('not found') || p.includes('no event'))) {
            status = 'not_found';
            reason = 'the service acknowledged the create, but the event cannot be found';
        } else {
            status = 'mismatch';
            reason = problems.join(' | ');
        }

        const verification = {
            status,
            ...(reason ? { reason } : {}),
            evidence,
            problems,
            at: new Date(this.#now()).toISOString(),
        };
        ledger.audit(cid, operationId, 'gateway', 'booking.verification', verification);
        const current = ledger.get(operationId)!;
        if (status === 'verified') {
            ledger.transition(operationId, 'verified', { patch: { eventId, verification } });
            return { outcome: 'verified', eventId, evidence };
        }
        if (current.state === 'booking_attempted') {
            ledger.transition(operationId, 'unverified', {
                patch: { eventId, verification },
                reason,
            });
        } else {
            ledger.annotate(operationId, { eventId, verification });
        }
        return {
            outcome: 'unverified',
            eventId,
            reason: reason!,
            evidence: [...evidence, ...problems],
        };
    }

    /** For an operation left `unverified` or `booking_attempted`: ask the service what happened. */
    async reconcile(operationId: string): Promise<ExecuteOutcome> {
        const op = this.#d.ledger.get(operationId);
        if (!op) return { outcome: 'refused', reason: 'no such operation' };
        if (!['booking_attempted', 'unverified'].includes(op.state)) {
            return {
                outcome: 'already_done',
                state: op.state,
                eventId: op.data.eventId as string | undefined,
            };
        }
        const proposal = proposalOf(op)!;
        const known = op.data.eventId as string | undefined;
        if (known) return this.verify(operationId, known);
        let found: CalendarEvent[];
        try {
            found = await this.#findByMarker(proposal);
        } catch (err) {
            const reason = `the calendar could not be read: ${String(err)}`;
            this.#d.ledger.audit(
                op.correlationId,
                operationId,
                'service',
                'booking.reconcile_failed',
                {
                    error: String(err),
                },
            );
            if (op.state === 'booking_attempted') {
                this.#d.ledger.transition(operationId, 'unverified', { reason });
            }
            return { outcome: 'unverified', reason, evidence: [] };
        }
        if (found.length === 1) {
            this.#d.ledger.annotate(operationId, { eventId: found[0]!.id, reconciled: true });
            return this.verify(operationId, found[0]!.id);
        }
        const reason =
            found.length === 0
                ? 'still no event carries this operation marker'
                : 'several events carry this marker';
        this.#d.ledger.audit(op.correlationId, operationId, 'gateway', 'booking.reconcile', {
            found: found.length,
        });
        if (op.state === 'booking_attempted') {
            this.#d.ledger.transition(operationId, 'unverified', { reason });
        }
        return { outcome: 'unverified', reason, evidence: [] };
    }

    /** Sends the confirmation the operator approved — only for a verified booking, only once. */
    async confirm(operationId: string): Promise<{
        outcome: 'sent' | 'refused' | 'unknown' | 'failed' | 'already_sent';
        reason?: string;
        messageId?: string;
    }> {
        const { ledger } = this.#d;
        const op = ledger.get(operationId);
        if (!op) return { outcome: 'refused', reason: 'no such operation' };
        const proposal = proposalOf(op);
        if (op.state !== 'verified' || !proposal) {
            ledger.audit(op.correlationId, operationId, 'gateway', 'confirmation.refused', {
                state: op.state,
            });
            return {
                outcome: 'refused',
                reason: `booking is ${op.state}; a confirmation needs a verified booking`,
            };
        }
        const check = checkApproval(
            op.data.approval as Approval | undefined,
            proposal,
            this.#d.trustedOperators,
            Date.parse(op.data.attemptAt as string),
        );
        if (!check.ok || !proposal.sendConfirmation) {
            ledger.audit(op.correlationId, operationId, 'gateway', 'confirmation.refused', {
                reason: !check.ok
                    ? check.reason
                    : 'confirmation was not part of the approved proposal',
            });
            return { outcome: 'refused', reason: 'sending a confirmation was not approved' };
        }
        // Claim the send in one ledger transaction before any await, so two
        // confirm calls (or two processes on one ledger) cannot both send.
        const previous = ledger.claimConfirmation(operationId);
        if (previous?.status === 'sent') {
            return { outcome: 'already_sent', messageId: previous.messageId };
        }
        if (previous) {
            // 'attempted' or 'unknown': the email may have gone out. Sending
            // again could send it twice, so a person has to check the outbox.
            return {
                outcome: 'unknown',
                reason: `an earlier send is ${previous.status}; not retried`,
            };
        }
        const external = proposal.attendees;
        try {
            const sent = await this.#d.mail.send({
                to: external,
                subject: `Confirmed: ${proposal.summary}`,
                body: `${proposal.summary}\n${proposal.start} - ${proposal.end} (${proposal.timeZone})\n${marker(operationId)}`,
            });
            ledger.annotate(operationId, { confirmation: { status: 'sent', messageId: sent.id } });
            ledger.audit(op.correlationId, operationId, 'service', 'confirmation.sent', {
                messageId: sent.id,
                to: external.length,
            });
            return { outcome: 'sent', messageId: sent.id };
        } catch (err) {
            // Same rule as for the create: a timeout, a malformed answer or a 5xx
            // (other than 501, "no handler") may follow a send that went out.
            const ambiguous = isAmbiguousWriteError(err);
            ledger.annotate(operationId, {
                confirmation: { status: ambiguous ? 'unknown' : 'failed', error: String(err) },
            });
            ledger.audit(op.correlationId, operationId, 'service', 'confirmation.error', {
                error: String(err),
                ambiguous,
            });
            return ambiguous
                ? { outcome: 'unknown', reason: 'send outcome unknown; not retried' }
                : { outcome: 'failed', reason: String(err) };
        }
    }

    async #findByMarker(p: BookingProposal): Promise<CalendarEvent[]> {
        const pad = 6 * 3_600_000;
        const events = await this.#d.calendar.listEvents({
            timeMin: new Date(Date.parse(p.start) - pad).toISOString(),
            timeMax: new Date(Date.parse(p.end) + pad).toISOString(),
            q: marker(p.operationId),
        });
        return events.filter((e) => (e.description ?? '').includes(marker(p.operationId)));
    }
}
