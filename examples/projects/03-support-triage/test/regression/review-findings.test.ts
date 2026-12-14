// ---------------------------------------------------------------------------
// Regression tests for the findings of the first code review of this project
// (docs/INCIDENTS.md, I10-I19). Each test drives the real gateway, executor
// or desk client, not a re-implementation of the rule.
//
// The policy, date, triage-schema and slot-claim findings are covered next to
// their units: test/unit/time-policy, scheduling, triage and ledger.
// ---------------------------------------------------------------------------

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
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
