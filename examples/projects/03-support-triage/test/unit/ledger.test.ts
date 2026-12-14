import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConflictError, Ledger, TRANSITIONS } from '../../src/ledger.ts';
import { STATES } from '../../src/types.ts';

const fresh = () => new Ledger(join(mkdtempSync(join(tmpdir(), 'desk-ledger-')), 'l.sqlite'));
const slot = {
    start: '2026-07-14T14:00:00+01:00',
    end: '2026-07-14T14:45:00+01:00',
    attendees: ['a@x.example'],
};

describe('Ledger', () => {
    it('receives a message once, whatever the number of syncs', () => {
        const l = fresh();
        expect(l.receive('m1', 'c1').created).toBe(true);
        expect(l.receive('m1', 'c2').created).toBe(false);
        expect(l.list()).toHaveLength(1);
        expect(l.get('op_m1')).toMatchObject({
            state: 'received',
            version: 1,
            correlationId: 'c1',
        });
    });

    it('walks the happy path and records each step', () => {
        const l = fresh();
        l.receive('m1', 'c1');
        for (const s of [
            'classified',
            'proposed',
            'awaiting_approval',
            'approved',
            'booking_attempted',
            'verified',
        ] as const) {
            l.transition('op_m1', s, {});
        }
        expect(l.get('op_m1')!.state).toBe('verified');
        expect(l.auditTrail('op_m1').map((e) => e.kind)).toEqual([
            'state.received',
            'state.classified',
            'state.proposed',
            'state.awaiting_approval',
            'state.approved',
            'state.booking_attempted',
            'state.verified',
        ]);
    });

    it('refuses an edge that is not in the lifecycle', () => {
        const l = fresh();
        l.receive('m1', 'c1');
        expect(() => l.transition('op_m1', 'booking_attempted', {})).toThrow(ConflictError);
        expect(() => l.transition('op_m1', 'verified', {})).toThrow('not an allowed transition');
    });

    it('terminal states have no way out', () => {
        for (const s of ['verified', 'failed', 'escalated', 'rejected'] as const) {
            expect(TRANSITIONS[s]).toEqual([]);
        }
        // Every state is in the table, and every target is a known state.
        expect(Object.keys(TRANSITIONS).sort()).toEqual([...STATES].sort());
        for (const targets of Object.values(TRANSITIONS)) {
            for (const t of targets) expect(STATES).toContain(t);
        }
        // Booking can only be reached from an approval.
        const into = Object.entries(TRANSITIONS)
            .filter(([, t]) => t.includes('booking_attempted'))
            .map(([s]) => s);
        expect(into).toEqual(['approved']);
    });

    it('compare-and-set: a stale version loses', () => {
        const l = fresh();
        const { op } = l.receive('m1', 'c1');
        l.transition('op_m1', 'classified', { expectVersion: op.version });
        expect(() => l.transition('op_m1', 'escalated', { expectVersion: op.version })).toThrow(
            'changed since it was read',
        );
    });

    it('merges patches and keeps earlier data', () => {
        const l = fresh();
        l.receive('m1', 'c1');
        l.transition('op_m1', 'classified', { patch: { a: 1 } });
        l.annotate('op_m1', { b: 2 });
        expect(l.get('op_m1')!.data).toEqual({ a: 1, b: 2 });
    });

    it('one meeting slot can be claimed by one operation only (S23)', () => {
        const l = fresh();
        const toApproved = (id: string) => {
            l.receive(id.slice(3), 'c');
            for (const s of ['classified', 'proposed', 'awaiting_approval', 'approved'] as const)
                l.transition(id, s, {});
        };
        toApproved('op_m1');
        toApproved('op_m2');
        toApproved('op_m3');
        l.transition('op_m1', 'booking_attempted', { claimSlot: slot });
        expect(() =>
            l.transition('op_m2', 'booking_attempted', {
                claimSlot: { ...slot, attendees: ['A@X.example'.toLowerCase()] },
            }),
        ).toThrow('already being booked by op_m1');
        // the losing claim rolled back with its transition: nothing half-written
        expect(l.get('op_m2')!.state).toBe('approved');
        expect(l.slotKeyOf('op_m2')).toBeNull();
        // different people: a different meeting
        l.transition('op_m3', 'booking_attempted', {
            claimSlot: { ...slot, attendees: ['b@x.example'] },
        });
        l.releaseSlot('op_m1');
        l.transition('op_m2', 'booking_attempted', { claimSlot: slot });
        expect(l.slotKeyOf('op_m2')).not.toBeNull();
    });

    it('a slot claim does not survive a failed state transition (review: atomic claim)', () => {
        const l = fresh();
        l.receive('m1', 'c');
        for (const s of ['classified', 'proposed', 'awaiting_approval', 'approved'] as const)
            l.transition('op_m1', s, {});
        const stale = l.get('op_m1')!.version;
        l.annotate('op_m1', { touched: true }); // someone else changed the operation
        expect(() =>
            l.transition('op_m1', 'booking_attempted', { expectVersion: stale, claimSlot: slot }),
        ).toThrow(ConflictError);
        expect(l.slotKeyOf('op_m1')).toBeNull();
        expect(l.get('op_m1')!.state).toBe('approved');
    });

    it('claims a confirmation send at most once (review: at-most-once send)', () => {
        const l = fresh();
        l.receive('m1', 'c');
        expect(l.claimConfirmation('op_m1')).toBeUndefined();
        expect(l.claimConfirmation('op_m1')).toEqual({ status: 'attempted' });
        l.annotate('op_m1', { confirmation: { status: 'failed' } });
        expect(l.claimConfirmation('op_m1')).toBeUndefined(); // a plain failure may be retried
        l.annotate('op_m1', { confirmation: { status: 'sent', messageId: 'x' } });
        expect(l.claimConfirmation('op_m1')).toEqual({ status: 'sent', messageId: 'x' });
    });

    it('two ledgers on one file: only one claims the send', () => {
        const dir = mkdtempSync(join(tmpdir(), 'desk-ledger-'));
        const a = new Ledger(join(dir, 'l.sqlite'));
        const b = new Ledger(join(dir, 'l.sqlite'));
        a.receive('m1', 'c');
        const claims = [a.claimConfirmation('op_m1'), b.claimConfirmation('op_m1')];
        expect(claims.filter((c) => c === undefined)).toHaveLength(1);
        a.close();
        b.close();
    });

    it('state survives a restart (durable file)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'desk-ledger-'));
        const a = new Ledger(join(dir, 'l.sqlite'));
        a.receive('m1', 'c1');
        a.transition('op_m1', 'classified', {});
        a.close();
        const b = new Ledger(join(dir, 'l.sqlite'));
        expect(b.get('op_m1')!.state).toBe('classified');
        expect(b.receive('m1', 'c9').created).toBe(false);
    });

    it('records duplicates once', () => {
        const l = fresh();
        l.receive('m1', 'c');
        expect(l.recordDuplicate('m2', 'op_m1', 'c')).toBe(true);
        expect(l.recordDuplicate('m2', 'op_m1', 'c')).toBe(false);
        expect(l.duplicateOf('m2')).toBe('op_m1');
        expect(l.duplicateOf('m3')).toBeUndefined();
    });
});
