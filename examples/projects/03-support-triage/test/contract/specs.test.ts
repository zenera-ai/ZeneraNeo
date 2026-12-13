// ---------------------------------------------------------------------------
// API contract tests: our clients against the OpenAPI specs Gym serves
//
// - every operation the clients call exists, with the method they use
// - every field a parser insists on is one the spec makes required, and the
//   id patterns match: a server that keeps the contract is never refused
// - the synthetic world is itself valid against the specs, so tests built on
//   it do not depend on data a real server could never return
// - responses that break the contract are refused as `malformed`
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildWorld } from '../../gym/world.ts';
import { parseEvent } from '../../src/calendar.ts';
import { ApiError } from '../../src/http.ts';
import { parseListPage, parseMessage } from '../../src/mail.ts';
import { PROJECT } from '../../src/runtime.ts';

type Doc = {
    paths: Record<string, Record<string, { operationId: string }>>;
    components: { schemas: Record<string, any> };
};
const load = (name: string): Doc =>
    parse(readFileSync(join(PROJECT, '../../mock-apis/specs', `${name}.yaml`), 'utf8')) as Doc;
const mail = load('mail');
const calendar = load('calendar');

function operation(doc: Doc, id: string): { path: string; method: string } {
    for (const [path, methods] of Object.entries(doc.paths)) {
        for (const [method, op] of Object.entries(methods)) {
            if (op?.operationId === id) return { path, method };
        }
    }
    throw new Error(`operation ${id} is not in the spec`);
}

const validator = (doc: Doc, name: string) => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    ajv.addSchema({ ...doc, $id: 'spec' } as object);
    return ajv.getSchema(`spec#/components/schemas/${name}`)!;
};

describe('operations the clients call', () => {
    it.each([
        [mail, 'listMessages', 'get', '/users/{userId}/messages'],
        [mail, 'getMessage', 'get', '/users/{userId}/messages/{id}'],
        [mail, 'sendMessage', 'post', '/users/{userId}/messages/send'],
        [calendar, 'listEvents', 'get', '/calendars/{calendarId}/events'],
        [calendar, 'insertEvent', 'post', '/calendars/{calendarId}/events'],
        [calendar, 'getEvent', 'get', '/calendars/{calendarId}/events/{eventId}'],
        [calendar, 'queryFreeBusy', 'post', '/freeBusy'],
    ] as const)('%#: %s is %s %s', (doc, id, method, path) => {
        expect(operation(doc, id)).toEqual({ path, method });
    });

    it('the client sources use exactly these paths', () => {
        const src =
            readFileSync(join(PROJECT, 'src/mail.ts'), 'utf8') +
            readFileSync(join(PROJECT, 'src/calendar.ts'), 'utf8');
        for (const p of [...src.matchAll(/'(\/(users|calendars|freeBusy)[^']*)'/g)].map(
            (m) => m[1]!,
        )) {
            const known = [...Object.keys(mail.paths), ...Object.keys(calendar.paths)];
            expect(known).toContain(p);
        }
    });

    it('insertEvent has no idempotency key: duplicates are our problem (see docs/GYM-STATE-FINDINGS.md)', () => {
        const op = calendar.paths['/calendars/{calendarId}/events']!.post as unknown as {
            parameters?: { name: string }[];
        };
        const names = (op.parameters ?? []).map((p) => p.name.toLowerCase());
        expect(names.some((n) => n.includes('idempot') || n === 'requestid')).toBe(false);
    });
});

describe('parsers ask no more than the spec guarantees', () => {
    it('Message: fields parseMessage insists on are required by the spec', () => {
        const required: string[] = mail.components.schemas.Message.required;
        for (const f of ['id', 'threadId', 'snippet', 'internalDate', 'from', 'subject', 'to']) {
            expect(required).toContain(f);
        }
        expect(mail.components.schemas.Message.properties.id.pattern).toBe('^[0-9a-f]{16}$');
        expect(mail.components.schemas.Message.properties.internalDate.pattern).toBe('^[0-9]{13}$');
    });

    it('Event: fields parseEvent insists on are required by the spec', () => {
        const required: string[] = calendar.components.schemas.Event.required;
        for (const f of ['id', 'summary', 'start', 'end']) expect(required).toContain(f);
        expect(calendar.components.schemas.Event.properties.id.pattern).toBe('^[a-v0-9]{5,1024}$');
    });
});

describe('the synthetic world keeps the contract', () => {
    const world = buildWorld({ seed: 3, now: Date.parse('2026-07-08T10:00:00Z'), duplicate: true });
    const isMessage = validator(mail, 'Message');
    const isEvent = validator(calendar, 'Event');

    it.each(world.messages.map((m) => [m.subject, m] as const))('message %s', (_, m) => {
        expect(isMessage(m), JSON.stringify(isMessage.errors)).toBe(true);
        expect(() => parseMessage(m)).not.toThrow();
    });

    it.each(world.events.map((e) => [e.summary, e] as const))('event %s', (_, e) => {
        expect(isEvent(e), JSON.stringify(isEvent.errors)).toBe(true);
        expect(() => parseEvent(e)).not.toThrow();
    });
});

describe('responses that break the contract are refused as malformed (S25)', () => {
    const world = buildWorld({ seed: 3, now: Date.parse('2026-07-08T10:00:00Z') });
    const m = world.messages[0]!;
    const e = world.events[0]!;
    const malformed = (fn: () => unknown) => {
        try {
            fn();
        } catch (err) {
            expect(err).toBeInstanceOf(ApiError);
            expect((err as ApiError).kind).toBe('malformed');
            return;
        }
        throw new Error('accepted a malformed response');
    };

    it.each(['id', 'threadId', 'snippet', 'internalDate', 'from', 'subject', 'to'])(
        'message without %s',
        (f) => {
            const { [f as keyof typeof m]: _, ...rest } = m;
            malformed(() => parseMessage(rest));
        },
    );

    it.each([
        ['an id that is not 16 hex digits', { id: '../../etc/passwd' }],
        ['internalDate as ISO text', { internalDate: '2026-07-08T10:00:00Z' }],
        ['to as a string', { to: 'a@b.example' }],
    ])('message with %s', (_, patch) => malformed(() => parseMessage({ ...m, ...patch })));

    it.each([
        ['not an object', 'html error page'],
        ['messages not a list', { messages: {} }],
        ['a reference without id', { messages: [{}] }],
        ['an empty page token', { messages: [], nextPageToken: '' }],
    ])('list page: %s', (_, raw) => malformed(() => parseListPage(raw)));

    it.each([
        ['an id outside the pattern', { id: 'XYZ' }],
        ['no summary', { summary: undefined }],
        ['a start without offset', { start: { dateTime: '2026-07-14T14:00:00' } }],
        ['an all-day event (no dateTime)', { start: { date: '2026-07-14' } }],
    ])('event with %s', (_, patch) => malformed(() => parseEvent({ ...e, ...patch })));

    it('an empty inbox page is valid, not an error (S07)', () => {
        expect(parseListPage({ resultSizeEstimate: 0 })).toEqual({
            ids: [],
            next: undefined,
            estimate: 0,
        });
    });
});
