import { test } from 'node:test';
import assert from 'node:assert/strict';

const BASE = 'http://localhost:8787/users/me/messages';
const get = async (url: string) => (await fetch(url)).json() as Promise<any>;

test('after: keeps a message newer than the date', async () => {
    const { id } = (await get(BASE)).messages[0];
    const message = await get(`${BASE}/${id}`);
    assert.ok(Number(message.internalDate) > Date.UTC(2000, 0, 1));
    const found = await get(`${BASE}?q=after:2000/01/01`);
    assert.ok(
        found.messages?.some((m: { id: string }) => m.id === id),
        `after: dropped ${id}`,
    );
});
