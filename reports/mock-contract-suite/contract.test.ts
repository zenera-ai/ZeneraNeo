import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';

const BASE = 'http://localhost:8787';
const specs = ['mail.yaml', 'calendar.yaml'].map((file) =>
    parse(readFileSync(new URL(`../../examples/mock-apis/specs/${file}`, import.meta.url), 'utf8')),
);
const operations = new Map();
for (const spec of specs) {
    for (const [path, item] of Object.entries<any>(spec.paths)) {
        for (const [method, op] of Object.entries<any>(item)) {
            if (op.operationId)
                operations.set(op.operationId, { method, path, op, components: spec.components });
        }
    }
}

const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);

function validator(id: string) {
    const { op, components } = operations.get(id);
    const schema = op.responses['200'].content['application/json'].schema;
    return ajv.compile({ ...schema, components });
}

async function call(id: string, params: Record<string, string> = {}, body?: object) {
    const { method, path } = operations.get(id);
    const url =
        BASE +
        path.replace(/\{(\w+)\}/g, (_: string, name: string) => encodeURIComponent(params[name]));
    const res = await fetch(url, {
        method: method.toUpperCase(),
        headers: body ? { 'content-type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
    });
    const json: any = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    const validate = validator(id);
    assert.ok(validate(json), ajv.errorsText(validate.errors));
    return json;
}

const user = { userId: 'me' };
const calendar = { calendarId: 'primary' };
const start = '2027-01-05T09:00:00Z';
const end = '2027-01-05T10:00:00Z';

const cases: Record<string, () => Promise<unknown>> = {
    listMessages: () => call('listMessages', user),
    getMessage: async () => {
        const { messages } = await call('listMessages', user);
        assert.ok(messages?.length, 'no message to fetch');
        return call('getMessage', { ...user, id: messages[0].id });
    },
    listLabels: () => call('listLabels', user),
    listThreads: () => call('listThreads', user),
    listEvents: () => call('listEvents', calendar),
    getEvent: async () => {
        const { items } = await call('listEvents', calendar);
        assert.ok(items.length, 'no event to fetch');
        return call('getEvent', { ...calendar, eventId: items[0].id });
    },
    queryFreeBusy: () =>
        call('queryFreeBusy', {}, { timeMin: start, timeMax: end, items: [{ id: 'primary' }] }),
    // Writes run last because they change the mock's state.
    sendMessage: () =>
        call('sendMessage', user, {
            to: ['qa@example.com'],
            subject: 'Contract test',
            body: 'Hello',
        }),
    insertEvent: () =>
        call('insertEvent', calendar, {
            summary: 'Contract test',
            start: { dateTime: start },
            end: { dateTime: end },
        }),
};

test('every operation in the specs has a case', () => {
    assert.deepEqual(Object.keys(cases).sort(), [...operations.keys()].sort());
});

test('a broken response is rejected', () => {
    const broken = { resultSizeEstimate: 1, messages: [{ id: 'not-hex' }] };
    assert.equal(validator('listMessages')(broken), false);
});

for (const [id, run] of Object.entries(cases)) {
    test(`${id} matches the spec`, run);
}
