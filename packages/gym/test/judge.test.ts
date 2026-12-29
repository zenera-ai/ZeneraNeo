import { afterEach, describe, expect, it } from 'vitest';
import { build, BuildFailed } from '../src/generate.ts';
import { op, rig, scripted, writes, type Rig } from './helpers.ts';

// ---------------------------------------------------------------------------
// Judging the judge
//
// A handler the judge passes is kept and served, so the judge is only as good
// as the wrong handlers it refuses. Each one below is wrong on purpose and in
// one way, and each answers with bodies its schema accepts. The right handlers
// matter as much: a judge that refuses those costs a build that can never pass.
// ---------------------------------------------------------------------------

const handler = (body: string): string =>
    `export default async function handle(req: any, ctx: any) {\n${body}\n}`;

/** Seven records and the arithmetic of a page, for handlers that do their own. */
const PAGE = `
    const all = await ctx.ensure('Machine', { min: 7, count: 7 });
    const size = Number(req.query.page_size) || 10;
    const at = Number(req.query.cursor) || 0;
    const end = Math.min(at + size, all.length);
    const more = end < all.length;
    const next = more ? String(end) : null;`;

const paged = (type: string, list: string, extra = ''): string => `
    const all = await ctx.ensure('${type}', { min: 7, count: 7 });
    const p = ctx.page(all, { token: req.query.cursor, size: req.query.limit });
    return { ${list}: p.items, next_cursor: p.nextToken, ${extra} };`;

const MAIL = '../../../../examples/mock-apis/specs/mail.yaml';
const FOUND = `
    const found = (await ctx.ensure('Message', { min: 7, count: 7 }))
        .filter((m: any) => !req.query.q || m.subject.includes(req.query.q))
        .map((m: any) => ({ id: m.id, threadId: m.threadId }));`;

describe('the page walk', () => {
    let r: Rig | undefined;
    afterEach(async () => {
        await r?.close();
        r = undefined;
    });

    /** What the judge says against a handler; nothing when it keeps it. */
    async function verdict(
        file: string,
        id: string,
        body: string,
        before?: (r: Rig) => void,
    ): Promise<string> {
        const model = scripted({ builder: writes(handler(body)) });
        r = await rig(file, model);
        before?.(r);
        const { box, checks, catalog, world, bindings, operations } = r;
        const failed = await build(op(r, id), {
            ...{ model, box, checks, catalog, world, bindings, operations },
            sourceOf: () => Promise.resolve(undefined),
            attempts: 1,
        }).then(
            () => undefined,
            (e: unknown) => e,
        );
        if (failed !== undefined && !(failed instanceof BuildFailed)) {
            throw failed;
        }
        return failed?.diagnostics.join('\n') ?? '';
    }

    it.each([
        [
            'answers every request with page one',
            `return { results: all.slice(0, size), cursor: next, has_more: more };`,
            'already on page 1',
        ],
        [
            'begins each page with the end of the last',
            `const from = Math.max(0, at - 1);
             return { results: all.slice(from, from + size), cursor: next, has_more: more };`,
            'already on page 1',
        ],
        [
            'skips a record between pages',
            `const from = end + 1 < all.length ? String(end + 1) : null;
             return { results: all.slice(at, end), cursor: from, has_more: from !== null };`,
            'the pages ended without records',
        ],
        [
            'never hands out the last page',
            `const go = end + size < all.length;
             return { results: all.slice(at, end), cursor: go ? next : null, has_more: go };`,
            'the pages ended without record',
        ],
        [
            'ignores the page size',
            `return { results: all, cursor: null, has_more: false };`,
            '`page_size` asked for 2 and `results` holds 7',
        ],
        [
            'says there is more after the last page',
            `return { results: all.slice(at, end), cursor: next, has_more: true };`,
            '`has_more` is true and `cursor` is absent',
        ],
        [
            'says there is no more beside a token',
            `return { results: all.slice(at, end), cursor: next, has_more: false };`,
            '`has_more` is false and `cursor` is set',
        ],
    ])('refuses a handler that %s', async (_, body, problem) => {
        expect(await verdict('paged.yaml', 'listMachines', PAGE + body)).toContain(problem);
    });

    // The made-up search text matches nothing, so the first walk sees one empty page.
    it('refuses a fault that a filter would hide', async () => {
        const body = `${FOUND}
            const p = ctx.page(found, { token: req.query.pageToken, size: req.query.maxResults });
            return { messages: found.slice(0, p.items.length), resultSizeEstimate: p.total,
                ...(p.nextToken ? { nextPageToken: p.nextToken } : {}) };`;
        expect(await verdict(MAIL, 'listMessages', body)).toContain('already on page 1');
    });

    it.each([
        ['does its own paging', `return { results: all.slice(at, end), cursor: next };`],
        ['has nothing to list', `return { results: [], cursor: null, has_more: false };`],
        [
            'gives smaller pages than it was asked for',
            `const to = Math.min(at + 1, all.length);
             return { results: all.slice(at, to), cursor: to < all.length ? String(to) : null };`,
        ],
        [
            'makes as many records as the page needs',
            `const grown = await ctx.ensure('Machine', { min: size });
             const p = ctx.page(grown, { token: req.query.cursor, size });
             return { results: p.items, cursor: p.nextToken, has_more: p.hasMore };`,
        ],
    ])('keeps a handler that %s', async (_, body) => {
        expect(await verdict('paged.yaml', 'listMachines', PAGE + body)).toBe('');
    });

    it.each([
        // Two is not a size this document allows, so ten records are no fault.
        [
            'keeps to the smallest page allowed',
            'listOrders',
            `const all = await ctx.ensure('Order', { min: 12, count: 12 });
             const size = Math.max(10, Number(req.query.limit) || 10);
             const p = ctx.page(all, { token: req.query.cursor, size });
             return { orders: p.items, next_cursor: p.nextToken };`,
        ],
        [
            'sends the same people with every page',
            'listThreads',
            paged('Order', 'threads', 'people: all.slice(0, 1)'),
        ],
        [
            'pages records with a flag of their own',
            'listAccounts',
            paged('Account', 'accounts').replace(
                'p.items',
                'p.items.map((a: any) => ({ ...a, has_more: true }))',
            ),
        ],
        [
            'answers with a flag for the last page',
            'listArchive',
            paged('Order', 'orders', 'is_last: !p.hasMore'),
        ],
    ])('keeps a handler that %s', async (_, id, body) => {
        const typed = body.replace("'Account', {", "'Account', { idField: 'account_no',");
        expect(await verdict('pages.yaml', id, typed)).toBe('');
    });

    it('tells records apart by the id field they are stored under', async () => {
        const body = `
            const all = await ctx.ensure('Account', { idField: 'account_no', min: 7, count: 7 });
            const p = ctx.page(all, { token: req.query.cursor, size: req.query.limit });
            return { accounts: all.slice(0, p.items.length), next_cursor: p.nextToken };`;
        expect(await verdict('pages.yaml', 'listAccounts', body)).toContain('already on page 1');
    });

    // Walking without the filter must not hold the size of the world against a handler.
    it('keeps a filtered list over a world longer than the walk', async () => {
        const body = `${FOUND}
            const p = ctx.page(found, { token: req.query.pageToken, size: req.query.maxResults });
            return { messages: p.items, resultSizeEstimate: p.total,
                ...(p.nextToken ? { nextPageToken: p.nextToken } : {}) };`;
        const fill = (rig: Rig): void => {
            rig.store.collection('messages').putMany(
                Array.from({ length: 40 }, (_, i) => {
                    const id = i.toString(16).padStart(16, '0');
                    return { id, value: { id, threadId: id, subject: 'hello' } };
                }),
            );
        };
        expect(await verdict(MAIL, 'listMessages', body, fill)).toBe('');
    });
});
