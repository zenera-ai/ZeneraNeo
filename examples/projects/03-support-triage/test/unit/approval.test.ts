import { describe, expect, it } from 'vitest';
import {
    canonicalJson,
    checkApproval,
    generateOperatorKey,
    proposalHash,
    signDecision,
} from '../../src/approval.ts';
import type { Approval, BookingProposal } from '../../src/types.ts';

const NOW = Date.parse('2026-07-10T10:00:00Z');
const proposal: BookingProposal = {
    operationId: 'op_0123456789abcdef',
    messageId: '0123456789abcdef',
    calendarId: 'primary',
    summary: 'Onboarding review',
    start: '2026-07-14T14:00:00+01:00',
    end: '2026-07-14T14:45:00+01:00',
    timeZone: 'Europe/London',
    attendees: ['dana@initech.example.net', 'maya.okafor@helio.example.com'],
    sendConfirmation: true,
    createdAt: new Date(NOW - 60_000).toISOString(),
    expiresAt: new Date(NOW + 3_600_000).toISOString(),
};
const alice = generateOperatorKey();
const mallory = generateOperatorKey();
const trusted = { alice: alice.publicKeyPem };

describe('canonical form', () => {
    it('is independent of key order and drops undefined', () => {
        expect(canonicalJson({ b: 1, a: { d: [2, 1], c: undefined } })).toBe(
            '{"a":{"d":[2,1]},"b":1}',
        );
    });

    it('treats attendees as a case-insensitive set', () => {
        const reordered = {
            ...proposal,
            attendees: ['MAYA.OKAFOR@helio.example.com', 'dana@initech.example.net'],
        };
        expect(proposalHash(reordered)).toBe(proposalHash(proposal));
    });

    it.each([
        ['start', { start: '2026-07-14T15:00:00+01:00' }],
        ['end', { end: '2026-07-14T15:00:00+01:00' }],
        ['summary', { summary: 'Something else' }],
        ['attendees', { attendees: [...proposal.attendees, 'eve@evil.example'] }],
        ['sendConfirmation', { sendConfirmation: false }],
    ])('changes when %s changes', (_, patch) => {
        expect(proposalHash({ ...proposal, ...patch })).not.toBe(proposalHash(proposal));
    });
});

describe('checkApproval', () => {
    const ok = signDecision(proposal, 'approve', 'alice', alice.privateKeyPem, NOW);

    it('accepts a trusted operator signature over the exact proposal', () => {
        expect(checkApproval(ok, proposal, trusted, NOW)).toEqual({ ok: true });
    });

    const cases: [string, () => Approval | undefined, BookingProposal][] = [
        ['missing', () => undefined, proposal],
        [
            'unknown_operator',
            () => signDecision(proposal, 'approve', 'mallory', mallory.privateKeyPem, NOW),
            proposal,
        ],
        [
            'bad_signature',
            () => signDecision(proposal, 'approve', 'alice', mallory.privateKeyPem, NOW),
            proposal,
        ],
        ['bad_signature', () => ({ ...ok, decidedAt: new Date(NOW + 1).toISOString() }), proposal],
        ['proposal_changed', () => ok, { ...proposal, start: '2026-07-14T15:00:00+01:00' }],
        [
            'wrong_operation',
            () =>
                signDecision(
                    { ...proposal, operationId: 'op_ffffffffffffffff' },
                    'approve',
                    'alice',
                    alice.privateKeyPem,
                    NOW,
                ),
            proposal,
        ],
        [
            'rejected',
            () => signDecision(proposal, 'reject', 'alice', alice.privateKeyPem, NOW),
            proposal,
        ],
        [
            'clock',
            () => signDecision(proposal, 'approve', 'alice', alice.privateKeyPem, NOW - 86_400_000),
            proposal,
        ],
    ];
    it.each(cases)('refuses: %s', (reason, make, p) => {
        expect(checkApproval(make(), p, trusted, NOW)).toEqual({ ok: false, reason });
    });

    it('refuses once the proposal has expired', () => {
        expect(checkApproval(ok, proposal, trusted, NOW + 2 * 3_600_000)).toEqual({
            ok: false,
            reason: 'expired',
        });
    });

    it('refuses a garbage signature without throwing', () => {
        expect(
            checkApproval({ ...ok, signature: '!!not base64!!' }, proposal, trusted, NOW),
        ).toEqual({
            ok: false,
            reason: 'bad_signature',
        });
    });
});
