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
