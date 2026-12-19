import { Cache as Store } from '@zenera/cli/lib';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Bindings } from '../src/bindings.ts';
import { Box } from '../src/box.ts';
import { Cache, GYM_KIND } from '../src/cache.ts';
import { Catalog } from '../src/catalog.ts';
import { Router } from '../src/router.ts';
import { listen, type Listening } from '../src/server.ts';
import { loadSpec } from '../src/spec.ts';
import { WorldStore } from '../src/store.ts';
import { World } from '../src/synth.ts';
import { Checks } from '../src/validate.ts';
import { here, knowing, say, scripted } from './helpers.ts';

const CALENDAR_SPEC = join(here, '../../../examples/mock-apis/specs/calendar.yaml');

const MEETING_BODY = {
    summary: 'Q4 Launch Readiness',
    start: { dateTime: '2026-12-20T14:00:00+01:00', timeZone: 'Europe/Berlin' },
    end: { dateTime: '2026-12-20T14:45:00+01:00', timeZone: 'Europe/Berlin' },
    attendees: [
        { email: 'sarah.chen@northwind.io', responseStatus: 'needsAction' },
        { email: 'marcus.vance@northwind.io', responseStatus: 'needsAction' },
    ],
};

/** Stateless mock handler: returns a schema-valid confirmed Event without saving to WorldStore. */
const INSERT_STATELESS = `
export default async function handle(req: any) {
    const now = '2026-12-19T09:00:00Z';
    return {
        id: 'evt99001',
        status: 'confirmed',
        summary: req.body.summary,
        start: req.body.start,
        end: req.body.end,
        organizer: { email: 'alex.rivera@northwind.io', displayName: 'Alex Rivera' },
        attendees: req.body.attendees ?? [],
        created: now,
        updated: now,
    };
}`;

/** Stateful handler: writes to the calendar-keyed collection and returns the created Event. */
const INSERT_STATEFUL = `
export default async function handle(req: any, ctx: any) {
    const now = '2026-12-19T09:00:00Z';
    const event = {
        id: 'evt12345',
        status: 'confirmed',
        summary: req.body.summary,
        start: req.body.start,
        end: req.body.end,
        organizer: { email: 'alex.rivera@northwind.io', displayName: 'Alex Rivera' },
        attendees: req.body.attendees ?? [],
        created: now,
        updated: now,
    };
    ctx.db.collection('events:' + req.pathParams.calendarId).put(event.id, event);
    return event;
}`;

const GET_EVENT = `
export default async function handle(req: any, ctx: any) {
    const found = ctx.db.collection('events:' + req.pathParams.calendarId).get(req.pathParams.eventId);
    if (!found) {
        return ctx.fail(404, { error: 'event not found' });
    }
    return found;
}`;

const LIST_EVENTS = `
export default async function handle(req: any, ctx: any) {
    const items = ctx.db.collection('events:' + req.pathParams.calendarId).all();
    return { items, timeZone: 'Europe/Berlin' };
}`;

interface CalendarEnv {
    base: string;
    requestsDir: string;
    log: string[];
    close: () => Promise<void>;
}

async function startCalendar(handlers: Record<string, string>): Promise<CalendarEnv> {
    const root = mkdtempSync(join(tmpdir(), 'gym-booking-'));
    const operations = await loadSpec(CALENDAR_SPEC);
    const catalog = await Catalog.open([CALENDAR_SPEC]);
    const checks = new Checks();
    const store = new WorldStore(join(root, 'world.sqlite'));
    const bindings = new Bindings(Object.keys(catalog.types), { cacheDir: join(root, 'store') });
    const model = scripted({ world: () => say('done') });
    const world = new World({ model, knowledge: knowing(), catalog, bindings, store });
    const box = new Box({
        root,
        db: store.path,
        timeout: 10,
        synthesize: world.synthesize,
        bindings: () => bindings.all(),
    });
    const cache = new Cache({
        box,
        checks,
        model,
        catalog,
        world,
        bindings,
        operations,
        cacheDir: join(root, 'store'),
        attempts: 1,
    });
    const kv = new Store(GYM_KIND, { dir: join(root, 'store') });
    for (const o of operations) {
        if (handlers[o.operationId]) {
            kv.put(o.key, { source: handlers[o.operationId], meta: { model: 'stub' } });
        }
    }
    const log: string[] = [];
    const requestsDir = join(root, 'requests');
    const live: Listening = await listen(
        {
            router: new Router(operations),
            checks,
            box,
            cache,
            seed: 7,
            requestsDir,
            onRequest: (line) => log.push(line),
        },
        '127.0.0.1',
        0,
    );
    return {
        base: `http://127.0.0.1:${live.port}`,
        requestsDir,
        log,
        close: async () => {
            await live.close();
            await box.dispose();
            world.close();
            store.close();
            rmSync(root, { recursive: true, force: true });
        },
    };
}

interface BookingReceipt {
    booked: boolean;
    reason?: string;
    postRequestId: string | null;
    verifyRequestId?: string | null;
    eventId?: string;
}

/** Agent booking wrapper that enforces read-after-write verification before claiming success. */
async function bookWithReadback(
    base: string,
    calendarId: string,
    payload: typeof MEETING_BODY,
): Promise<BookingReceipt> {
    const postRes = await fetch(`${base}/calendars/${encodeURIComponent(calendarId)}/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
    });
    const postRequestId = postRes.headers.get('x-gym-request-id');
    if (!postRes.ok) {
        return { booked: false, reason: `POST returned ${postRes.status}`, postRequestId };
    }
    const created = (await postRes.json()) as { id?: string; summary?: string };
    if (!created.id) {
        return { booked: false, reason: 'POST returned no event id', postRequestId };
    }
    const verifyRes = await fetch(
        `${base}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(created.id)}`,
    );
    const verifyRequestId = verifyRes.headers.get('x-gym-request-id');
    if (!verifyRes.ok) {
        return {
            booked: false,
            reason: `read-after-write failed (${verifyRes.status})`,
            postRequestId,
            verifyRequestId,
            eventId: created.id,
        };
    }
    const readback = (await verifyRes.json()) as { id?: string; summary?: string };
    const matched = readback.id === created.id && readback.summary === payload.summary;
    return {
        booked: matched,
        reason: matched ? undefined : 'readback fields did not match',
        postRequestId,
        verifyRequestId,
        eventId: created.id,
    };
}

describe('a booking the agent reported but the calendar does not show', () => {
    let env: CalendarEnv | undefined;
    afterEach(async () => {
        await env?.close();
        env = undefined;
    });

    it('reproduces a stateless 200 OK that leaves the calendar empty and correlates via x-gym-request-id', async () => {
        env = await startCalendar({
            insertEvent: INSERT_STATELESS,
            getEvent: GET_EVENT,
            listEvents: LIST_EVENTS,
        });

        // A naive agent trusts POST 200 OK and reports "booked".
        const post = await fetch(`${env.base}/calendars/primary/events`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(MEETING_BODY),
        });
        expect(post.status).toBe(200);
        const reqId = post.headers.get('x-gym-request-id');
        expect(reqId).toMatch(/^[a-f0-9-]{8}$/);
        expect(post.headers.get('x-gym-operation')).toBe('insertEvent');
        const created = (await post.json()) as { id: string; status: string };
        expect(created.status).toBe('confirmed');

        // Customer checks primary calendar: the meeting is absent.
        const list = await (await fetch(`${env.base}/calendars/primary/events`)).json();
        expect(list.items).toEqual([]);
        const get = await fetch(`${env.base}/calendars/primary/events/${created.id}`);
        expect(get.status).toBe(404);

        // Forensic check: x-gym-request-id matches the server-side markdown dump.
        const dumps = readdirSync(env.requestsDir).map((f) =>
            readFileSync(join(env!.requestsDir, f), 'utf8'),
        );
        expect(
            dumps.some(
                (md) => md.includes(`- **Request ID**: \`${reqId}\``) && md.includes('insertEvent'),
            ),
        ).toBe(true);
        expect(readdirSync(env.requestsDir).some((f) => f.endsWith(`-${reqId}.md`))).toBe(true);
        expect(env.log.some((line) => line.includes(reqId!))).toBe(true);

        // Verified booking helper refuses to claim "booked" when read-after-write returns 404.
        const receipt = await bookWithReadback(env.base, 'primary', MEETING_BODY);
        expect(receipt.booked).toBe(false);
        expect(receipt.reason).toContain('read-after-write failed (404)');
        expect(receipt.postRequestId).toBeTruthy();
        expect(receipt.verifyRequestId).toBeTruthy();
    });

    it('reproduces a calendarId mismatch (written to email, checked on primary) and proves it from dumps', async () => {
        env = await startCalendar({
            insertEvent: INSERT_STATEFUL,
            getEvent: GET_EVENT,
            listEvents: LIST_EVENTS,
        });

        // Agent books on alex.rivera@northwind.io instead of primary.
        const receipt = await bookWithReadback(env.base, 'alex.rivera@northwind.io', MEETING_BODY);
        expect(receipt.booked).toBe(true);
        expect(receipt.eventId).toBe('evt12345');

        // Customer looks at primary calendar and sees nothing.
        const primary = await (await fetch(`${env.base}/calendars/primary/events`)).json();
        expect(primary.items).toEqual([]);

        // Server dump linked by x-gym-request-id proves the exact calendarId received.
        const dump = readdirSync(env.requestsDir)
            .map((f) => readFileSync(join(env!.requestsDir, f), 'utf8'))
            .find((md) => md.includes(`\`${receipt.postRequestId}\``));
        expect(dump).toBeDefined();
        expect(dump).toContain('"calendarId": "alex.rivera@northwind.io"');
    });

    it('emits x-gym-request-id even on unmatched 404 routes so failed calls stay traceable', async () => {
        env = await startCalendar({
            insertEvent: INSERT_STATEFUL,
            getEvent: GET_EVENT,
            listEvents: LIST_EVENTS,
        });

        const wrongPath = await fetch(`${env.base}/calendars/primary/event`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(MEETING_BODY),
        });
        expect(wrongPath.status).toBe(404);
        const id = wrongPath.headers.get('x-gym-request-id');
        expect(id).toMatch(/^[a-f0-9-]{8}$/);
        // No dump for an unmatched route, so the log line is the only server-side trace.
        expect(existsSync(env.requestsDir) ? readdirSync(env.requestsDir) : []).toEqual([]);
        expect(env.log.some((line) => line.includes(id!) && line.includes('NOT_FOUND'))).toBe(true);
    });
});
