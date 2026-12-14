import { it, expect, vi } from 'vitest';
import { PaginationLimiter, cutLoop, parsePageFromToken, type Paging } from '../src/paging.ts';
import { configuredPage, page } from '../src/runtime.ts';
const shape: Paging = {
    style: 'cursor',
    param: 'cursor',
    next: 'next',
    nextNullable: true,
    more: 'has_more',
    items: 'items',
};
const body = (next: string) => ({ items: [1], next, has_more: true });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

it.each([
    ['op', 'b'],
    ['other', 'a'],
])('isolates %s / %s', (op, client) => {
    const limiter = new PaginationLimiter(2);
    limiter.process('op', 'a', undefined, body('same'), shape);
    expect(limiter.process(op, client, 'same', body('fresh'), shape)).toBeUndefined();
    expect(limiter.process('op', 'a', 'same', body('end'), shape)?.cut).toBe(true);
});
it.each(['isLast', 'is_last_page', 'hasNextPage', 'isTruncated', 'more'])(
    'ends %s on echo and replay',
    (more) => {
        const terminal = more.startsWith('isL') || more === 'is_last_page';
        const paging = { ...shape, more };
        const envelope = () => ({ meta: { next: 'x', [more]: !terminal }, items: [1] });
        const first = envelope();
        expect(cutLoop(first, paging, 'x')).toBe(true);
        expect(first.meta).toEqual({ next: null, [more]: terminal });
        const limiter = new PaginationLimiter(2);
        limiter.process('op', 'a', undefined, body('start'), paging);
        for (const items of [[1], []]) {
            const value = envelope();
            limiter.process('op', 'a', 'start', value, paging);
            expect(value).toEqual({ meta: { next: null, [more]: terminal }, items });
        }
    },
);
it('preserves required tokens and terminates flag-only responses', () => {
    const limiter = new PaginationLimiter(1);
    const value = { items: [1], next: 4, isLast: true };
    limiter.process('op', 'c', undefined, value, {
        ...shape,
        nextNullable: false,
        nextRequired: true,
    });
    expect(value).toEqual({ items: [], next: 4, isLast: true });
    const flag = { isLast: false };
    limiter.process('op', 'c', undefined, flag, {
        style: 'offset',
        param: 'offset',
        more: 'isLast',
    });
    expect(flag.isLast).toBe(true);
});
it.each([-1, 1.2, '2', null, Number.MAX_SAFE_INTEGER + 1])('rejects index %s', (index) => {
    for (const field of ['page', 'p'])
        expect(parsePageFromToken(encode({ [field]: index }))).toBeUndefined();
    const token = encode({ o: index });
    expect(page([1, 2], { token }).items).toEqual([]);
    expect(configuredPage([1], { token }, 5).items).toEqual([]);
});
it('checks encoding, totals, and configured bounds', () => {
    expect(parsePageFromToken(encode({ p: 0 }))).toBeUndefined();
    expect(parsePageFromToken(encode({ page: 2 }))).toBe(2);
    expect(parsePageFromToken(encode({ p: 2 }) + '!')).toBeUndefined();
    expect(configuredPage([1], { token: encode({ o: 1, total: 99999 }) }, 2).items).toEqual([]);
    expect(
        new PaginationLimiter(3).process('o', 'c', encode({ p: 99 }), body('x'), shape)?.reason,
    ).toBe('cut pagination at max pages (3)');
});
it('evicts the least recently used token immediately and expires idle entries', () => {
    vi.useFakeTimers();
    try {
        const l = new PaginationLimiter(2, 2);
        for (const id of ['a', 'b']) l.process('o', 'c', undefined, body(id), shape);
        expect(l.process('o', 'c', 'a', { has_more: true }, shape)?.cut).toBe(true);
        l.process('o', 'c', undefined, body('c'), shape);
        expect(l.process('o', 'c', 'b', body('new'), shape)).toBeUndefined();
        vi.advanceTimersByTime(600000);
        expect(l.process('o', 'c', 'new', body('after'), shape)).toBeUndefined();
    } finally {
        vi.useRealTimers();
    }
});
it('walks 10000 configured pages with bounded token history', () => {
    const limiter = new PaginationLimiter(10000, 8);
    let token: string | undefined;
    for (let i = 1; i <= 10000; i++) {
        const result: import('../src/runtime.ts').Page<number> = configuredPage(
            [1, 2],
            { size: 1, token },
            10000,
        );
        expect(result.items).toEqual([i % 2 ? 1 : 2]);
        expect(result.hasMore).toBe(i < 10000);
        const response = body(result.nextToken ?? 'overflow');
        const cut = limiter.process('o', 'c', token, response, shape);
        expect(cut?.cut ?? false).toBe(i === 10000);
        token = result.nextToken ?? undefined;
    }
    expect(token).toBeUndefined();
}, 30000);

it('keeps a valid body when the schema forbids empty arrays', () => {
    const value = body('required');
    const result = new PaginationLimiter(1).process(
        'o',
        'c',
        undefined,
        value,
        { ...shape, nextRequired: true, nextNullable: false },
        (candidate) => (candidate as typeof value).items.length > 0,
    );
    expect(result).toBeUndefined();
    expect(value).toEqual(body('required'));
});

it('retains the terminal cursor for replay with one cache slot', () => {
    const limiter = new PaginationLimiter(2, 1);
    limiter.process('o', 'c', undefined, body('a'), shape);
    limiter.process('o', 'c', 'a', body('b'), shape);
    const value = body('b');
    limiter.process('o', 'c', 'a', value, shape);
    expect(value.items).toEqual([]);
});

it('advances two interleaved 10000-page streams with identical tokens', () => {
    const limiter = new PaginationLimiter(10000, 4);
    for (let i = 1; i <= 10000; i++) {
        for (const client of ['left', 'right']) {
            const value = body(String(i));
            const cut = limiter.process(
                'o',
                client,
                i === 1 ? undefined : String(i - 1),
                value,
                shape,
            );
            if (i < 10000 && (cut || !value.has_more))
                throw new Error('Premature cut on page ' + i);
            if (i === 10000) expect(value).toEqual({ items: [1], next: null, has_more: false });
        }
    }
}, 30000);
