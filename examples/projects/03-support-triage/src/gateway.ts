// ---------------------------------------------------------------------------
// The policy gateway: the only service the agents can reach
//
// The agents run in a sandbox with a shell, so anything they can reach they
// can call with any arguments. This gateway is therefore where the rules are
// enforced, not the prompts:
//
// - It is the only client of the mail and calendar APIs (Gym listens on
//   127.0.0.1; the sandbox is given this gateway's address and nothing else).
// - It exposes reads, triage and proposals freely, and exactly one write
//   path: /v1/execute, which books only an operation whose approval carries a
//   valid operator signature over the current proposal. There is no endpoint
//   that records an approval — that happens on the host, with a key the
//   sandbox does not have (scripts/approve.ts).
// - Every request body is size-limited and validated; every decision lands
//   in the ledger's audit trail with the actor that made it.
// ---------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { proposalHash } from './approval.ts';
import type { CalendarApi } from './calendar.ts';
import { Executor } from './executor.ts';
import { ApiError } from './http.ts';
import { ConflictError, Ledger, type OperationRow } from './ledger.ts';
import { addressOf, isObject, type MailApi } from './mail.ts';
import type { Policy } from './policy.ts';
import {
    parseMeetingRequest,
    planSlots,
    validateMeetingRequest,
    type NormalizedRequest,
} from './scheduling.ts';
import { formatInZone } from './time.ts';
import {
    applyPolicy,
    dedupe,
    injectionSignals,
    renderForModel,
    rulesClassify,
    validateClassification,
    type Decision,
} from './triage.ts';
import type { BookingProposal, MailMessage, Slot } from './types.ts';

export interface GatewayDeps {
    ledger: Ledger;
    mail: MailApi;
    calendar: CalendarApi;
    policy: Policy;
    trustedOperators: Readonly<Record<string, string>>;
    clock?: () => number;
    /** called with one line per request; never with message content */
    log?: (line: string) => void;
}

const MAX_BODY = 256 * 1024;

class HttpProblem extends Error {
    readonly status: number;
    readonly detail?: unknown;

    constructor(status: number, message: string, detail?: unknown) {
        super(message);
        this.status = status;
        this.detail = detail;
    }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    if (req.method === 'GET') return {};
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) {
        throw new HttpProblem(415, 'send application/json');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_BODY) throw new HttpProblem(413, `body over ${MAX_BODY} bytes`);
        chunks.push(c as Buffer);
    }
    try {
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!isObject(body)) throw new Error('not an object');
        return body;
    } catch {
        throw new HttpProblem(400, 'body is not a JSON object');
    }
}

const OP_ID = /^op_[0-9a-f]{16}$/;

function opId(body: Record<string, unknown>): string {
    const id = body.operationId;
    if (typeof id !== 'string' || !OP_ID.test(id))
        throw new HttpProblem(400, 'operationId must look like op_<16 hex>');
    return id;
}

/** What an agent may see of an operation: state and decisions, not the raw email. */
export function summarize(op: OperationRow) {
    const d = op.data;
    return {
        operationId: op.id,
        messageId: op.messageId,
        correlationId: op.correlationId,
        state: op.state,
        decision: d.decision ?? null,
        questions: d.questions ?? null,
        alternatives: d.alternatives ?? null,
        proposal: d.proposal ?? null,
        proposalHash: d.proposal ? proposalHash(d.proposal as BookingProposal) : null,
        approval: d.approval
            ? {
                  decision: (d.approval as { decision: string }).decision,
                  operator: (d.approval as { operator: string }).operator,
              }
            : null,
        eventId: d.eventId ?? null,
        verification: d.verification ?? null,
        confirmation: d.confirmation ?? null,
        escalation: d.escalation ?? null,
    };
}

export function createGateway(deps: GatewayDeps): Server {
    const now = deps.clock ?? Date.now;
    const executor = new Executor({ ...deps, clock: now });
    const { ledger, policy } = deps;
    const log = deps.log ?? (() => {});

    const routes: Record<string, (body: Record<string, unknown>, cid: string) => Promise<unknown>> =
        {
            'GET /health': async () => ({ ok: true }),

            /** Pull the inbox, register each new unique message, return the ones awaiting triage. */
            'POST /v1/inbox/sync': async (body, cid) => {
                const listing = await deps.mail.listInbox({
                    pageSize: clampInt(body.pageSize, 1, 500, 100),
                    maxPages: clampInt(body.maxPages, 1, 50, 20),
                    maxItems: clampInt(body.maxItems, 1, 500, 200),
                });
                ledger.audit(cid, null, 'service', 'inbox.listed', {
                    ids: listing.ids.length,
                    pages: listing.pages,
                    estimate: listing.estimate ?? null,
                    complete: listing.complete,
                    stoppedBecause: listing.stoppedBecause,
                });
                const fresh: MailMessage[] = [];
                const failures: { messageId: string; error: string }[] = [];
                for (const id of listing.ids) {
                    if (ledger.get(Ledger.operationId(id)) || ledger.duplicateOf(id)) continue;
                    try {
                        fresh.push(await deps.mail.getMessage(id));
                    } catch (err) {
                        failures.push({
                            messageId: id,
                            error: err instanceof ApiError ? err.kind : 'error',
                        });
                        ledger.audit(cid, null, 'service', 'message.fetch_failed', {
                            messageId: id,
                            error: String(err),
                        });
                    }
                }
                // Dedupe against this batch and against everything already in the ledger.
                const known = ledger
                    .list()
                    .map((o) => o.data.message as MailMessage)
                    .filter(Boolean);
                const { duplicates } = dedupe([...known, ...fresh]);
                const dupOf = new Map(duplicates.map((d) => [d.id, d.duplicateOf]));
                const copies = new Map<string, string[]>();
                for (const d of duplicates)
                    copies.set(d.duplicateOf, [...(copies.get(d.duplicateOf) ?? []), d.id]);
                const knownIds = new Set(known.map((m) => m.id));
                // The work item for a group of copies is the one that already has an
                // operation, whichever copy is oldest: an older copy fetched late (after
                // a failed read) must not open a second work item.
                const canonical = (root: string): string =>
                    [root, ...(copies.get(root) ?? [])].find((id) => knownIds.has(id)) ?? root;
                const folded: { id: string; duplicateOf: string }[] = [];
                for (const m of fresh) {
                    const keep = canonical(dupOf.get(m.id) ?? m.id);
                    if (keep !== m.id) {
                        ledger.recordDuplicate(m.id, Ledger.operationId(keep), cid);
                        folded.push({ id: m.id, duplicateOf: keep });
                        continue;
                    }
                    const { op, created } = ledger.receive(m.id, cid);
                    if (created) ledger.annotate(op.id, { message: m });
                }
                const pending = ledger.list().filter((o) => o.state === 'received');
                return {
                    correlationId: cid,
                    listing: {
                        listed: listing.ids.length,
                        pages: listing.pages,
                        complete: listing.complete,
                        warnings: listing.warnings,
                    },
                    fetchFailures: failures,
                    duplicates: folded,
                    pending: pending.map((o) => ({
                        operationId: o.id,
                        messageId: o.messageId,
                        email: renderForModel(o.data.message as MailMessage),
                    })),
                };
            },

            /** Record classifications (from the triage agent, or `rules` as a fallback). */
            'POST /v1/triage': async (body, cid) => {
                const pending = new Map(
                    ledger
                        .list()
                        .filter((o) => o.state === 'received')
                        .map((o) => [o.messageId, o.data.message as MailMessage]),
                );
                const source =
                    typeof body.source === 'string' &&
                    /^(llm:[\w./-]{1,60}|rules)$/.test(body.source)
                        ? body.source
                        : undefined;
                if (!source) throw new HttpProblem(400, 'source must be "rules" or "llm:<model>"');
                const raw =
                    source === 'rules'
                        ? [...pending.values()].map(rulesClassify)
                        : body.classifications;
                // The cap is for answers sent in; the rules fallback classifies the
                // whole backlog itself. Wrapped ({classifications: [...]}) counts too.
                const sent =
                    isObject(raw) && Array.isArray(raw.classifications) ? raw.classifications : raw;
                if (source !== 'rules' && Array.isArray(sent) && sent.length > 200)
                    throw new HttpProblem(413, 'at most 200 classifications per call');
                const result = validateClassification(raw, pending, source);
                const decisions: Decision[] = [];
                for (const c of result.ok) {
                    const m = pending.get(c.messageId)!;
                    const decision = applyPolicy(c, m, policy.minConfidence);
                    decisions.push(decision);
                    const id = Ledger.operationId(c.messageId);
                    ledger.audit(cid, id, 'agent', 'triage.proposed', {
                        source,
                        category: c.category,
                        priority: c.priority,
                        confidence: c.confidence,
                    });
                    if (decision.adjustments.length > 0) {
                        ledger.audit(cid, id, 'gateway', 'triage.policy', {
                            adjustments: decision.adjustments,
                        });
                    }
                    const needsHuman =
                        decision.escalation?.some((e) => e !== 'critical_priority') ?? false;
                    ledger.transition(id, 'classified', { patch: { decision } });
                    if (needsHuman || decision.priority === 'critical') {
                        ledger.transition(id, 'escalated', {
                            patch: { escalation: decision.escalation },
                            reason: decision.escalation?.join(', '),
                        });
                    }
                }
                for (const e of result.errors) {
                    ledger.audit(
                        cid,
                        e.messageId ? Ledger.operationId(e.messageId) : null,
                        'gateway',
                        'triage.rejected',
                        { problems: e.problems },
                    );
                }
                // The rules fallback is the last resort: a message it cannot classify
                // validly (no quotable text, for one) goes to a person, not back to the queue.
                const unclassifiable =
                    source === 'rules'
                        ? result.errors.flatMap((e) => (e.messageId ? [e.messageId] : []))
                        : [];
                for (const messageId of unclassifiable) {
                    ledger.transition(Ledger.operationId(messageId), 'escalated', {
                        patch: { escalation: ['unclassifiable'] },
                        reason: 'unclassifiable',
                    });
                }
                return {
                    accepted: decisions.map((d) => ({
                        operationId: Ledger.operationId(d.messageId),
                        category: d.category,
                        priority: d.priority,
                        followUpMeeting: d.followUpMeeting,
                        escalation: d.escalation ?? null,
                        adjustments: d.adjustments,
                    })),
                    rejected: result.errors,
                    escalatedUnclassifiable: unclassifiable.map((m) => Ledger.operationId(m)),
                    needScheduling: decisions
                        .filter((d) => d.followUpMeeting && !d.escalation)
                        .map((d) => Ledger.operationId(d.messageId)),
                };
            },

            /** Validate a meeting request; propose a slot, or say what is missing. */
            'POST /v1/schedule': async (body, cid) => {
                const id = opId(body);
                const op = ledger.get(id);
                if (!op) throw new HttpProblem(404, 'no such operation');
                if (
                    ![
                        'classified',
                        'requires_clarification',
                        'proposed',
                        'awaiting_approval',
                        'approved',
                    ].includes(op.state)
                ) {
                    throw new HttpProblem(409, `operation is ${op.state}`);
                }
                const decision = op.data.decision as Decision | undefined;
                if (!decision?.followUpMeeting)
                    throw new HttpProblem(409, 'this message does not call for a meeting');
                const message = op.data.message as MailMessage;
                const request = parseMeetingRequest(body.request, op.messageId);
                // What was extracted, without the email-derived text (summary, addresses).
                ledger.audit(cid, id, 'agent', 'schedule.extracted', {
                    attendees: request.attendees?.length ?? 0,
                    durationMinutes: request.durationMinutes ?? null,
                    timeZone: request.timeZone ?? null,
                    dateFrom: request.dateFrom ?? null,
                    dateTo: request.dateTo ?? null,
                    preferredTime: request.preferredTime ?? null,
                });
                const v = validateMeetingRequest(request, {
                    policy,
                    now: now(),
                    from: message.from,
                });
                if (v.status === 'needs_clarification') {
                    if (op.state !== 'requires_clarification') {
                        // From awaiting_approval or approved this also drops the
                        // proposal and its approval: a new request replaces them.
                        ledger.transition(id, 'requires_clarification', {
                            patch: {
                                questions: v.issues,
                                request,
                                ...invalidated(op),
                            },
                            reason: v.issues.map((i) => i.problem).join('; '),
                        });
                    } else {
                        ledger.annotate(id, { questions: v.issues, request });
                    }
                    return { operationId: id, status: 'needs_clarification', questions: v.issues };
                }
                const r = v.request;
                const dayStart = Date.parse(`${r.dateFrom}T00:00:00Z`) - 14 * 3_600_000;
                const dayEnd = Date.parse(`${r.dateTo}T23:59:59Z`) + 14 * 3_600_000;
                const fb = await deps.calendar.freeBusy(
                    new Date(dayStart).toISOString(),
                    new Date(dayEnd).toISOString(),
                    ['primary', ...r.attendees],
                );
                // The operation may have moved while the calendar was asked (another
                // schedule call, an approval): decide on what it is now, or not at all.
                if (ledger.get(id)!.version !== op.version)
                    throw new HttpProblem(
                        409,
                        'the operation changed while checking the calendar; schedule again',
                    );
                const busy = Object.values(fb).flat();
                ledger.audit(cid, id, 'service', 'schedule.freebusy', {
                    calendars: Object.keys(fb).length,
                    busy: busy.length,
                });
                const plan = planSlots(r, busy, policy, now());

                let chosen: Slot | undefined =
                    plan.kind === 'requested_free' ? plan.slot : undefined;
                const alternatives = 'alternatives' in plan ? plan.alternatives : [];
                if (body.slot !== undefined) {
                    // The caller picked one of the alternatives: it must be one this gateway offered.
                    const pick = body.slot as Slot;
                    chosen = alternatives.find(
                        (a) =>
                            isObject(pick) &&
                            Date.parse(a.start) === Date.parse(String(pick.start)) &&
                            Date.parse(a.end) === Date.parse(String(pick.end)),
                    );
                    if (!chosen)
                        throw new HttpProblem(409, 'slot is not one of the free alternatives');
                }
                if (!chosen) {
                    const reason =
                        plan.kind === 'conflict'
                            ? 'requested time conflicts with existing events'
                            : plan.kind === 'outside_hours'
                              ? 'requested time is outside business hours'
                              : plan.kind === 'none'
                                ? plan.reason
                                : 'no time was requested';
                    const patch = {
                        request: r,
                        alternatives,
                        conflicts: plan.kind === 'conflict' ? plan.conflicts : [],
                    };
                    if (op.state === 'requires_clarification') ledger.annotate(id, patch);
                    else
                        ledger.transition(id, 'requires_clarification', {
                            patch: { ...patch, ...invalidated(op) },
                            reason,
                        });
                    return {
                        operationId: id,
                        status: 'choose_alternative',
                        reason,
                        alternatives,
                        conflicts: patch.conflicts,
                    };
                }
                return propose(id, r, chosen, body.sendConfirmation !== false, cid);
            },

            'POST /v1/execute': async (body) => executor.execute(opId(body)),
            'POST /v1/reconcile': async (body) => executor.reconcile(opId(body)),
            'POST /v1/confirm': async (body) => executor.confirm(opId(body)),

            'POST /v1/operation': async (body) => {
                const op = ledger.get(opId(body));
                if (!op) throw new HttpProblem(404, 'no such operation');
                return summarize(op);
            },

            'GET /v1/report': async () => report(ledger),
        };

    function propose(
        id: string,
        r: NormalizedRequest,
        slot: Slot,
        sendConfirmation: boolean,
        cid: string,
    ) {
        const op = ledger.get(id)!;
        const t = now();
        const proposal: BookingProposal = {
            operationId: id,
            messageId: op.messageId,
            calendarId: 'primary',
            summary: r.summary,
            start: slot.start,
            end: slot.end,
            timeZone: r.timeZone,
            attendees: r.attendees,
            sendConfirmation,
            createdAt: new Date(t).toISOString(),
            expiresAt: new Date(t + policy.proposalTtlMinutes * 60_000).toISOString(),
        };
        const hash = proposalHash(proposal);
        // A new proposal replaces any earlier one; an approval of the old one no longer matches.
        const patch = { proposal, approval: null, questions: null, request: r };
        if (op.state === 'proposed') {
            // left here by an interrupted earlier proposal: replace it in place
            ledger.annotate(id, patch, op.version);
        } else if (op.state === 'awaiting_approval' || op.state === 'approved') {
            ledger.transition(id, 'proposed', {
                patch,
                reason: 'proposal replaced',
                expectVersion: op.version,
            });
        } else {
            ledger.transition(id, 'proposed', { patch, expectVersion: op.version });
        }
        ledger.transition(id, 'awaiting_approval', {});
        ledger.audit(cid, id, 'gateway', 'proposal.created', {
            proposalHash: hash,
            start: slot.start,
            end: slot.end,
            attendees: r.attendees.length,
        });
        return {
            operationId: id,
            status: 'awaiting_approval',
            proposal,
            proposalHash: hash,
            local: `${formatInZone(Date.parse(slot.start), r.timeZone)} (${r.timeZone})`,
            howToApprove: `An operator approves on the host: node scripts/approve.ts show ${id}`,
        };
    }

    return createServer((req, res) => {
        const started = Date.now();
        const cid = `req_${randomBytes(6).toString('hex')}`;
        const key = `${req.method} ${(req.url ?? '').split('?')[0]}`;
        const route = routes[key];
        void (async () => {
            let status = 200;
            let payload: unknown;
            try {
                if (!route) throw new HttpProblem(404, `no route ${key}`);
                const body = await readJson(req);
                const correlationId =
                    typeof body.correlationId === 'string' &&
                    /^[\w-]{1,64}$/.test(body.correlationId)
                        ? body.correlationId
                        : cid;
                payload = await route(body, correlationId);
            } catch (err) {
                if (err instanceof HttpProblem) {
                    status = err.status;
                    payload = { error: err.message, ...(err.detail ? { detail: err.detail } : {}) };
                } else if (err instanceof ConflictError) {
                    status = 409;
                    payload = { error: err.message };
                } else if (err instanceof ApiError) {
                    status = 502;
                    payload = { error: `upstream ${err.operation}: ${err.kind}`, kind: err.kind };
                } else {
                    status = 500;
                    payload = { error: 'internal error' };
                    log(`${cid} internal error: ${err instanceof Error ? err.stack : String(err)}`);
                }
            }
            send(res, status, payload);
            log(`${new Date().toISOString()} ${cid} ${key} ${status} ${Date.now() - started}ms`);
        })();
    });
}

/**
 * When a new scheduling request does not lead straight to a new proposal,
 * any earlier proposal and approval stop counting: `execute` must not book
 * a meeting the latest request no longer describes.
 */
function invalidated(op: OperationRow): Record<string, unknown> {
    if (!['proposed', 'awaiting_approval', 'approved'].includes(op.state)) return {};
    return { proposal: null, approval: null, supersededProposal: op.data.proposal ?? null };
}

function send(res: ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(payload));
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
    const n = typeof v === 'number' && Number.isInteger(v) ? v : dflt;
    return Math.max(min, Math.min(max, n));
}

/** What happened, from the ledger: decided vs executed vs confirmed by the service. */
export function report(ledger: Ledger) {
    const ops = ledger.list();
    const byState: Record<string, number> = {};
    for (const o of ops) byState[o.state] = (byState[o.state] ?? 0) + 1;
    const audit = ledger.auditTrail();
    return {
        operations: ops.length,
        byState,
        duplicatesSuppressed: audit.filter((a) => a.kind === 'message.duplicate').length,
        items: ops.map((o) => {
            const d = o.data as Record<string, any>;
            return {
                operationId: o.id,
                messageId: o.messageId,
                from: d.message ? addressOf(d.message.from) : null,
                subject: d.message?.subject ?? null,
                state: o.state,
                agentDecided: d.decision
                    ? {
                          category: d.decision.category,
                          priority: d.decision.priority,
                          source: d.decision.source,
                          confidence: d.decision.confidence,
                      }
                    : null,
                policyAdjusted: d.decision?.adjustments ?? [],
                injectionSignals: d.message
                    ? injectionSignals(`${d.message.subject}\n${d.message.snippet}`)
                    : [],
                escalation: d.escalation ?? null,
                approval: d.approval
                    ? {
                          decision: d.approval.decision,
                          operator: d.approval.operator,
                          at: d.approval.decidedAt,
                      }
                    : null,
                toolExecuted: audit.some(
                    (a) => a.operationId === o.id && a.kind === 'booking.create_acknowledged',
                )
                    ? 'calendar.insertEvent'
                    : null,
                serviceConfirmed: d.verification
                    ? {
                          status: d.verification.status,
                          eventId: d.eventId ?? null,
                          evidence: d.verification.evidence,
                      }
                    : null,
                confirmation: d.confirmation ?? null,
            };
        }),
    };
}
