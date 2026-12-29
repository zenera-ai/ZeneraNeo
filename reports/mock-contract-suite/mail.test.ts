import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import { parse } from 'yaml';

const spec = parse(
    readFileSync(new URL('../../examples/mock-apis/specs/mail.yaml', import.meta.url), 'utf8'),
);
const schema =
    spec.paths['/users/{userId}/messages'].get.responses['200'].content['application/json'].schema;
const ajv = new Ajv({ strict: false, allErrors: true });
const validate = ajv.compile({ ...schema, components: spec.components });

test('listMessages matches the spec', async () => {
    const res = await fetch('http://localhost:8787/users/me/messages?maxResults=2');
    assert.equal(res.status, 200);
    assert.ok(validate(await res.json()), ajv.errorsText(validate.errors));
});

test('a broken response is rejected', () => {
    const broken = { resultSizeEstimate: 1, messages: [{ id: 'not-hex' }] };
    assert.equal(validate(broken), false);
});

test('after: keeps a message newer than the date', async () => {
    const base = 'http://localhost:8787/users/me/messages';
    const get = async (url: string) => (await fetch(url)).json();
    const { id } = (await get(base)).messages[0];
    const message = await get(`${base}/${id}`);
    assert.ok(Number(message.internalDate) > Date.UTC(2000, 0, 1));
    const found = await get(`${base}?q=after:2000/01/01`);
    assert.ok(
        found.messages?.some((m: { id: string }) => m.id === id),
        `after: dropped ${id}`,
    );
});

test('getMessage matches the spec', async () => {
    const base = 'http://localhost:8787/users/me/messages';
    const list = await (await fetch(base)).json();
    const res = await fetch(`${base}/${list.messages[0].id}`);
    assert.equal(res.status, 200);
    const body = spec.paths['/users/{userId}/messages/{id}'].get.responses['200'];
    const check = ajv.compile({
        ...body.content['application/json'].schema,
        components: spec.components,
    });
    assert.ok(check(await res.json()), ajv.errorsText(check.errors));
});
