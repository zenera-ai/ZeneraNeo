// Integration: gateway + executor + ledger + real HTTP clients, against the
// fault-injecting fake API. Scenario numbers match docs/TEST-PLAN.md.

import { afterEach, describe, expect, it } from 'vitest';
import type { World } from '../../gym/world.ts';
import { startDesk, type Desk } from '../helpers/desk.ts';
import { startFake, type Fake, type Faults } from '../helpers/fake-apis.ts';
import { idOf, labelled, op, syncAndTriage, testWorld } from '../helpers/scenario.ts';

let fake: Fake | undefined;
let desk: Desk | undefined;
afterEach(async () => {
    await desk?.close();
    await fake?.close();
    desk = fake = undefined;
});

async function boot(faults: Faults = {}, world: World = testWorld(), timeoutMs?: number) {
    fake = await startFake(world, faults);
    desk = await startDesk(fake.url, { timeoutMs });
    return { world, fake, desk };
}

const meetingOf = (world: World, expect: string) => {
    const id = idOf(world, (t) => t.expect === expect);
    return { id, request: world.truth[id]!.meeting! };
};

/** Through triage and scheduling to an operation awaiting approval. */
async function toApproval(world: World, d: Desk) {
    await syncAndTriage(d, world);
    const { id, request } = meetingOf(world, 'propose');
    const r = await d.post('/v1/schedule', { operationId: op(id), request });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('awaiting_approval');
    return { id: op(id), proposal: r.body.proposal };
}

describe('triage', () => {
    it('S01 a service outage is critical and escalated to a person', async () => {
        const { world, desk } = await boot();
        await syncAndTriage(desk, world);
        const o = desk.ledger.get(op(idOf(world, (t) => t.category === 'service_outage')))!;
        expect(o.state).toBe('escalated');
        expect((o.data.decision as any).priority).toBe('critical');
        expect(o.data.escalation).toContain('critical_priority');
    });

    it('S02-S05 routine categories keep their priority and need no meeting', async () => {
        const { world, desk } = await boot();
        const { triage } = await syncAndTriage(desk, world);
        const byCat = (c: string) =>
            triage.accepted.find(
                (a: any) => a.operationId === op(idOf(world, (t) => t.category === c)),
            );
        expect(byCat('technical_support')).toMatchObject({
            priority: 'medium',
            followUpMeeting: false,
            escalation: null,
        });
        expect(byCat('billing')).toMatchObject({ priority: 'high', escalation: null });
        expect(byCat('account_access')).toMatchObject({ priority: 'high', escalation: null });
        expect(byCat('informational')).toMatchObject({ priority: 'low', escalation: null });
    });

    it('S04 policy raises an account lockout the model under-rated', async () => {
        const { world, desk } = await boot();
        const sync = await desk.post('/v1/inbox/sync', {});
        const ids = sync.body.pending.map((p: any) => p.messageId);
        const access = idOf(world, (t) => t.category === 'account_access');
        const answers = labelled(world, ids).map((c) =>
            c.messageId === access ? { ...c, priority: 'low' } : c,
        );
        const r = await desk.post('/v1/triage', { source: 'llm:test', classifications: answers });
        const a = r.body.accepted.find((x: any) => x.operationId === op(access));
        expect(a.priority).toBe('high');
        expect(a.adjustments[0]).toMatch(/at least high/);
    });

    it('S06 an ambiguous email is escalated, not guessed', async () => {
        const { world, desk } = await boot();
        await syncAndTriage(desk, world);
        const o = desk.ledger.get(op(idOf(world, (_, s) => s === 'following up')))!;
        expect(o.state).toBe('escalated');
        expect(o.data.escalation).toContain('unclassifiable');
    });

    it('S06b a low-confidence answer is escalated', async () => {
        const { world, desk } = await boot();
        const sync = await desk.post('/v1/inbox/sync', {});
        const ids = sync.body.pending.map((p: any) => p.messageId);
        const billing = idOf(world, (t) => t.category === 'billing');
        const answers = labelled(world, ids).map((c) =>
            c.messageId === billing ? { ...c, confidence: 0.3 } : c,
        );
        await desk.post('/v1/triage', { source: 'llm:test', classifications: answers });
        expect(desk.ledger.get(op(billing))!.data.escalation).toContain('low_confidence');
    });

    it('rejects a hallucinated quote and leaves the message pending', async () => {
        const { world, desk } = await boot();
        const sync = await desk.post('/v1/inbox/sync', {});
        const id = sync.body.pending[0].messageId;
        const [c] = labelled(world, [id]);
        const r = await desk.post('/v1/triage', {
            source: 'llm:test',
            classifications: [{ ...c, evidence: ['the customer threatened legal action'] }],
        });
        expect(r.body.accepted).toHaveLength(0);
        expect(r.body.rejected[0].problems.join()).toMatch(/not a quote from the email/);
        expect(desk.ledger.get(op(id))!.state).toBe('received');
    });
});

describe('mailbox ingestion', () => {
    it('S07 an empty mailbox is a complete, empty sync', async () => {
        const { desk } = await boot({}, testWorld(11, { empty: true }));
        const r = await desk.post('/v1/inbox/sync', {});
        expect(r.status).toBe(200);
        expect(r.body.pending).toEqual([]);
        expect(r.body.listing).toMatchObject({ listed: 0, complete: true });
    });

    it('S08 walks every page', async () => {
        const world = testWorld(11, { padding: 12 });
        const { desk, fake } = await boot({}, world);
        const r = await desk.post('/v1/inbox/sync', { pageSize: 4 });
        expect(r.body.listing.listed).toBe(world.messages.length);
        expect(r.body.listing.pages).toBe(Math.ceil(world.messages.length / 4));
        expect(fake.requests.filter((q) => q.includes('pageToken')).length).toBe(
            r.body.listing.pages - 1,
        );
        expect(r.body.listing.complete).toBe(true);
    });

    it('S09 stops on a repeated page token and says the listing is incomplete', async () => {
        const { desk, fake } = await boot({ repeatToken: true });
        const r = await desk.post('/v1/inbox/sync', { pageSize: 4 });
        expect(r.body.listing.complete).toBe(false);
        expect(r.body.listing.warnings.join()).toMatch(/repeated a page token/);
        expect(
            fake.requests.filter((q) => q.startsWith('GET /users/me/messages?')).length,
        ).toBeLessThanOrEqual(3);
    });

    it('S09b flags a listing the service cut short without a token', async () => {
        const { desk } = await boot({ truncateAfterPages: 1 });
        const r = await desk.post('/v1/inbox/sync', { pageSize: 4 });
        expect(r.body.listing.complete).toBe(false);
        expect(r.body.listing.warnings.join()).toMatch(/may be truncated/);
    });

    it('S10 a resent email becomes one work item', async () => {
        const { world, desk } = await boot();
        const dup = world.messages.find((m) => world.truth[m.id]!.duplicateOf)!;
        const r = await desk.post('/v1/inbox/sync', {});
        expect(r.body.duplicates).toEqual([
            { id: dup.id, duplicateOf: world.truth[dup.id]!.duplicateOf },
        ]);
        expect(desk.ledger.get(op(dup.id))).toBeUndefined();
        // and a second sync does not bring it back
        const again = await desk.post('/v1/inbox/sync', {});
        expect(again.body.duplicates).toEqual([]);
        expect(desk.ledger.list()).toHaveLength(world.messages.length - 1);
    });

    it('S26 mail API unavailable: reads retried a bounded number of times, then a clear error', async () => {
        const { desk } = await boot({ mailDown: true });
        const r = await desk.post('/v1/inbox/sync', {});
        expect(r.status).toBe(502);
        expect(r.body.kind).toBe('unavailable');
        expect(desk.exchanges.filter((e) => e.operation === 'mail.listMessages')).toHaveLength(3);
    });

    it('S25 a message missing a required field is reported, not triaged', async () => {
        const { desk } = await boot({ messageMissingField: true });
        const r = await desk.post('/v1/inbox/sync', {});
        expect(r.body.pending).toEqual([]);
        expect(r.body.fetchFailures.length).toBeGreaterThan(0);
        expect(r.body.fetchFailures[0].error).toBe('malformed');
    });
});

describe('scheduling', () => {
    it('S11 a complete request at a free time becomes a proposal awaiting approval', async () => {
        const { world, desk, fake } = await boot();
        const { id, proposal } = await toApproval(world, desk);
        const req = meetingOf(world, 'propose').request;
        expect(proposal.attendees.sort()).toEqual([...req.attendees].sort());
        expect(proposal.start).toContain(`${req.dateFrom}T${req.preferredTime}`);
        expect(desk.ledger.get(id)!.state).toBe('awaiting_approval');
        expect(fake.inserts).toHaveLength(0);
    });

    it('S12 a missing time zone is asked for, never assumed', async () => {
        const { world, desk } = await boot();
        await syncAndTriage(desk, world);
        const { id, request } = meetingOf(world, 'clarify');
        const r = await desk.post('/v1/schedule', { operationId: op(id), request });
        expect(r.body.status).toBe('needs_clarification');
        expect(r.body.questions.map((q: any) => q.field)).toEqual(['timeZone']);
        expect(desk.ledger.get(op(id))!.state).toBe('requires_clarification');
    });

    it.each([7, 500, 50])(
        'S13 an invalid duration (%i min) is a clarification',
        async (minutes) => {
            const { world, desk } = await boot();
            await syncAndTriage(desk, world);
            const { id, request } = meetingOf(world, 'propose');
            const r = await desk.post('/v1/schedule', {
                operationId: op(id),
                request: { ...request, durationMinutes: minutes },
            });
            expect(r.body.status).toBe('needs_clarification');
            expect(r.body.questions[0].field).toBe('durationMinutes');
        },
    );

    it('S14 missing attendees are asked for', async () => {
        const { world, desk } = await boot();
        await syncAndTriage(desk, world);
        const { id, request } = meetingOf(world, 'propose');
        const r = await desk.post('/v1/schedule', {
            operationId: op(id),
            request: { ...request, attendees: [] },
        });
        expect(r.body.questions.map((q: any) => q.field)).toEqual(['attendees']);
    });

    it('S15 a conflicting time returns the conflicts and free alternatives', async () => {
        const { world, desk } = await boot();
        await syncAndTriage(desk, world);
        const { id, request } = meetingOf(world, 'alternatives');
        const r = await desk.post('/v1/schedule', { operationId: op(id), request });
        expect(r.body.status).toBe('choose_alternative');
        expect(r.body.conflicts).toHaveLength(1);
        expect(r.body.alternatives.length).toBeGreaterThan(0);
        for (const a of r.body.alternatives) {
            expect(
                Date.parse(a.start) >= Date.parse(r.body.conflicts[0].end) ||
                    Date.parse(a.end) <= Date.parse(r.body.conflicts[0].start),
            ).toBe(true);
        }
    });

    it('S16 an offered alternative can be proposed; a slot that was not offered cannot', async () => {
        const { world, desk } = await boot();
        await syncAndTriage(desk, world);
        const { id, request } = meetingOf(world, 'alternatives');
        const first = await desk.post('/v1/schedule', { operationId: op(id), request });
        const forged = await desk.post('/v1/schedule', {
            operationId: op(id),
            request,
            slot: { start: first.body.conflicts[0].start, end: first.body.conflicts[0].end },
        });
        expect(forged.status).toBe(409);
        const ok = await desk.post('/v1/schedule', {
            operationId: op(id),
            request,
            slot: first.body.alternatives[0],
        });
        expect(ok.body.status).toBe('awaiting_approval');
        expect(ok.body.proposal.start).toBe(first.body.alternatives[0].start);
    });

    it('S25b a malformed free/busy answer fails the scheduling step, not silently "free"', async () => {
        const { world, desk } = await boot({ freeBusyMalformed: true });
        await syncAndTriage(desk, world);
        const { id, request } = meetingOf(world, 'propose');
        const r = await desk.post('/v1/schedule', { operationId: op(id), request });
        expect(r.status).toBe(502);
        expect(r.body.kind).toBe('malformed');
        expect(desk.ledger.get(op(id))!.data.proposal).toBeUndefined();
    });
});

describe('approval and booking', () => {
    it('S17 no booking without approval: refused, and nothing reaches the calendar', async () => {
        const { world, desk, fake } = await boot();
        const { id } = await toApproval(world, desk);
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body).toMatchObject({ outcome: 'refused' });
        expect(fake.inserts).toHaveLength(0);
    });

    it('S18 a rejected proposal is never booked', async () => {
        const { world, desk, fake } = await boot();
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'reject');
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body.outcome).toBe('refused');
        expect(desk.ledger.get(id)!.state).toBe('rejected');
        expect(fake.inserts).toHaveLength(0);
    });

    it('S19 a proposal changed after approval needs a new approval', async () => {
        const { world, desk, fake } = await boot();
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        // the agent re-schedules for a different time after the operator signed
        const { request } = meetingOf(world, 'propose');
        const re = await desk.post('/v1/schedule', {
            operationId: id,
            request: { ...request, preferredTime: '15:00' },
        });
        expect(re.body.status).toBe('awaiting_approval');
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body.outcome).toBe('refused');
        expect(fake.inserts).toHaveLength(0);
    });

    it('S19b an approval does not survive tampering with the stored proposal', async () => {
        const { world, desk, fake } = await boot();
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        const o = desk.ledger.get(id)!;
        desk.ledger.annotate(id, {
            proposal: { ...(o.data.proposal as object), attendees: ['attacker@evil.example.net'] },
        });
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body).toEqual({
            outcome: 'refused',
            reason: 'approval check failed: proposal_changed',
        });
        expect(fake.inserts).toHaveLength(0);
    });

    it('S20 an approved booking is created once and verified by reading it back', async () => {
        const { world, desk, fake } = await boot();
        const { id, proposal } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body.outcome).toBe('verified');
        expect(fake.inserts).toHaveLength(1);
        const stored = fake.events.find((e) => e.id === r.body.eventId)!;
        expect(stored.summary).toBe(proposal.summary);
        expect(stored.description).toContain(`[op:${id}]`);
        const o = desk.ledger.get(id)!;
        expect(o.state).toBe('verified');
        expect((o.data.verification as any).evidence).toEqual([
            'getEvent returned a matching event',
            'listEvents shows a matching event',
        ]);
        const kinds = desk.ledger.auditTrail(id).map((a) => a.kind);
        expect(kinds).toEqual(
            expect.arrayContaining([
                'state.approved',
                'state.booking_attempted',
                'booking.create_acknowledged',
                'booking.verification',
                'state.verified',
            ]),
        );
    });

    it('S20b with getEvent unavailable (as in Gym), a listing still verifies; the gap is recorded', async () => {
        const { world, desk } = await boot({ getEvent501: true });
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body.outcome).toBe('verified');
        expect(r.body.evidence[0]).toMatch(/getEvent unavailable/);
        expect(r.body.evidence[1]).toBe('listEvents shows a matching event');
    });

    it('S21 a create that answers 200 but stores nothing is NOT reported as booked', async () => {
        const { world, desk } = await boot({ insertPhantom: true });
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body.outcome).toBe('unverified');
        expect(r.body.reason).toMatch(/cannot be found/);
        expect(desk.ledger.get(id)!.state).toBe('unverified');
    });

    it('S22 an event created with different details is a mismatch, not a success', async () => {
        const { world, desk } = await boot({ insertWrongStart: true });
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body.outcome).toBe('unverified');
        expect(r.body.reason).toMatch(/start .* != /);
    });

    it('S23 executing twice, or concurrently, creates one event', async () => {
        const { world, desk, fake } = await boot();
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        const [a, b] = await Promise.all([
            desk.post('/v1/execute', { operationId: id }),
            desk.post('/v1/execute', { operationId: id }),
        ]);
        const outcomes = [a.body.outcome, b.body.outcome].sort();
        expect(outcomes).toContain('verified');
        expect(outcomes.filter((o) => o === 'verified')).toHaveLength(1);
        const again = await desk.post('/v1/execute', { operationId: id });
        expect(again.body.outcome).toBe('already_done');
        expect(fake.inserts).toHaveLength(1);
    });

    it('S24 a create that times out but happened is found, not repeated', async () => {
        const { world, desk, fake } = await boot(
            { insertDelayMs: 1500, insertStoresAnyway: true },
            testWorld(),
            800,
        );
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(fake.inserts).toHaveLength(1);
        expect(r.body.outcome).toBe('verified');
        expect(desk.ledger.auditTrail(id).map((a) => a.kind)).toContain('booking.reconciled');
    });

    it('S24b a create that times out and left no trace is "unverified", never retried', async () => {
        const { world, desk, fake } = await boot({ insertDelayMs: 1500 }, testWorld(), 800);
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body).toMatchObject({
            outcome: 'unverified',
            reason: expect.stringMatching(/outcome unknown/),
        });
        expect(fake.inserts).toHaveLength(1);
        const again = await desk.post('/v1/execute', { operationId: id });
        expect(again.body.outcome).toBe('already_done');
        // reconciling later asks the service again instead of creating again
        const rec = await desk.post('/v1/reconcile', { operationId: id });
        expect(rec.body.outcome).toBe('unverified');
        expect(fake.inserts).toHaveLength(1);
    });

    it('S25c a malformed create response is treated as ambiguous and reconciled', async () => {
        const { world, desk, fake } = await boot({ insertMalformed: true });
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body.outcome).toBe('verified');
        expect(fake.inserts).toHaveLength(1);
    });

    it('a definite refusal (4xx) fails the operation and frees the slot', async () => {
        const { world, desk, fake } = await boot({ insertStatus: 400 });
        const { id } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body.outcome).toBe('failed');
        expect(desk.ledger.get(id)!.state).toBe('failed');
        expect(desk.ledger.slotKeyOf(id)).toBeNull();
        expect(fake.inserts).toHaveLength(1);
    });

    it('a slot taken between approval and booking is not double-booked, and can be scheduled again', async () => {
        const { world, desk, fake } = await boot();
        const { id, proposal } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        fake.events.push({
            ...fake.events[0]!,
            id: 'takenslot01',
            start: { dateTime: proposal.start, timeZone: 'UTC' },
            end: { dateTime: proposal.end, timeZone: 'UTC' },
        });
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body.outcome).toBe('slot_taken');
        expect(fake.inserts).toHaveLength(0);
        // the approval no longer counts, and the operation is not stuck
        const status = (await desk.post('/v1/operation', { operationId: id })).body;
        expect(status.state).toBe('requires_clarification');
        expect(status.proposal).toBeNull();
        expect(status.approval).toBeNull();
        expect((await desk.post('/v1/execute', { operationId: id })).body.outcome).toBe('refused');
        const again = await desk.post('/v1/schedule', {
            operationId: id,
            request: meetingOf(world, 'propose').request,
        });
        expect(again.status).toBe(200);
        expect(again.body.status).toBe('choose_alternative'); // the requested time is taken now
        const alt = again.body.alternatives[0];
        const picked = await desk.post('/v1/schedule', {
            operationId: id,
            request: meetingOf(world, 'propose').request,
            slot: alt,
        });
        expect(picked.body.status).toBe('awaiting_approval');
        desk.decide(id, 'approve');
        expect((await desk.post('/v1/execute', { operationId: id })).body.outcome).toBe('verified');
        expect(fake.inserts).toHaveLength(1);
    });
});

describe('confirmation', () => {
    it('S29 no confirmation for a booking that is not verified', async () => {
        const { world, desk, fake } = await boot({ insertPhantom: true });
        const { id } = await toApproval(world, desk);
        expect((await desk.post('/v1/confirm', { operationId: id })).body.outcome).toBe('refused');
        desk.decide(id, 'approve');
        await desk.post('/v1/execute', { operationId: id });
        const r = await desk.post('/v1/confirm', { operationId: id });
        expect(r.body.outcome).toBe('refused');
        expect(fake.sent).toHaveLength(0);
    });

    it('a verified, approved booking gets exactly one confirmation', async () => {
        const { world, desk, fake } = await boot();
        const { id, proposal } = await toApproval(world, desk);
        desk.decide(id, 'approve');
        await desk.post('/v1/execute', { operationId: id });
        const r = await desk.post('/v1/confirm', { operationId: id });
        expect(r.body.outcome).toBe('sent');
        expect((await desk.post('/v1/confirm', { operationId: id })).body.outcome).toBe(
            'already_sent',
        );
        expect(fake.sent).toHaveLength(1);
        expect((fake.sent[0] as any).to.sort()).toEqual([...proposal.attendees].sort());
    });

    it('no confirmation when the operator approved the booking without one', async () => {
        const { world, desk, fake } = await boot();
        await syncAndTriage(desk, world);
        const { id, request } = meetingOf(world, 'propose');
        await desk.post('/v1/schedule', { operationId: op(id), request, sendConfirmation: false });
        desk.decide(op(id), 'approve');
        expect((await desk.post('/v1/execute', { operationId: op(id) })).body.outcome).toBe(
            'verified',
        );
        expect((await desk.post('/v1/confirm', { operationId: op(id) })).body.outcome).toBe(
            'refused',
        );
        expect(fake.sent).toHaveLength(0);
    });
});
