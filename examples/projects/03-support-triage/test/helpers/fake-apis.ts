// An in-process mail + calendar API with fault injection, for integration
// tests that need failures Gym will not produce on demand. It speaks the same
// paths and shapes as examples/mock-apis/specs. The Gym end-to-end tests
// (test/e2e) cover the real mock; this covers what goes wrong.

import { createServer, type Server } from 'node:http';
import type { GymEvent, World } from '../../gym/world.ts';
import type { MailMessage } from '../../src/types.ts';

export interface Faults {
    /** delay (ms) before answering insertEvent; set above the client timeout to simulate a timeout */
    insertDelayMs?: number;
    /** whether a delayed insert still stores the event (the ambiguous case) */
    insertStoresAnyway?: boolean;
    /** answer insertEvent 200 but do not store anything */
    insertPhantom?: boolean;
    /** store the event with a different start than asked */
    insertWrongStart?: boolean;
    /** insertEvent answers with this status and no body change */
    insertStatus?: number;
    /** insertEvent answers 200 with a non-JSON body (after storing) */
    insertMalformed?: boolean;
    /** getEvent answers 501 (as Gym does for this spec) */
    getEvent501?: boolean;
    /** listMessages always hands back the same nextPageToken */
    repeatToken?: boolean;
    /** listMessages answers 503 */
    mailDown?: boolean;
    /** freeBusy answers a body without calendars */
    freeBusyMalformed?: boolean;
    /** freeBusy delay (ms) */
    freeBusyDelayMs?: number;
    /** getMessage answers a body missing `from` */
    messageMissingField?: boolean;
    /** sendMessage delay (ms) */
    sendDelayMs?: number;
    /** sendMessage delivers the email, then answers with this status (a proxy's 502, say) */
    sendStatusAfterDelivery?: number;
    /** getMessage answers 503 for these message ids */
    messageDownFor?: string[];
    /** listMessages ends early: no nextPageToken after this many pages (Gym's paging cut) */
    truncateAfterPages?: number;
    /** listEvents answers 503 */
    eventsDown?: boolean;
    /** listEvents answers its items with this value as nextPageToken (any JSON value) */
    eventsNextPageToken?: unknown;
}

export interface Fake {
    url: string;
    faults: Faults;
    events: GymEvent[];
    messages: MailMessage[];
    sent: unknown[];
    inserts: unknown[];
    requests: string[];
    close(): Promise<void>;
}

let counter = 0;
const eventId = (): string =>
    `fake${(++counter).toString(32).padStart(8, '0')}`.replace(/[w-z]/g, 'a');

export async function startFake(
    world: Pick<World, 'messages' | 'events' | 'owner'>,
    faults: Faults = {},
): Promise<Fake> {
    const fake: Omit<Fake, 'url' | 'close'> = {
        faults,
        events: structuredClone(world.events),
        messages: structuredClone(world.messages),
        sent: [],
        inserts: [],
        requests: [],
    };
    const server: Server = createServer((req, res) => {
        void (async () => {
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(c as Buffer);
            const raw = Buffer.concat(chunks).toString('utf8');
            const body = raw ? JSON.parse(raw) : undefined;
            const url = new URL(req.url ?? '/', 'http://fake');
            const p = url.pathname;
            fake.requests.push(`${req.method} ${p}${url.search}`);
            const json = (status: number, value: unknown) => {
                res.writeHead(status, { 'content-type': 'application/json' });
                res.end(JSON.stringify(value));
            };
            const f = fake.faults;
            let m: RegExpExecArray | null;

            if (req.method === 'GET' && /^\/users\/[^/]+\/messages$/.test(p)) {
                if (f.mailDown) return json(503, { error: 'down' });
                const size = Number(url.searchParams.get('maxResults') ?? 100);
                const offset = Number(url.searchParams.get('pageToken')?.replace('p', '') || 0);
                const all = [...fake.messages].sort(
                    (a, b) => Number(b.internalDate) - Number(a.internalDate),
                );
                const items = all.slice(offset, offset + size);
                const pageNo = Math.floor(offset / size) + 1;
                const more =
                    offset + size < all.length &&
                    !(f.truncateAfterPages && pageNo >= f.truncateAfterPages);
                return json(200, {
                    messages: items.map((x) => ({ id: x.id, threadId: x.threadId })),
                    ...(more ? { nextPageToken: f.repeatToken ? 'p0' : `p${offset + size}` } : {}),
                    resultSizeEstimate: all.length,
                });
            }
            if (req.method === 'GET' && (m = /^\/users\/[^/]+\/messages\/([^/]+)$/.exec(p))) {
                if (f.messageDownFor?.includes(m[1]!)) return json(503, { error: 'down' });
                const msg = fake.messages.find((x) => x.id === m![1]);
                if (!msg) return json(404, { error: 'not found' });
                if (f.messageMissingField) {
                    const { from: _from, ...rest } = msg;
                    return json(200, rest);
                }
                return json(200, msg);
            }
            if (req.method === 'POST' && /^\/users\/[^/]+\/messages\/send$/.test(p)) {
                if (f.sendDelayMs) await new Promise((r) => setTimeout(r, f.sendDelayMs));
                fake.sent.push(body);
                const id = (fake.sent.length + 0xabc000).toString(16).padStart(16, '0');
                const sent: MailMessage = {
                    id,
                    threadId: id,
                    labelIds: ['SENT'],
                    snippet: String(body.body).slice(0, 200),
                    internalDate: String(Date.now()),
                    from: world.owner.email,
                    to: body.to,
                    subject: body.subject,
                };
                fake.messages.push(sent);
                if (f.sendStatusAfterDelivery)
                    return json(f.sendStatusAfterDelivery, { error: 'injected' });
                return json(200, sent);
            }
            if (req.method === 'POST' && p === '/freeBusy') {
                if (f.freeBusyDelayMs) await new Promise((r) => setTimeout(r, f.freeBusyDelayMs));
                if (f.freeBusyMalformed) return json(200, { timeMin: body.timeMin });
                const min = Date.parse(body.timeMin);
                const max = Date.parse(body.timeMax);
                const calendars: Record<string, { busy: { start: string; end: string }[] }> = {};
                for (const { id } of body.items) {
                    calendars[id] = {
                        busy: fake.events
                            .filter(
                                (e) => id === 'primary' || e.attendees?.some((a) => a.email === id),
                            )
                            .filter(
                                (e) =>
                                    Date.parse(e.end.dateTime) > min &&
                                    Date.parse(e.start.dateTime) < max,
                            )
                            .map((e) => ({ start: e.start.dateTime, end: e.end.dateTime })),
                    };
                }
                return json(200, { timeMin: body.timeMin, timeMax: body.timeMax, calendars });
            }
            if (req.method === 'GET' && /^\/calendars\/[^/]+\/events$/.test(p)) {
                if (f.eventsDown) return json(503, { error: 'down' });
                const min = Date.parse(url.searchParams.get('timeMin') ?? '1970-01-01T00:00:00Z');
                const max = Date.parse(url.searchParams.get('timeMax') ?? '2999-01-01T00:00:00Z');
                const q = (url.searchParams.get('q') ?? '').toLowerCase();
                const items = fake.events.filter(
                    (e) =>
                        Date.parse(e.end.dateTime) > min &&
                        Date.parse(e.start.dateTime) < max &&
                        (!q || `${e.summary} ${e.description ?? ''}`.toLowerCase().includes(q)),
                );
                return json(200, {
                    items,
                    timeZone: world.owner.timeZone,
                    ...('eventsNextPageToken' in f ? { nextPageToken: f.eventsNextPageToken } : {}),
                });
            }
            if (req.method === 'POST' && /^\/calendars\/[^/]+\/events$/.test(p)) {
                fake.inserts.push(body);
                const store = (): GymEvent => {
                    const now = new Date().toISOString();
                    const ev: GymEvent = {
                        id: eventId(),
                        status: 'confirmed',
                        summary: body.summary,
                        description: body.description,
                        start: f.insertWrongStart
                            ? {
                                  ...body.start,
                                  dateTime: new Date(
                                      Date.parse(body.start.dateTime) + 3_600_000,
                                  ).toISOString(),
                              }
                            : body.start,
                        end: body.end,
                        organizer: { email: world.owner.email },
                        attendees: body.attendees,
                        created: now,
                        updated: now,
                    };
                    if (!f.insertPhantom) fake.events.push(ev);
                    return ev;
                };
                if (f.insertStatus) return json(f.insertStatus, { error: 'injected' });
                if (f.insertDelayMs) {
                    if (f.insertStoresAnyway) store();
                    await new Promise((r) => setTimeout(r, f.insertDelayMs));
                    return json(200, {});
                }
                const ev = store();
                if (f.insertMalformed) {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    return res.end('{"id": ');
                }
                return json(200, ev);
            }
            if (req.method === 'GET' && (m = /^\/calendars\/[^/]+\/events\/([^/]+)$/.exec(p))) {
                if (f.getEvent501) return json(501, { error: 'no handler for getEvent' });
                const ev = fake.events.find((e) => e.id === m![1]);
                return ev ? json(200, ev) : json(404, { error: 'not found' });
            }
            json(404, { error: `no route ${req.method} ${p}` });
        })().catch((err: unknown) => {
            res.writeHead(500);
            res.end(String(err));
        });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return {
        ...fake,
        url: `http://127.0.0.1:${port}`,
        close: () =>
            new Promise((r) => {
                server.closeAllConnections();
                server.close(() => r());
            }),
    } as Fake;
}
