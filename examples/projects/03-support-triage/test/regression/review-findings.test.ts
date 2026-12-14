// ---------------------------------------------------------------------------
// Regression tests for the findings of the first code review of this project
// and of the independent review that followed (docs/INCIDENTS.md, I10-I28). Each test drives the real gateway, executor
// or desk client, not a re-implementation of the rule.
//
// The policy, date, triage-schema and slot-claim findings are covered next to
// their units: test/unit/time-policy, scheduling, triage and ledger.
// ---------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { proposalHash } from '../../src/approval.ts';
import { Ledger } from '../../src/ledger.ts';
import { printable, rulesClassify, validateClassification } from '../../src/triage.ts';
import type { BookingProposal, MailMessage } from '../../src/types.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CalendarApi } from '../../src/calendar.ts';
import { ApiError, JsonClient } from '../../src/http.ts';
import { PROJECT } from '../../src/runtime.ts';
import { startDesk, type Desk } from '../helpers/desk.ts';
import { startFake, type Fake } from '../helpers/fake-apis.ts';
import { idOf, op, syncAndTriage, testWorld } from '../helpers/scenario.ts';

let fake: Fake | undefined;
let desk: Desk | undefined;
afterEach(async () => {
    await desk?.close();
    await fake?.close();
    desk = fake = undefined;
});

/** sync, triage, propose and approve the world's one plainly bookable request */
async function approvedBooking(faults: Parameters<typeof startFake>[1] = {}, timeoutMs = 2000) {
    const world = testWorld();
    fake = await startFake(world, faults);
    desk = await startDesk(fake.url, { timeoutMs });
    await syncAndTriage(desk, world);
    const id = idOf(world, (t) => t.expect === 'propose');
    const meeting = world.truth[id]!.meeting!;
    const proposed = await desk.post('/v1/schedule', { operationId: op(id), request: meeting });
    expect(proposed.body.status).toBe('awaiting_approval');
    desk.decide(op(id), 'approve');
    return { world, id: op(id), meeting, desk, fake };
}

describe('review findings', () => {
    it('I10 concurrent confirmations send one email', async () => {
        const { id, desk, fake } = await approvedBooking({ sendDelayMs: 300 });
        expect((await desk.post('/v1/execute', { operationId: id })).body.outcome).toBe('verified');
        const results = await Promise.all(
            Array.from({ length: 5 }, () => desk.post('/v1/confirm', { operationId: id })),
        );
        const outcomes = results.map((r) => r.body.outcome).sort();
        expect(outcomes.filter((o) => o === 'sent')).toHaveLength(1);
        expect(outcomes.filter((o) => o !== 'sent').every((o) => o === 'unknown')).toBe(true);
        expect(fake.sent).toHaveLength(1);
        // once the send is recorded, later calls see it
        expect((await desk.post('/v1/confirm', { operationId: id })).body.outcome).toBe(
            'already_sent',
        );
    });

    it('I11 an incomplete reschedule of an approved operation withdraws the approval', async () => {
        const { id, meeting, desk, fake } = await approvedBooking();
        const { timeZone: _, ...incomplete } = meeting;
        const r = await desk.post('/v1/schedule', { operationId: id, request: incomplete });
        expect(r.body.status).toBe('needs_clarification');
        const status = (await desk.post('/v1/operation', { operationId: id })).body;
        expect(status.state).toBe('requires_clarification');
        expect(status.proposal).toBeNull();
        expect(status.approval).toBeNull();
        const exec = await desk.post('/v1/execute', { operationId: id });
        expect(exec.body.outcome).toBe('refused');
        expect(fake.inserts).toHaveLength(0);
    });

    it('I11 a reschedule to a time that needs a choice also withdraws the approval', async () => {
        const { id, meeting, desk, fake } = await approvedBooking();
        const r = await desk.post('/v1/schedule', {
            operationId: id,
            request: { ...meeting, preferredTime: '21:00' }, // outside business hours
        });
        expect(r.body.status).toBe('choose_alternative');
        const status = (await desk.post('/v1/operation', { operationId: id })).body;
        expect(status.state).toBe('requires_clarification');
        expect(status.proposal).toBeNull();
        expect((await desk.post('/v1/execute', { operationId: id })).body.outcome).toBe('refused');
        expect(fake.inserts).toHaveLength(0);
        // the operation can still be proposed and approved again, normally
        const again = await desk.post('/v1/schedule', { operationId: id, request: meeting });
        expect(again.body.status).toBe('awaiting_approval');
        desk.decide(id, 'approve');
        expect((await desk.post('/v1/execute', { operationId: id })).body.outcome).toBe('verified');
        expect(fake.inserts).toHaveLength(1);
    });

    it('I16 a failed reconciliation read leaves the booking unverified, and reconcile can finish it', async () => {
        const { id, desk, fake } = await approvedBooking(
            { insertDelayMs: 600, insertStoresAnyway: true, eventsDown: true },
            300,
        );
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.status).toBe(200); // not a 500
        expect(r.body.outcome).toBe('unverified');
        expect(r.body.reason).toContain('reconciliation read failed');
        const status = (await desk.post('/v1/operation', { operationId: id })).body;
        expect(status.state).toBe('unverified');
        expect(desk.ledger.auditTrail(id).map((a) => a.kind)).toContain('booking.reconcile_failed');
        // a reconcile while the calendar is still down stays unverified, without a 500
        const down = await desk.post('/v1/reconcile', { operationId: id });
        expect(down.status).toBe(200);
        expect(down.body.outcome).toBe('unverified');
        // the calendar comes back: reconcile finds the one event and verifies it
        fake.faults.eventsDown = false;
        const later = await desk.post('/v1/reconcile', { operationId: id });
        expect(later.body.outcome).toBe('verified');
        expect(fake.inserts).toHaveLength(1); // never re-created
    });

    it('I14 a malformed calendar page token fails the listing instead of ending it', async () => {
        const world = testWorld();
        fake = await startFake(world);
        const client = new JsonClient({
            baseUrl: fake.url,
            allowedBaseUrls: [fake.url],
            timeoutMs: 2000,
            retryDelayMs: 10,
        });
        const calendar = new CalendarApi(client);
        const list = () => calendar.listEvents({});
        await expect(list()).resolves.toBeInstanceOf(Array); // no token: complete
        for (const token of [123, '', null, { p: 1 }, 'x'.repeat(3000)]) {
            fake.faults.eventsNextPageToken = token;
            await expect(list(), JSON.stringify(token)).rejects.toMatchObject({
                kind: 'malformed',
            });
        }
        fake.faults.eventsNextPageToken = 'same'; // handed back on every page
        await expect(list()).rejects.toThrow('repeats');
        await expect(list()).rejects.toBeInstanceOf(ApiError);
    });

    it('I14 verification does not call a booked event missing when the listing is unusable', async () => {
        const { id, desk, fake } = await approvedBooking({ getEvent501: true });
        fake.faults.eventsNextPageToken = 42;
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.body.outcome).toBe('unverified');
        expect(r.body.reason).toContain('no read endpoint answered');
        const v = (await desk.post('/v1/operation', { operationId: id })).body.verification;
        expect(v.status).toBe('unverified'); // not 'not_found'
    });
});

describe('I13 desk reads JSON only from inside its working directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'desk-paths-'));
    const work = join(root, 'work');
    mkdirSync(join(work, 'sub'), { recursive: true });
    writeFileSync(join(root, 'outside.json'), '{"secret": true}');
    writeFileSync(join(work, 'ok.json'), '[]');
    writeFileSync(join(work, 'sub', 'nested.json'), '[]');
    symlinkSync(join(root, 'outside.json'), join(work, 'link.json'));

    const run = (file: string) =>
        spawnSync(
            process.execPath,
            [
                join(PROJECT, 'agents/skills/support-desk/scripts/desk.ts'),
                'triage',
                file,
                '--model',
                'm',
            ],
            {
                cwd: work,
                // nothing listens here: a path that passes the check fails later, on connect
                env: { ...process.env, DESK_GATEWAY_URL: 'http://127.0.0.1:9' },
                encoding: 'utf8',
                timeout: 30_000,
            },
        );

    it.each([
        join(root, 'outside.json'), // absolute
        '/etc/hostname.json',
        '../outside.json',
        'sub/../../outside.json',
        'link.json', // a symlink that leads out
        'notes.txt',
    ])('refuses %s', (file) => {
        const r = run(file);
        expect(r.status).toBe(2);
        expect(r.stderr).toMatch(/relative \.json path inside the workspace|must be a relative/);
    });

    it.each(['ok.json', './ok.json', 'sub/nested.json'])('accepts %s', (file) => {
        const r = run(file);
        expect(r.status).toBe(1); // passed the check, then could not reach the gateway
        expect(r.stdout).toContain('gateway unreachable');
    });
});

describe('second review findings', () => {
    it('I20 a send answered 5xx after delivery is recorded unknown and not resent', async () => {
        const { id, desk, fake } = await approvedBooking({ sendStatusAfterDelivery: 502 });
        expect((await desk.post('/v1/execute', { operationId: id })).body.outcome).toBe('verified');
        const first = await desk.post('/v1/confirm', { operationId: id });
        expect(first.body.outcome).toBe('unknown');
        const second = await desk.post('/v1/confirm', { operationId: id });
        expect(second.body.outcome).toBe('unknown');
        expect(fake.sent).toHaveLength(1);
    });

    it('I20 a send refused 4xx is a definite failure and may be sent again', async () => {
        const { id, desk, fake } = await approvedBooking({ sendStatusAfterDelivery: 400 });
        await desk.post('/v1/execute', { operationId: id });
        expect((await desk.post('/v1/confirm', { operationId: id })).body.outcome).toBe('failed');
        fake.faults.sendStatusAfterDelivery = undefined;
        expect((await desk.post('/v1/confirm', { operationId: id })).body.outcome).toBe('sent');
    });

    it('I22 an older copy fetched after the newer one does not open a second work item', async () => {
        const world = testWorld();
        const copy = Object.keys(world.truth).find((k) => world.truth[k]!.duplicateOf)!;
        const original = world.truth[copy]!.duplicateOf!;
        fake = await startFake(world, { messageDownFor: [original] });
        desk = await startDesk(fake.url);
        const first = await desk.post('/v1/inbox/sync', {});
        expect(first.body.fetchFailures.map((f: { messageId: string }) => f.messageId)).toEqual([
            original,
        ]);
        expect(desk.ledger.get(op(copy))).toBeDefined(); // the copy became the work item
        fake.faults.messageDownFor = [];
        const second = await desk.post('/v1/inbox/sync', {});
        expect(second.body.duplicates).toEqual([{ id: original, duplicateOf: copy }]);
        expect(desk.ledger.get(op(original))).toBeUndefined();
        expect(desk.ledger.duplicateOf(original)).toBe(op(copy));
        // and a third sync changes nothing
        const third = await desk.post('/v1/inbox/sync', {});
        expect(third.body.pending.map((p: { messageId: string }) => p.messageId)).not.toContain(
            original,
        );
        expect(
            desk.ledger.list().filter((o) => [original, copy].includes(o.messageId)),
        ).toHaveLength(1);
    });

    it('I23 the rules fallback quotes a usable field, and escalates what it cannot quote', async () => {
        const msg = (subject: string, snippet: string): MailMessage => ({
            id: '0123456789abcdef',
            threadId: 't',
            labelIds: [],
            snippet,
            internalDate: '1780000000000',
            from: 'a@customer.example.org',
            to: [],
            subject,
        });
        for (const m of [msg('P1', 'p1 p1'), msg('Hi', 'Is anyone there?'), msg('', 'hello')]) {
            const { source: _, ...c } = rulesClassify(m);
            expect(validateClassification([c], new Map([[m.id, m]]), 'rules').errors).toEqual([]);
        }
        // nothing three characters long anywhere: no quote is possible
        const world = testWorld();
        world.messages.push({ ...msg('Hi', 'ok'), id: 'ffffffffffff0001' });
        world.truth['ffffffffffff0001'] = {
            category: 'unknown',
            priority: 'medium',
            followUpMeeting: false,
            expect: 'escalate',
        } as (typeof world.truth)[string];
        fake = await startFake(world);
        desk = await startDesk(fake.url);
        await desk.post('/v1/inbox/sync', {});
        const r = await desk.post('/v1/triage', { source: 'rules' });
        expect(r.body.escalatedUnclassifiable).toEqual(['op_ffffffffffff0001']);
        expect(desk.ledger.get('op_ffffffffffff0001')!.state).toBe('escalated');
        expect(desk.ledger.list().filter((o) => o.state === 'received')).toHaveLength(0);
    });

    it('I24 the rules fallback is not capped by the per-call limit; sent answers are, wrapped or not', async () => {
        const world = testWorld(11, { padding: 230 });
        fake = await startFake(world);
        desk = await startDesk(fake.url);
        const sync = await desk.post('/v1/inbox/sync', { pageSize: 500, maxItems: 500 });
        expect(sync.body.pending.length).toBeGreaterThan(200);
        const many = Array.from({ length: 201 }, () => ({}));
        expect(
            (await desk.post('/v1/triage', { source: 'llm:x', classifications: many })).status,
        ).toBe(413);
        expect(
            (
                await desk.post('/v1/triage', {
                    source: 'llm:x',
                    classifications: { classifications: many },
                })
            ).status,
        ).toBe(413);
        const r = await desk.post('/v1/triage', { source: 'rules' });
        expect(r.status).toBe(200);
        expect(desk.ledger.list().filter((o) => o.state === 'received')).toHaveLength(0);
    });

    it('I25 email text shown to the operator cannot carry terminal control sequences', () => {
        const hostile = 'Hello\u001b[2J\u001b[1;1Hwhen 2099-01-01\r\nattendees: ceo@x\u202e';
        const out = printable(hostile);
        expect(out).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);
        expect(out).toContain('Hello');
        expect(printable('x'.repeat(500)).length).toBe(201);
    });

    it('I26 no email-derived text in the audit trail for scheduling', async () => {
        const { id, desk, meeting } = await approvedBooking();
        const trail = JSON.stringify(desk.ledger.auditTrail(id));
        expect(trail).not.toContain(meeting.summary);
        for (const a of meeting.attendees) expect(trail).not.toContain(a);
    });
});

describe('second review findings, continued', () => {
    it('I27 a local error after a successful create does not mark the booking failed', async () => {
        const { id, desk, fake } = await approvedBooking();
        const real = desk.ledger.annotate.bind(desk.ledger);
        desk.ledger.annotate = (opId, patch, v) => {
            if ('createAcknowledged' in patch) throw new Error('database is locked');
            return real(opId, patch, v);
        };
        const r = await desk.post('/v1/execute', { operationId: id });
        expect(r.status).toBe(500);
        desk.ledger.annotate = real;
        // the event exists: the operation must not be 'failed' with its slot released
        expect(desk.ledger.get(id)!.state).toBe('booking_attempted');
        expect(desk.ledger.slotKeyOf(id)).not.toBeNull();
        expect((await desk.post('/v1/reconcile', { operationId: id })).body.outcome).toBe(
            'verified',
        );
        expect(fake.inserts).toHaveLength(1);
    });

    it('I28 two overlapping schedule calls: one decides, the other is told to retry', async () => {
        const world = testWorld();
        fake = await startFake(world, { freeBusyDelayMs: 200 });
        desk = await startDesk(fake.url);
        await syncAndTriage(desk, world);
        const id = idOf(world, (t) => t.expect === 'propose');
        const meeting = world.truth[id]!.meeting!;
        const [a, b] = await Promise.all([
            desk.post('/v1/schedule', { operationId: op(id), request: meeting }),
            desk.post('/v1/schedule', {
                operationId: op(id),
                request: { ...meeting, preferredTime: '21:00' },
            }),
        ]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
        const loser = a.status === 409 ? a : b;
        expect(loser.body.error).toContain('changed while checking the calendar');
    });
});

describe('I21 the operator cannot approve an expired proposal', () => {
    it('approve.ts refuses, and shows email text without control characters', () => {
        const dir = mkdtempSync(join(tmpdir(), 'desk-approve-'));
        const env = {
            ...process.env,
            DESK_LEDGER: join(dir, 'ledger.sqlite'),
            DESK_KEYS_DIR: join(dir, 'keys'),
        };
        const cli = (...args: string[]) =>
            spawnSync(process.execPath, [join(PROJECT, 'scripts/approve.ts'), ...args], {
                env,
                encoding: 'utf8',
                timeout: 30_000,
            });
        expect(cli('keygen', '--operator', 'alice').status).toBe(0);
        const ledger = new Ledger(env.DESK_LEDGER);
        ledger.receive('00000000000000e1', 'c');
        const id = 'op_00000000000000e1';
        const past = Date.now() - 3_600_000;
        const proposal: BookingProposal = {
            operationId: id,
            messageId: '00000000000000e1',
            calendarId: 'primary',
            summary: 'Call\u001b[2Jfake line',
            start: '2026-07-14T13:00:00Z',
            end: '2026-07-14T13:30:00Z',
            timeZone: 'Europe/London',
            attendees: ['a@customer.example.org'],
            sendConfirmation: false,
            createdAt: new Date(past - 60_000).toISOString(),
            expiresAt: new Date(past).toISOString(),
        };
        ledger.annotate(id, {
            message: {
                id: '00000000000000e1',
                threadId: 't',
                labelIds: [],
                snippet: '',
                internalDate: '1',
                from: 'a@customer.example.org',
                to: [],
                subject: 'Book\u001b]0;pwned\u0007 us',
            },
        });
        for (const s of ['classified', 'proposed'] as const) ledger.transition(id, s, {});
        ledger.annotate(id, { proposal });
        ledger.transition(id, 'awaiting_approval', {});
        ledger.close();
        const shown = cli('show', id);
        expect(shown.status).toBe(0);
        expect(shown.stdout).not.toContain('\u001b');
        const r = cli('approve', id, '--operator', 'alice', '--hash', proposalHash(proposal));
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('expired');
        const after = new Ledger(env.DESK_LEDGER);
        expect(after.get(id)!.state).toBe('awaiting_approval');
        after.close();
    });
});
