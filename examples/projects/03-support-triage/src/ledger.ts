// ---------------------------------------------------------------------------
// The operation ledger: durable state, legal transitions, an audit trail
//
// One operation per unique inbound message, keyed `op_<messageId>`. Its state
// moves only through `transition()`, which checks the edge against
// TRANSITIONS and the row's version (compare-and-set), inside a SQLite
// transaction. Two processes racing to book the same operation: one wins
// the approved -> booking_attempted edge, the other gets a conflict.
//
// A second guard is the slot key: one active booking per (start, end,
// attendee set). Two different emails asking for the same meeting cannot
// both reach the calendar.
//
// Built on node:sqlite (no dependency). Single host only; this is not a
// distributed lock.
// ---------------------------------------------------------------------------

import { DatabaseSync } from 'node:sqlite';
import { sha256 } from './approval.ts';
import type { OperationState } from './types.ts';

export const TRANSITIONS: Readonly<Record<OperationState, readonly OperationState[]>> = {
    received: ['classified', 'escalated', 'failed'],
    classified: ['requires_clarification', 'proposed', 'escalated'],
    requires_clarification: ['proposed', 'escalated'],
    proposed: ['awaiting_approval', 'requires_clarification', 'escalated'],
    awaiting_approval: ['approved', 'rejected', 'proposed', 'requires_clarification', 'escalated'],
    approved: ['booking_attempted', 'proposed', 'requires_clarification', 'escalated'],
    rejected: [],
    booking_attempted: ['verified', 'unverified', 'failed'],
    unverified: ['verified', 'escalated', 'failed'],
    verified: [],
    failed: [],
    escalated: [],
};

export interface OperationRow {
    id: string;
    messageId: string;
    correlationId: string;
    state: OperationState;
    version: number;
    data: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
}

export interface AuditEntry {
    seq: number;
    at: string;
    correlationId: string;
    operationId: string | null;
    /** who did it: the agent asked, the gateway decided, the service answered, the operator signed */
    actor: 'agent' | 'gateway' | 'service' | 'operator';
    kind: string;
    data: Record<string, unknown>;
}

export interface SlotClaim {
    start: string;
    end: string;
    attendees: string[];
}

export class ConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ConflictError';
    }
}

export class Ledger {
    readonly #db: DatabaseSync;
    readonly #clock: () => number;

    constructor(file: string, clock: () => number = Date.now) {
        this.#db = new DatabaseSync(file);
        this.#clock = clock;
        this.#db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA busy_timeout = 5000;
            CREATE TABLE IF NOT EXISTS operations (
                id TEXT PRIMARY KEY,
                message_id TEXT NOT NULL UNIQUE,
                correlation_id TEXT NOT NULL,
                state TEXT NOT NULL,
                version INTEGER NOT NULL,
                data TEXT NOT NULL,
                slot_key TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS one_active_booking_per_slot
                ON operations (slot_key) WHERE slot_key IS NOT NULL;
            CREATE TABLE IF NOT EXISTS duplicates (
                message_id TEXT PRIMARY KEY,
                operation_id TEXT NOT NULL,
                at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS audit (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                at TEXT NOT NULL,
                correlation_id TEXT NOT NULL,
                operation_id TEXT,
                actor TEXT NOT NULL,
                kind TEXT NOT NULL,
                data TEXT NOT NULL
            );
        `);
    }

    close(): void {
        this.#db.close();
    }

    #now(): string {
        return new Date(this.#clock()).toISOString();
    }

    #tx<T>(fn: () => T): T {
        this.#db.exec('BEGIN IMMEDIATE');
        try {
            const out = fn();
            this.#db.exec('COMMIT');
            return out;
        } catch (err) {
            this.#db.exec('ROLLBACK');
            throw err;
        }
    }

    static operationId(messageId: string): string {
        return `op_${messageId}`;
    }

    /** Creates the operation for a message, or returns the one that exists. Idempotent. */
    receive(messageId: string, correlationId: string): { op: OperationRow; created: boolean } {
        return this.#tx(() => {
            const existing = this.get(Ledger.operationId(messageId));
            if (existing) return { op: existing, created: false };
            const now = this.#now();
            this.#db
                .prepare(
                    `INSERT INTO operations (id, message_id, correlation_id, state, version, data, created_at, updated_at)
                     VALUES (?, ?, ?, 'received', 1, '{}', ?, ?)`,
                )
                .run(Ledger.operationId(messageId), messageId, correlationId, now, now);
            this.audit(correlationId, Ledger.operationId(messageId), 'gateway', 'state.received', {
                messageId,
            });
            return { op: this.get(Ledger.operationId(messageId))!, created: true };
        });
    }

    /** Records that `messageId` is a copy of the email `operationId` already covers. */
    recordDuplicate(messageId: string, operationId: string, correlationId: string): boolean {
        const r = this.#db
            .prepare(
                'INSERT OR IGNORE INTO duplicates (message_id, operation_id, at) VALUES (?, ?, ?)',
            )
            .run(messageId, operationId, this.#now());
        if (Number(r.changes) > 0) {
            this.audit(correlationId, operationId, 'gateway', 'message.duplicate', { messageId });
        }
        return Number(r.changes) > 0;
    }

    duplicateOf(messageId: string): string | undefined {
        const row = this.#db
            .prepare('SELECT operation_id FROM duplicates WHERE message_id = ?')
            .get(messageId) as { operation_id: string } | undefined;
        return row?.operation_id;
    }

    get(id: string): OperationRow | undefined {
        const row = this.#db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as
            Record<string, unknown> | undefined;
        return row ? toRow(row) : undefined;
    }

    list(): OperationRow[] {
        return (
            this.#db.prepare('SELECT * FROM operations ORDER BY created_at, id').all() as Record<
                string,
                unknown
            >[]
        ).map(toRow);
    }

    /**
     * Moves an operation along one legal edge, merging `patch` into its data.
     * `expect` is the version the caller read; a different one is a conflict.
     */
    transition(
        id: string,
        to: OperationState,
        opts: {
            expectVersion?: number;
            patch?: Record<string, unknown>;
            actor?: AuditEntry['actor'];
            reason?: string;
            /** claim this meeting's slot in the same transaction as the state change */
            claimSlot?: SlotClaim;
            /** give up this operation's slot in the same transaction */
            releaseSlot?: boolean;
        },
    ): OperationRow {
        return this.#tx(() => {
            const op = this.get(id);
            if (!op) throw new ConflictError(`no operation ${id}`);
            if (opts.expectVersion !== undefined && op.version !== opts.expectVersion) {
                throw new ConflictError(
                    `${id} changed since it was read (version ${op.version}, expected ${opts.expectVersion})`,
                );
            }
            if (!TRANSITIONS[op.state].includes(to)) {
                throw new ConflictError(`${id}: ${op.state} -> ${to} is not an allowed transition`);
            }
            const data = { ...op.data, ...(opts.patch ?? {}) };
            if (opts.claimSlot) this.#claimSlot(id, opts.claimSlot);
            if (opts.releaseSlot) this.releaseSlot(id);
            const r = this.#db
                .prepare(
                    'UPDATE operations SET state = ?, version = version + 1, data = ?, updated_at = ? WHERE id = ? AND version = ?',
                )
                .run(to, JSON.stringify(data), this.#now(), id, op.version);
            if (Number(r.changes) !== 1) throw new ConflictError(`${id} changed concurrently`);
            this.audit(op.correlationId, id, opts.actor ?? 'gateway', `state.${to}`, {
                from: op.state,
                ...(opts.reason ? { reason: opts.reason } : {}),
            });
            return this.get(id)!;
        });
    }

    /** Patches data without changing state (e.g. attaching a verification result). */
    annotate(id: string, patch: Record<string, unknown>, expectVersion?: number): OperationRow {
        return this.#tx(() => {
            const op = this.get(id);
            if (!op) throw new ConflictError(`no operation ${id}`);
            if (expectVersion !== undefined && op.version !== expectVersion) {
                throw new ConflictError(`${id} changed since it was read`);
            }
            this.#db
                .prepare(
                    'UPDATE operations SET version = version + 1, data = ?, updated_at = ? WHERE id = ?',
                )
                .run(JSON.stringify({ ...op.data, ...patch }), this.#now(), id);
            return this.get(id)!;
        });
    }

    /**
     * Claims the confirmation send for this operation, at most once: inside
     * one transaction, returns the earlier send's record if there is one that
     * did not plainly fail; otherwise marks the send `attempted` and returns
     * undefined, meaning this caller may send.
     */
    claimConfirmation(id: string): { status: string; messageId?: string } | undefined {
        return this.#tx(() => {
            const op = this.get(id);
            if (!op) throw new ConflictError(`no operation ${id}`);
            const previous = op.data.confirmation as
                { status: string; messageId?: string } | undefined;
            if (previous && previous.status !== 'failed') return previous;
            this.#db
                .prepare(
                    'UPDATE operations SET version = version + 1, data = ?, updated_at = ? WHERE id = ? AND version = ?',
                )
                .run(
                    JSON.stringify({ ...op.data, confirmation: { status: 'attempted' } }),
                    this.#now(),
                    id,
                    op.version,
                );
            return undefined;
        });
    }

    /**
     * Sets the slot key; fails if another operation holds the same meeting
     * (same times, same attendees) in an active booking state. Called only
     * inside `transition`, so the claim commits or rolls back with the state change.
     */
    #claimSlot(id: string, slot: SlotClaim): void {
        const key = sha256(
            JSON.stringify([
                Date.parse(slot.start),
                Date.parse(slot.end),
                [...slot.attendees].sort(),
            ]),
        ).slice(0, 32);
        const holder = this.#db
            .prepare('SELECT id FROM operations WHERE slot_key = ? AND id != ?')
            .get(key, id) as { id: string } | undefined;
        if (holder) {
            throw new ConflictError(`the same meeting is already being booked by ${holder.id}`);
        }
        this.#db.prepare('UPDATE operations SET slot_key = ? WHERE id = ?').run(key, id);
    }

    /** The slot key this operation holds, if any (for tests and diagnostics). */
    slotKeyOf(id: string): string | null {
        const row = this.#db.prepare('SELECT slot_key FROM operations WHERE id = ?').get(id) as
            { slot_key: string | null } | undefined;
        return row?.slot_key ?? null;
    }

    releaseSlot(id: string): void {
        this.#db.prepare('UPDATE operations SET slot_key = NULL WHERE id = ?').run(id);
    }

    audit(
        correlationId: string,
        operationId: string | null,
        actor: AuditEntry['actor'],
        kind: string,
        data: Record<string, unknown>,
    ): void {
        this.#db
            .prepare(
                'INSERT INTO audit (at, correlation_id, operation_id, actor, kind, data) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .run(this.#now(), correlationId, operationId, actor, kind, JSON.stringify(data));
    }

    auditTrail(operationId?: string): AuditEntry[] {
        const rows = (
            operationId
                ? this.#db
                      .prepare('SELECT * FROM audit WHERE operation_id = ? ORDER BY seq')
                      .all(operationId)
                : this.#db.prepare('SELECT * FROM audit ORDER BY seq').all()
        ) as Record<string, unknown>[];
        return rows.map((r) => ({
            seq: Number(r.seq),
            at: String(r.at),
            correlationId: String(r.correlation_id),
            operationId: r.operation_id === null ? null : String(r.operation_id),
            actor: String(r.actor) as AuditEntry['actor'],
            kind: String(r.kind),
            data: JSON.parse(String(r.data)) as Record<string, unknown>,
        }));
    }
}

function toRow(r: Record<string, unknown>): OperationRow {
    return {
        id: String(r.id),
        messageId: String(r.message_id),
        correlationId: String(r.correlation_id),
        state: String(r.state) as OperationState,
        version: Number(r.version),
        data: JSON.parse(String(r.data)) as Record<string, unknown>,
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
    };
}
