// ---------------------------------------------------------------------------
// Operator approval: a signature over the exact proposal, checked in code
//
// The operator's private key lives on the host, outside the agent sandbox,
// and only `scripts/approve.ts` uses it. The gateway holds public keys only.
// An agent — or an email it read — can therefore claim approval but cannot
// produce one: there is nothing it can sign with, and the gateway does not
// accept anything else.
//
// The signature covers the proposal's canonical hash, so an approval for one
// time, attendee list or summary does not authorise another.
// ---------------------------------------------------------------------------

import {
    createHash,
    createPrivateKey,
    createPublicKey,
    generateKeyPairSync,
    sign,
    verify,
} from 'node:crypto';
import type { Approval, BookingProposal } from './types.ts';

/** JSON with keys sorted at every level: one byte string per value. */
export function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map(canonicalJson).join(',')}]`;
    }
    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

export function sha256(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

/** The hash an approval is bound to. Attendees are compared as a set. */
export function proposalHash(p: BookingProposal): string {
    return sha256(
        canonicalJson({ ...p, attendees: [...p.attendees].map((a) => a.toLowerCase()).sort() }),
    );
}

function payload(a: Omit<Approval, 'signature'>): Buffer {
    return Buffer.from(
        canonicalJson({
            v: 1,
            operationId: a.operationId,
            proposalHash: a.proposalHash,
            decision: a.decision,
            operator: a.operator,
            decidedAt: a.decidedAt,
        }),
    );
}

export function generateOperatorKey(): { privateKeyPem: string; publicKeyPem: string } {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return {
        privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    };
}

export function signDecision(
    proposal: BookingProposal,
    decision: Approval['decision'],
    operator: string,
    privateKeyPem: string,
    now = Date.now(),
): Approval {
    const unsigned = {
        operationId: proposal.operationId,
        proposalHash: proposalHash(proposal),
        decision,
        operator,
        decidedAt: new Date(now).toISOString(),
    };
    const signature = sign(null, payload(unsigned), createPrivateKey(privateKeyPem)).toString(
        'base64',
    );
    return { ...unsigned, signature };
}

export type ApprovalCheck =
    | { ok: true }
    | {
          ok: false;
          reason:
              | 'missing'
              | 'unknown_operator'
              | 'bad_signature'
              | 'proposal_changed'
              | 'wrong_operation'
              | 'rejected'
              | 'expired'
              | 'clock';
      };

/**
 * The one test every write passes through. `trusted` maps operator names to
 * PEM public keys; nothing else is consulted.
 */
export function checkApproval(
    approval: Approval | undefined,
    proposal: BookingProposal,
    trusted: Readonly<Record<string, string>>,
    now = Date.now(),
): ApprovalCheck {
    if (!approval) return { ok: false, reason: 'missing' };
    const key = trusted[approval.operator];
    if (!key) return { ok: false, reason: 'unknown_operator' };
    let valid = false;
    try {
        valid = verify(
            null,
            payload(approval),
            createPublicKey(key),
            Buffer.from(approval.signature, 'base64'),
        );
    } catch {
        valid = false;
    }
    if (!valid) return { ok: false, reason: 'bad_signature' };
    if (approval.operationId !== proposal.operationId)
        return { ok: false, reason: 'wrong_operation' };
    if (approval.proposalHash !== proposalHash(proposal))
        return { ok: false, reason: 'proposal_changed' };
    if (approval.decision !== 'approve') return { ok: false, reason: 'rejected' };
    const decided = Date.parse(approval.decidedAt);
    if (!(decided >= Date.parse(proposal.createdAt) - 1000) || decided > now + 60_000) {
        return { ok: false, reason: 'clock' };
    }
    if (Date.parse(proposal.expiresAt) <= now) return { ok: false, reason: 'expired' };
    return { ok: true };
}
