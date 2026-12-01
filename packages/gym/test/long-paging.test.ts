import { Cache as Store } from '@zenera/cli/lib';
import type { Model } from '@zenera/neo';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GYM_KIND } from '../src/cache.ts';
import { build, type BuildOptions } from '../src/generate.ts';
import { PaginationLimiter, type Paging } from '../src/paging.ts';
import { Router } from '../src/router.ts';
import { createContext, type HandlerRequest } from '../src/runtime.ts';
import { listen, type Listening, type ServerOptions } from '../src/server.ts';
import { loadSpec, type Operation } from '../src/spec.ts';
import { WorldStore } from '../src/store.ts';
import { call, idsAsked, op, rig, say, scripted, type Rig, type Script } from './helpers.ts';

// ---------------------------------------------------------------------------
// x-gym-pages: an operation that declares how long its list is
//
// Three gates stand between a mock and a genuinely long paginated list: the
// cache key (an extension must not move it), the content (the world agent fills
// a handful of records by default), and the safety net (the limiter cuts a
// stream at a small random bound). A declared `x-gym-pages: N` opens the last
// two for that one operation and leaves the first — and every other operation —
// untouched. Each gate is checked on its own below, then all three together
// over HTTP.
// ---------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const spec = (name: string): string => join(here, 'specs', `${name}.yaml`);

const load = async (name: string): Promise<Map<string, Operation>> => {
    const ops = await loadSpec(spec(name));
    return new Map(ops.map((o) => [o.operationId, o]));
};

describe('the x-gym-pages declaration', () => {
    it('is read onto the operation, and only where it is written', async () => {
        const ops = await load('longpaged');
        expect(ops.get('listEntries')?.pages).toBe(8);
        expect(ops.get('listNotes')?.pages).toBeUndefined();
    });

    // The whole scheme rests on this: a declared page count changes how the
    // mock behaves but not what a handler must produce, so it is deliberately
    // absent from the cache key. Stripping the one line must leave the key
    // byte-identical, or every declared handler would be rebuilt for nothing.
    it('leaves the cache key byte-identical', async () => {
        const declared = (await load('longpaged')).get('listEntries')!.key;

        const dir = mkdtempSync(join(tmpdir(), 'gym-xpages-'));
        const file = join(dir, 'longpaged.yaml');
        const without = readFileSync(spec('longpaged'), 'utf8')
            .split('\n')
            .filter((line) => !line.includes('x-gym-pages'))
            .join('\n');
        writeFileSync(file, without);
        try {
            const plain = (await loadSpec(file)).find((o) => o.operationId === 'listEntries')!;
            expect(plain.pages).toBeUndefined();
            expect(plain.key).toBe(declared);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('is rejected when it is not a positive integer', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'gym-xpages-bad-'));
        const file = join(dir, 'bad.yaml');
        writeFileSync(
            file,
            readFileSync(spec('longpaged'), 'utf8').replace('x-gym-pages: 8', 'x-gym-pages: 0'),
        );
        try {
            await expect(loadSpec(file)).rejects.toThrow(/x-gym-pages/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    // A count past the ceiling could not be seeded in full, so the served list
    // would fall short of what it names. Rather than honour it in part, the spec
    // is rejected loudly — the failure the Hard challenge warns against (a list
    // that quietly serves fewer pages than declared) is turned into a build error.
    it('is rejected when it exceeds the page ceiling', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'gym-xpages-huge-'));
        const file = join(dir, 'huge.yaml');
        writeFileSync(
            file,
            readFileSync(spec('longpaged'), 'utf8').replace('x-gym-pages: 8', 'x-gym-pages: 5000'),
        );
        try {
            await expect(loadSpec(file)).rejects.toThrow(/x-gym-pages must be at most/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('the limiter honours a declared cap', () => {
    const paging: Paging = {
        style: 'cursor',
        param: 'cursor',
        next: 'cursor',
        nextNullable: true,
        nextRequired: false,
        more: 'has_more',
        items: 'results',
    };
    const page = (n: number) => ({ results: [`r${n}`], cursor: `t${n}`, has_more: true });

    it('walks a declared operation past the default bound, and cuts the rest', () => {
        // Default bound is a tight 2 pages; the declared operation's cap is 50.
        const limiter = new PaginationLimiter(2, undefined, (key) =>
            key === 'long' ? 50 : undefined,
        );

        // The plain operation is cut on its second page, as always.
        expect(limiter.process('plain', 'c', undefined, page(1), paging)).toBeUndefined();
        expect(limiter.process('plain', 'c', 't1', page(2), paging)).toMatchObject({ cut: true });

        // The declared operation keeps going well past where the plain one died.
        let token: string | undefined;
        for (let n = 1; n <= 20; n++) {
            const body = page(n);
            expect(limiter.process('long', 'c', token, body, paging)).toBeUndefined();
            expect(body.cursor).toBe(`t${n}`);
            token = `t${n}`;
        }
    });

    it('still cuts a declared operation at its own, larger cap', () => {
        const limiter = new PaginationLimiter(2, undefined, () => 3);
        expect(limiter.process('long', 'c', undefined, page(1), paging)).toBeUndefined();
        expect(limiter.process('long', 'c', 't1', page(2), paging)).toBeUndefined();
        const cut = limiter.process('long', 'c', 't2', page(3), paging);
        expect(cut).toEqual({ cut: true, reason: 'cut pagination at max pages (3)' });
    });
});

describe('the seed floor lifts the content gate', () => {
    let root: string;
    let store: WorldStore;
    let asked: { collection: string; count?: number; populate?: boolean; floor?: number }[];

    const input = (): HandlerRequest => ({
        operationId: 'listEntries',
        method: 'get',
        path: '/entries',
        pathParams: {},
        query: {},
        headers: {},
        body: undefined,
        seed: 7,
    });

    const synth = (req: { collection: string; count?: number; ids?: (string | number)[] }) => {
        asked.push(req);
        const col = store.collection(req.collection);
        const ids = req.ids ?? Array.from({ length: req.count ?? 1 }, (_, i) => `n${i}`);
        const made = ids.map((id) => ({ id: String(id) }));
        col.putMany(made.map((m) => ({ id: m.id, value: m })));
        return Promise.resolve(made);
    };

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'gym-seed-'));
        store = new WorldStore(join(root, 'world.sqlite'));
        asked = [];
    });

    afterEach(() => {
        store.close();
        rmSync(root, { recursive: true, force: true });
    });

    // The brief the agent sees stays modest; the declared length rides on
    // `floor`, which the fill guarantees by padding. Separating the two is what
    // keeps a 200-page declaration from asking one agent to author 2000 records
    // by hand within its tool budget.
    it('passes the declared length as a floor, not a swollen brief', async () => {
        const ctx = createContext(input() as never, store, synth, undefined, undefined, 8);
        await ctx.ensure('entries', {});
        expect(asked).toMatchObject([
            { collection: 'entries', count: 8, populate: true, floor: 80 },
        ]);
    });

    it('asks for no floor when nothing is declared', async () => {
        const ctx = createContext(input() as never, store, synth);
        await ctx.ensure('entries', {});
        expect(asked).toMatchObject([
            { collection: 'entries', count: 8, populate: true, floor: 0 },
        ]);
    });
});

// A world agent that only needs to answer the owner account; the list handlers
// below page from a synthetic cursor and never ask it for content.
const people: Script = (turn) => {
    if (turn.results.some((r) => r.name === 'save_records')) {
        return say('done');
    }
    if (turn.brief.includes('`accounts`')) {
        return call('save_records', {
            records: [{ id: '@me', email: 'alex@northwind.io', displayName: 'Alex' }],
        });
    }
    return call('save_records', {
        records: idsAsked(turn.brief).map((id) => ({ id: String(id) })),
    });
};

describe('x-gym-pages over HTTP', () => {
    let live: Listening | undefined;
    let root: string | undefined;

    afterEach(async () => {
        await live?.close();
        live = undefined;
        if (root) {
            rmSync(root, { recursive: true, force: true });
            root = undefined;
        }
    });

    // Both handlers page the same way — one synthetic record per page, forever.
    // The only difference between the two operations is the declaration.
    const pager = `export default (req: any) => {
    const n = req.query.cursor ? Number(req.query.cursor) : 1;
    return { results: [{ id: 'e' + n }], cursor: String(n + 1), has_more: true };
};`;

    it('walks the declared list past the bound that stops an undeclared one', async () => {
        const model = scripted({ world: people });
        const r = await rig('longpaged.yaml', model, { attempts: 1 });
        root = r.root;
        const store = new Store(GYM_KIND, { dir: join(r.root, 'store') });
        for (const o of r.operations) {
            store.put(o.key, { source: pager, meta: { model: 'stub' } });
        }
        const options: ServerOptions = {
            router: new Router(r.operations),
            checks: r.checks,
            box: r.box,
            cache: r.cache,
            seed: 7,
            // A tight default bound, so the contrast is unambiguous.
            maxPages: 2,
        };
        live = await listen(options, '127.0.0.1', 0);
        const base = `http://127.0.0.1:${live.port}`;
        type Page = { results: { id: string }[]; cursor: string | null };
        const get = async (path: string) => (await fetch(`${base}${path}`)).json() as Promise<Page>;

        // Walks a whole list to its end, following the cursor the server hands
        // back, and returns every record it saw. A safety ceiling well above any
        // cap keeps a genuine runaway from hanging the test.
        const walk = async (path: string): Promise<string[]> => {
            const seen: string[] = [];
            let cursor: string | null = null;
            for (let i = 0; i < 500; i++) {
                const page: Page = await get(cursor ? `${path}?cursor=${cursor}` : path);
                seen.push(...page.results.map((r) => r.id));
                cursor = page.cursor;
                if (cursor === null) {
                    return seen;
                }
            }
            throw new Error(`${path} never terminated`);
        };

        // The undeclared list is cut at the tight default bound of 2 pages.
        expect(await walk('/notes')).toEqual(['e1', 'e2']);

        // The declared list runs all the way to its own cap — the 8 pages the
        // spec asked for — then terminates cleanly, with every page distinct
        // and no loop.
        const entries = await walk('/entries');
        expect(entries).toHaveLength(8);
        expect(new Set(entries).size).toBe(8);
        expect(entries[0]).toBe('e1');
        expect(entries[7]).toBe('e8');
    });
});

// ---------------------------------------------------------------------------
// The build-time judge, which the HTTP test above bypasses by stubbing the
// handler. The judge (generate.ts `walk`) probes a paged handler up to
// MAX_PAGES = 8 and rejects it if the token never clears. A declared operation
// still has to pass that judge — and it only does because the probe runs
// *without* the seed floor: the judge sees the small default content and the
// page cursor ends well inside 8 pages, whatever `x-gym-pages` the operation
// declared. This is load-bearing and invisible: if the probe were ever seeded
// to `pages x page-size` records, `listEntries` (cap 8, page_size present)
// would page 40 times at the judge's size of 2 and fail to build. These tests
// hold that property down by driving the real build, not a stub.
// ---------------------------------------------------------------------------

const buildOptions = (r: Rig, model: Model, attempts = 3): BuildOptions => ({
    model,
    box: r.box,
    checks: r.checks,
    catalog: r.catalog,
    world: r.world,
    bindings: r.bindings,
    operations: r.operations,
    sourceOf: (o) => r.cache.getSource(o.key),
    attempts,
});

// A handler that pages a world collection with ctx.page — the shape the builder
// agent is told to produce. Its list ends when the content runs out, so the
// judge's small probe content ends it quickly and the server's seeded content
// ends it at the declared page.
const ENTRIES_HANDLER = `
export default async function handle(req: any, ctx: any) {
    const all = await ctx.ensure('entries', { type: 'Entry' });
    const p = ctx.page(all, { token: req.query.cursor, size: req.query.page_size });
    return { results: p.items, cursor: p.nextToken, has_more: p.hasMore };
}`;

describe('x-gym-pages through the real build', () => {
    let r: Rig | undefined;
    afterEach(async () => {
        await r?.close();
        r = undefined;
    });

    // The whole feature rests on the judge accepting a declared operation. The
    // build runs the handler against the probe world (no seed floor), so a
    // ctx.page handler ends inside MAX_PAGES and the judge passes — proof the
    // declaration does not quietly break the build gate it never touches.
    it('the judge accepts a declared paged handler', async () => {
        const model = scripted({
            builder: (turn) =>
                turn.results.length
                    ? say('done')
                    : call('test_handler', { source: ENTRIES_HANDLER }),
        });
        r = await rig('longpaged.yaml', model);
        expect(op(r, 'listEntries').pages).toBe(8);
        await expect(build(op(r, 'listEntries'), buildOptions(r, model))).resolves.toMatchObject({
            attempts: 1,
        });
    });

    // The undeclared sibling is the same page shape with no cap; it must build
    // identically, so the declaration is the only thing that differs.
    it('the judge accepts the undeclared sibling the same way', async () => {
        const model = scripted({
            builder: (turn) =>
                turn.results.length
                    ? say('done')
                    : call('test_handler', { source: ENTRIES_HANDLER }),
        });
        r = await rig('longpaged.yaml', model);
        expect(op(r, 'listNotes').pages).toBeUndefined();
        await expect(build(op(r, 'listNotes'), buildOptions(r, model))).resolves.toMatchObject({
            attempts: 1,
        });
    });
});
