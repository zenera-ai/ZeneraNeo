import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cutLoop, PaginationLimiter, pagingSeen, tokenOf, type Paging } from '../src/paging.ts';
import { loadSpec, type Operation } from '../src/spec.ts';

const here = dirname(fileURLToPath(import.meta.url));

const load = async (name: string): Promise<Map<string, Operation>> => {
    const ops = await loadSpec(join(here, 'specs', `${name}.yaml`));
    return new Map(ops.map((o) => [o.operationId, o]));
};

describe('recognising a paged operation', () => {
    it('finds the cursor, the size, the token and the items', async () => {
        const op = (await load('paged')).get('listMachines')!;
        expect(op.paging).toEqual({
            style: 'cursor',
            param: 'cursor',
            size: 'page_size',
            next: 'cursor',
            nextNullable: true,
            nextRequired: false,
            more: 'has_more',
            items: 'results',
        });
    });

    it('reads an offset style, and camelCase, as the same thing', async () => {
        const op = (await load('paged')).get('listEvents')!;
        expect(op.paging?.style).toBe('offset');
        expect(op.paging?.param).toBe('offset');
        expect(op.paging?.size).toBe('limit');
        expect(op.paging?.next).toBe('next_offset');
        expect(op.paging?.more).toBe('hasMore');
        expect(op.paging?.items).toBe('data');
    });

    it('finds the cursor when declared in the request body', async () => {
        const op = (await load('paged')).get('collectAuditLogs')!;
        expect(op.paging).toEqual({
            style: 'cursor',
            param: 'cursor',
            paramIn: 'body',
            size: 'page_size',
            next: 'cursor',
            nextNullable: true,
            nextRequired: false,
            more: 'has_more',
            items: 'results',
        });
    });

    // A cap on how much comes back is not an invitation to come back.
    it('does not call a bare `limit` pagination', async () => {
        const op = (await load('paged')).get('listTags')!;
        expect(op.paging).toBeUndefined();
    });

    it('leaves an operation with no query controls alone', async () => {
        const op = (await load('petstore')).get('getUserById')!;
        expect(op.paging).toBeUndefined();
    });

    // The parameter is missing from the document, so nothing static can see it.
    it('says nothing about an operation whose paging parameter is undeclared', async () => {
        const op = (await load('paged')).get('listAlarms')!;
        expect(op.paging).toBeUndefined();
    });

    // Pinned, so a change to what goes into a key is a decision rather than an
    // accident: every pin moving means every cached handler is rebuilt.
    it('pins the cache keys for CONTRACT_VERSION = 4', async () => {
        const ops = await load('petstore');
        expect(ops.get('getUserById')!.key).toBe('3a108d9dbb5e7c1b');
        expect(ops.get('createUser')!.key).toBe('0e659fe12f76bcf4');
        expect((await load('paged')).get('listTags')!.key).toBe('f7b26c53bc752f82');
    });
});

describe('cutting a looping token', () => {
    const paging: Paging = {
        style: 'cursor',
        param: 'cursor',
        next: 'cursor',
        nextNullable: true,
        nextRequired: false,
        more: 'has_more',
        items: 'results',
    };

    it('reads the token out of a nested envelope', () => {
        expect(tokenOf({ page: { cursor: 'abc' } }, paging)).toBe('abc');
        expect(tokenOf({ page: { cursor: null } }, paging)).toBeUndefined();
        expect(tokenOf({ page: {} }, paging)).toBeUndefined();
    });

    it('nulls a token that came straight back, and says the pages ended', () => {
        const body = { results: [], cursor: '8fde793b', has_more: true };
        expect(cutLoop(body, paging, '8fde793b')).toBe(true);
        expect(body).toEqual({ results: [], cursor: null, has_more: false });
    });

    it('leaves a token that advanced alone', () => {
        const body = { results: [], cursor: 'page-2', has_more: true };
        expect(cutLoop(body, paging, 'page-1')).toBe(false);
        expect(body.cursor).toBe('page-2');
    });

    it('drops an optional token that cannot be nulled', () => {
        const optional: Paging = { ...paging, nextNullable: false };
        const body: Record<string, unknown> = { results: [], cursor: 'x' };
        expect(cutLoop(body, optional, 'x')).toBe(true);
        expect('cursor' in body).toBe(false);
    });

    // Nothing re-validates a handler's output on the way out, so a required
    // non-nullable property is left as it is: a hang is better than a lie.
    it('will not break the schema to break the loop', async () => {
        const op = (await load('paged')).get('listEvents')!;
        const body = { data: [], next_offset: 40 };
        expect(cutLoop(body, op.paging!, '40')).toBe(false);
        expect(body.next_offset).toBe(40);
    });
});

describe('paging the document never declared', () => {
    const query = (search: string): URLSearchParams => new URLSearchParams(search);

    it('takes the parameter from the request when the document has none', async () => {
        const op = (await load('paged')).get('listAlarms')!;
        expect(pagingSeen(op.params, op.success.schema, query('cursor=eyJwIjoyfQ=='))).toEqual({
            style: 'cursor',
            param: 'cursor',
            size: undefined,
            next: 'cursor',
            nextNullable: true,
            nextRequired: false,
            more: undefined,
            items: 'results',
        });
    });

    it('detects paging when cursor is sent in the request body', async () => {
        const op = (await load('paged')).get('listAlarms')!;
        expect(
            pagingSeen(op.params, op.success.schema, query(''), { cursor: 'eyJwIjoyfQ==' }),
        ).toEqual({
            style: 'cursor',
            param: 'cursor',
            paramIn: 'body',
            size: undefined,
            next: 'cursor',
            nextNullable: true,
            nextRequired: false,
            more: undefined,
            items: 'results',
        });
    });

    it('asks nothing of a request that carries no extra parameter', async () => {
        const op = (await load('paged')).get('listAlarms')!;
        expect(pagingSeen(op.params, op.success.schema, query(''))).toBeUndefined();
    });

    // The word has to mean paging in the response too, or every stray query
    // parameter with a familiar name becomes a page turn.
    it('does not invent paging out of an unrelated parameter', async () => {
        const op = (await load('paged')).get('listTags')!;
        expect(pagingSeen(op.params, op.success.schema, query('cursor=abc'))).toBeUndefined();
    });
});

describe('PaginationLimiter', () => {
    const paging: Paging = {
        style: 'cursor',
        param: 'cursor',
        next: 'cursor',
        nextNullable: true,
        nextRequired: false,
        more: 'has_more',
        items: 'results',
    };

    it('cuts a 1-page stream immediately on the first page', () => {
        const limiter = new PaginationLimiter(1);
        const body = { results: ['a'], cursor: 'token-2', has_more: true };
        const result = limiter.process('op1', 'client1', undefined, body, paging);
        expect(result).toEqual({ cut: true, reason: 'cut pagination at max pages (1)' });
        expect(body.cursor).toBeNull();
        expect(body.has_more).toBe(false);
    });

    it('allows pages until maxPages is reached, then terminates', () => {
        const limiter = new PaginationLimiter(3);
        // Page 1 (initial request, no cursor sent)
        const p1 = { results: ['a'], cursor: 't1', has_more: true };
        expect(limiter.process('op1', 'c1', undefined, p1, paging)).toBeUndefined();
        expect(p1.cursor).toBe('t1');

        // Page 2
        const p2 = { results: ['b'], cursor: 't2', has_more: true };
        expect(limiter.process('op1', 'c1', 't1', p2, paging)).toBeUndefined();
        expect(p2.cursor).toBe('t2');

        // Page 3 (hits maxPages = 3)
        const p3 = { results: ['c'], cursor: 't3', has_more: true };
        const cut = limiter.process('op1', 'c1', 't2', p3, paging);
        expect(cut).toEqual({ cut: true, reason: 'cut pagination at max pages (3)' });
        expect(p3.cursor).toBeNull();
        expect(p3.has_more).toBe(false);

        // Page 4 (client continues calling in a while True loop with terminated cursor)
        const p4 = { results: ['d'], cursor: 't4', has_more: true };
        const empty = limiter.process('op1', 'c1', 't2', p4, paging);
        expect(empty).toEqual({ cut: true, reason: 'cut pagination at max pages (3)' });
        expect(p4.results).toEqual([]);
    });

    it('cuts cycling page tokens', () => {
        const limiter = new PaginationLimiter(10);
        const p1 = { results: ['a'], cursor: 'A', has_more: true };
        limiter.process('op1', 'c1', undefined, p1, paging);

        const p2 = { results: ['b'], cursor: 'B', has_more: true };
        limiter.process('op1', 'c1', 'A', p2, paging);

        // Server returns A again (cycle!)
        const p3 = { results: ['c'], cursor: 'A', has_more: true };
        const cut = limiter.process('op1', 'c1', 'B', p3, paging);
        expect(cut).toEqual({ cut: true, reason: 'cut a cycling page token' });
        expect(p3.cursor).toBeNull();
    });

    it('cuts when base64 cursor index reaches maxPages', () => {
        const limiter = new PaginationLimiter(5);
        const tokenP5 = Buffer.from(JSON.stringify({ p: 5 })).toString('base64');
        const body = { results: ['e'], cursor: 'next-p6', has_more: true };
        const cut = limiter.process('op1', 'c1', tokenP5, body, paging);
        expect(cut).toEqual({ cut: true, reason: 'cut pagination at max pages (5)' });
        expect(body.cursor).toBeNull();
    });

    it('applies per-operation maxPages without raising the cap for other operations', () => {
        const limiter = new PaginationLimiter({
            maxPages: 2,
            operationMaxPages: { opLong: 5 },
        });

        // opOther is still capped at 2
        const other1 = { results: ['a'], cursor: 't2', has_more: true };
        expect(limiter.process('opOther', 's1', undefined, other1, paging)).toBeUndefined();
        const other2 = { results: ['b'], cursor: 't3', has_more: true };
        expect(limiter.process('opOther', 's1', 't2', other2, paging)).toEqual({
            cut: true,
            reason: 'cut pagination at max pages (2)',
        });

        // opLong uses the same token 't2' without colliding with opOther and reaches page 5 cleanly
        let sent: string | undefined;
        for (let p = 1; p <= 5; p++) {
            const isLast = p === 5;
            const body = {
                results: [`item-${p}`],
                cursor: isLast ? null : `t${p + 1}`,
                has_more: !isLast,
            };
            const res = limiter.process('opLong', 's2', sent, body, paging);
            expect(res).toBeUndefined();
            sent = body.cursor ?? undefined;
        }
    });

    it('does not wipe items on a clean final page when next token is required non-nullable', () => {
        const requiredOffset: Paging = {
            style: 'offset',
            param: 'offset',
            next: 'next_offset',
            nextNullable: false,
            nextRequired: true,
            more: 'hasMore',
            items: 'data',
        };
        const limiter = new PaginationLimiter({
            maxPages: 2,
            operationMaxPages: { opEvents: 3 },
        });

        const p1 = { data: ['a'], next_offset: 10, hasMore: true };
        expect(limiter.process('opEvents', 's1', undefined, p1, requiredOffset)).toBeUndefined();

        const p2 = { data: ['b'], next_offset: 20, hasMore: true };
        expect(limiter.process('opEvents', 's1', '10', p2, requiredOffset)).toBeUndefined();

        // Page 3 ends cleanly with hasMore: false; its data must stay intact
        const p3 = { data: ['c'], next_offset: 30, hasMore: false };
        expect(limiter.process('opEvents', 's1', '20', p3, requiredOffset)).toBeUndefined();
        expect(p3.data).toEqual(['c']);
        expect(p3.hasMore).toBe(false);

        // Ignoring hasMore: false and requesting page 4 gets cut and emptied
        const p4 = { data: ['d'], next_offset: 40, hasMore: true };
        expect(limiter.process('opEvents', 's1', '30', p4, requiredOffset)).toEqual({
            cut: true,
            reason: 'cut pagination at max pages (3)',
        });
        expect(p4.data).toEqual([]);
        expect(p4.hasMore).toBe(false);
    });

    it('still catches looping tokens on an operation with a high per-operation cap', () => {
        const limiter = new PaginationLimiter({
            maxPages: 2,
            operationMaxPages: { opLong: 200 },
        });
        const p1 = { results: ['a'], cursor: 't2', has_more: true };
        expect(limiter.process('opLong', 's1', undefined, p1, paging)).toBeUndefined();
        const echo = { results: ['b'], cursor: 't2', has_more: true };
        expect(limiter.process('opLong', 's1', 't2', echo, paging)).toEqual({
            cut: true,
            reason: 'cut a looping page token',
        });
        expect(echo.cursor).toBeNull();
    });

    it('rejects negative and unsafe base64 page numbers and isolates streams on the same operation', () => {
        const limiter = new PaginationLimiter(2);
        const negToken = Buffer.from(JSON.stringify({ p: -1000000 })).toString('base64url');
        const body1 = { results: ['a'], cursor: 't2', has_more: true };
        expect(limiter.process('op1', 'client-a', negToken, body1, paging)).toBeUndefined();
        const body2 = { results: ['b'], cursor: 't3', has_more: true };
        expect(limiter.process('op1', 'client-a', 't2', body2, paging)).toEqual({
            cut: true,
            reason: 'cut pagination at max pages (2)',
        });

        // A second stream on the same operation using 't2' is isolated from client-a's terminated state
        const streamB1 = { results: ['x'], cursor: 't2', has_more: true };
        expect(limiter.process('op1', 'client-b', undefined, streamB1, paging)).toBeUndefined();
        expect(streamB1.cursor).toBe('t2');
    });

    it('tracks URL-wrapped next tokens against bare sent query tokens', () => {
        const urlPaging: Paging = {
            style: 'cursor',
            param: 'cursor',
            next: 'next_url',
            nextNullable: false,
            nextRequired: false,
            more: 'has_more',
            items: 'results',
        };
        const limiter = new PaginationLimiter(2);
        const p1 = {
            results: ['a'],
            next_url: 'https://example.com/orgs/42/items?cursor=tok2',
            has_more: true,
        };
        expect(limiter.process('opUrl', 's1', undefined, p1, urlPaging)).toBeUndefined();

        // Client sends bare 'tok2'; handler echoes the same cursor inside a URL -> caught as echo loop
        const echo = {
            results: ['b'],
            next_url: 'https://example.com/orgs/42/items?cursor=tok2',
            has_more: true,
        };
        expect(limiter.process('opUrl', 's1', 'tok2', echo, urlPaging)).toEqual({
            cut: true,
            reason: 'cut a looping page token',
        });
        expect('next_url' in echo).toBe(false);
    });
});
