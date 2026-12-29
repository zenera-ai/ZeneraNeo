import { Cache as Store } from '@zenera/cli/lib';
import type { Model } from '@zenera/neo';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { GYM_KIND } from '../src/cache.ts';
import { encodePageCursor, parsePageFlags, resolveOperationPages } from '../src/pages.ts';
import { Router } from '../src/router.ts';
import { listen, type Listening, type ServerOptions } from '../src/server.ts';
import { loadSpec } from '../src/spec.ts';
import { rig, type Rig } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const specPath = (name: string): string => join(here, 'specs', `${name}.yaml`);

/** A model that explodes if anything tries to hit the network. */
function offlineModel(): Model & { calls: number } {
    const model = {
        id: 'offline-test-model',
        calls: 0,
        generate(): Promise<never> {
            model.calls++;
            return Promise.reject(new Error('network/model must not be called'));
        },
    };
    return model;
}

interface Booted {
    r: Rig;
    model: Model & { calls: number };
    live: Listening;
    base: string;
    log: string[];
    tempDir?: string;
}

async function bootOffline(
    file: string,
    opts: {
        handlers?: Record<string, string>;
        server?: Partial<ServerOptions>;
    } = {},
): Promise<Booted> {
    const model = offlineModel();
    const specRef = isAbsolute(file) ? relative(join(here, 'specs'), file) : file;
    const r = await rig(specRef, model, { attempts: 1 });
    if (opts.handlers) {
        const store = new Store(GYM_KIND, { dir: join(r.root, 'store') });
        for (const o of r.operations) {
            if (opts.handlers[o.operationId]) {
                store.put(o.key, { source: opts.handlers[o.operationId], meta: { model: 'stub' } });
            }
        }
    }
    const log: string[] = [];
    const live = await listen(
        {
            router: new Router(r.operations),
            checks: r.checks,
            box: r.box,
            cache: r.cache,
            seed: 7,
            onRequest: (line) => log.push(line),
            ...opts.server,
        },
        '127.0.0.1',
        0,
    );
    return { r, model, live, base: `http://127.0.0.1:${live.port}`, log };
}

describe('configured multi-page offline generator', () => {
    let b: Booted | undefined;
    let tempDir: string | undefined;

    afterEach(async () => {
        await b?.live.close();
        await b?.r.close();
        b = undefined;
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true });
            tempDir = undefined;
        }
    });

    it('serves 200 cursor pages cleanly without network or state, advancing with unique tokens', async () => {
        b = await bootOffline('paged.yaml', { server: { pages: { listMachines: 200 } } });

        const seenTokens = new Set<string>();
        let cursor: string | null = null;
        let pagesRead = 0;

        while (true) {
            const url = cursor
                ? `${b.base}/machines?cursor=${encodeURIComponent(cursor)}&page_size=3`
                : `${b.base}/machines?page_size=3`;
            const res = await fetch(url);
            expect(res.status).toBe(200);
            expect(res.headers.get('x-gym-cache')).toBe('synthetic');
            const body = (await res.json()) as {
                results: { id: string; name?: string }[];
                cursor: string | null;
                has_more: boolean;
            };
            pagesRead++;
            expect(body.results).toHaveLength(3);

            if (pagesRead < 200) {
                expect(body.has_more).toBe(true);
                expect(typeof body.cursor).toBe('string');
                expect(body.cursor).not.toBe('');
                expect(seenTokens.has(body.cursor!)).toBe(false);
                seenTokens.add(body.cursor!);
                cursor = body.cursor;
            } else {
                expect(body.has_more).toBe(false);
                expect(body.cursor).toBeNull();
                break;
            }
        }

        expect(pagesRead).toBe(200);
        expect(seenTokens.size).toBe(199);
        expect(b.model.calls).toBe(0);
        expect(b.r.world.store.collections()).toEqual([]);
        expect(b.log.some((l) => l.includes('cut'))).toBe(false);

        // Past-end and garbage cursors return empty results cleanly, never looping back to page 1
        const past = (await (
            await fetch(`${b.base}/machines?cursor=${encodeURIComponent(encodePageCursor(201))}`)
        ).json()) as { results: unknown[]; cursor: string | null; has_more: boolean };
        expect(past).toEqual({ results: [], cursor: null, has_more: false });

        const garbage = (await (await fetch(`${b.base}/machines?cursor=not-a-token`)).json()) as {
            results: unknown[];
            cursor: string | null;
            has_more: boolean;
        };
        expect(garbage).toEqual({ results: [], cursor: null, has_more: false });
    });

    it('serves 1000 pages cleanly and stays stateless across out-of-order and repeated requests', async () => {
        b = await bootOffline('paged.yaml', { server: { pages: { listMachines: 1000 } } });

        const seen = new Set<string>();
        let cursor: string | null = null;
        let count = 0;

        while (true) {
            const url = cursor
                ? `${b.base}/machines?cursor=${encodeURIComponent(cursor)}`
                : `${b.base}/machines`;
            const body = (await (await fetch(url)).json()) as {
                results: { id: string }[];
                cursor: string | null;
                has_more: boolean;
            };
            count++;
            expect(body.results.length).toBeGreaterThan(0);
            if (!body.has_more) {
                expect(body.cursor).toBeNull();
                break;
            }
            expect(body.cursor).toBeTruthy();
            expect(seen.has(body.cursor!)).toBe(false);
            seen.add(body.cursor!);
            cursor = body.cursor;
        }

        expect(count).toBe(1000);
        expect(seen.size).toBe(999);
        expect(b.model.calls).toBe(0);
        // Synthetic pages skip per-page Markdown dumps unless --requests-dir is explicitly passed
        const defaultDumps = join(b.r.box.root, 'requests');
        expect(existsSync(defaultDumps) ? readdirSync(defaultDumps) : []).toEqual([]);

        // Stateless determinism: jumping straight to page 50 twice yields identical results
        const p50Token = encodePageCursor(50);
        const first50 = await (await fetch(`${b.base}/machines?cursor=${p50Token}`)).json();
        const second50 = await (await fetch(`${b.base}/machines?cursor=${p50Token}`)).json();
        expect(second50).toEqual(first50);
    });

    it('serves 200 pages for POST body cursor pagination (collectAuditLogs)', async () => {
        b = await bootOffline('paged.yaml', { server: { pages: { collectAuditLogs: 200 } } });

        const seen = new Set<string>();
        let cursor: string | undefined;
        let pages = 0;

        while (true) {
            const res = await fetch(`${b.base}/audit-logs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(cursor ? { cursor, page_size: 2 } : { page_size: 2 }),
            });
            expect(res.status).toBe(200);
            const body = (await res.json()) as {
                results: string[];
                cursor: string | null;
                has_more: boolean;
            };
            pages++;
            expect(body.results).toHaveLength(2);
            if (!body.has_more) {
                expect(body.cursor).toBeNull();
                break;
            }
            expect(typeof body.cursor).toBe('string');
            expect(seen.has(body.cursor!)).toBe(false);
            seen.add(body.cursor!);
            cursor = body.cursor!;
        }

        expect(pages).toBe(200);
        expect(seen.size).toBe(199);
        expect(b.model.calls).toBe(0);
    });

    it('serves 200 offset pages with required non-nullable next_offset without wiping page 200', async () => {
        b = await bootOffline('paged.yaml', { server: { pages: { listEvents: 200 } } });

        const seenOffsets = new Set<number>();
        let offset: number | undefined;
        let pages = 0;

        while (true) {
            const url =
                offset !== undefined
                    ? `${b.base}/events?offset=${offset}&limit=4`
                    : `${b.base}/events?limit=4`;
            const res = await fetch(url);
            expect(res.status).toBe(200);
            const body = (await res.json()) as {
                data: string[];
                next_offset: number;
                hasMore: boolean;
            };
            pages++;
            expect(body.data).toHaveLength(4);
            expect(Number.isInteger(body.next_offset)).toBe(true);
            expect(seenOffsets.has(body.next_offset)).toBe(false);
            seenOffsets.add(body.next_offset);

            if (!body.hasMore) {
                break;
            }
            offset = body.next_offset;
        }

        expect(pages).toBe(200);
        expect(b.model.calls).toBe(0);
        expect(b.log.some((l) => l.includes('cut'))).toBe(false);

        // Following next_offset past page 200 returns empty data and hasMore: false
        const afterEnd = (await (
            await fetch(`${b.base}/events?offset=${offset! + 4}&limit=4`)
        ).json()) as { data: string[]; hasMore: boolean };
        expect(afterEnd.data).toEqual([]);
        expect(afterEnd.hasMore).toBe(false);
    });

    it('leaves unaffected operations capped normally and reports pages in /__gym/routes', async () => {
        b = await bootOffline('paged.yaml', {
            handlers: {
                listEvents: `
export default (req: any) => {
    const n = req.query.offset ? Number(req.query.offset) : 0;
    return { data: ['e' + n], next_offset: n + 1, hasMore: true };
};`,
            },
            server: {
                maxPages: 2,
                pages: { listMachines: 25 },
            },
        });

        // /__gym/routes reports pages only on the configured operation
        const routes = (await (await fetch(`${b.base}/__gym/routes`)).json()) as {
            operationId: string;
            pages?: number;
        }[];
        expect(routes.find((r) => r.operationId === 'listMachines')?.pages).toBe(25);
        expect(routes.find((r) => r.operationId === 'listEvents')?.pages).toBeUndefined();

        // listEvents (unaffected) is still cut at maxPages = 2
        const e1 = (await (await fetch(`${b.base}/events`)).json()) as {
            next_offset: number;
            hasMore: boolean;
        };
        expect(e1.hasMore).toBe(true);
        const e2 = (await (await fetch(`${b.base}/events?offset=${e1.next_offset}`)).json()) as {
            data: string[];
            hasMore: boolean;
        };
        expect(e2.hasMore).toBe(false);
        expect(e2.data).toEqual([]);
    });

    it('handles nested envelopes, optional paging fields, $defs refs, inverted is_last, and x-gym-pages', async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'gym-pages-spec-'));
        const nestedSpec = join(tempDir, 'nested.yaml');
        writeFileSync(
            nestedSpec,
            `openapi: 3.0.3
info:
  title: Nested
  version: 1.0.0
paths:
  /records:
    get:
      operationId: listRecords
      x-gym-pages: 15
      parameters:
        - name: cursor
          in: query
          schema:
            type: string
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [items]
                properties:
                  items:
                    type: array
                    items:
                      $ref: '#/components/schemas/Node'
                  meta:
                    type: object
                    properties:
                      next_url:
                        type: string
                        format: uri
                      is_last:
                        type: boolean
  /plain:
    get:
      operationId: getPlain
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: object
                properties:
                  ok:
                    type: boolean
components:
  schemas:
    Node:
      type: object
      required: [id]
      properties:
        id:
          type: string
        child:
          $ref: '#/components/schemas/Tag'
    Tag:
      type: object
      required: [label]
      properties:
        label:
          type: string
`,
        );

        b = await bootOffline(nestedSpec);

        let nextUrl: string | undefined;
        let pages = 0;
        const seen = new Set<string>();

        while (true) {
            const target = nextUrl ?? `${b.base}/records`;
            const res = await fetch(target);
            expect(res.status).toBe(200);
            const body = (await res.json()) as {
                items: { id: string; child?: { label: string } }[];
                meta?: { next_url?: string; is_last?: boolean };
            };
            pages++;
            expect(body.items.length).toBeGreaterThan(0);
            if (pages < 15) {
                expect(body.meta?.is_last).toBe(false);
                expect(body.meta?.next_url?.startsWith(`${b.base}/records?cursor=`)).toBe(true);
                expect(seen.has(body.meta!.next_url!)).toBe(false);
                seen.add(body.meta!.next_url!);
                nextUrl = body.meta!.next_url;
            } else {
                expect(body.meta?.is_last).toBe(true);
                expect(body.meta?.next_url).toBeUndefined();
                break;
            }
        }
        expect(pages).toBe(15);
        expect(b.model.calls).toBe(0);
    });

    it('keeps every unaffected operation cache key byte-identical when x-gym-pages is added', async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'gym-pages-keys-'));
        const original = await loadSpec(specPath('paged'));
        const modifiedPath = join(tempDir, 'paged-with-ext.yaml');
        const yaml = readFileSync(specPath('paged'), 'utf8').replace(
            'operationId: listMachines',
            'operationId: listMachines\n            x-gym-pages: 200',
        );
        writeFileSync(modifiedPath, yaml);
        const modified = await loadSpec(modifiedPath);

        const origById = new Map(original.map((o) => [o.operationId, o.key]));
        const modById = new Map(modified.map((o) => [o.operationId, o.key]));

        for (const [id, key] of origById) {
            expect(modById.get(id)).toBe(key);
        }
        expect(modified.find((o) => o.operationId === 'listMachines')?.pages).toBe(200);
        expect(modified.find((o) => o.operationId === 'listEvents')?.pages).toBeUndefined();
    });

    it('allows ServerOptions.pages to override x-gym-pages and supports METHOD /path matching', async () => {
        b = await bootOffline('paged.yaml', {
            server: { pages: { 'GET /machines': 1 } },
        });
        const body = (await (await fetch(`${b.base}/machines`)).json()) as {
            results: unknown[];
            cursor: string | null;
            has_more: boolean;
        };
        expect(body.results.length).toBeGreaterThan(0);
        expect(body.cursor).toBeNull();
        expect(body.has_more).toBe(false);
    });

    it('handles templated paths with format: uri, OpenAPI 3.1 anyOf nullables, and required next without more', async () => {
        tempDir = mkdtempSync(join(tmpdir(), 'gym-pages-edge-'));
        const edgeSpec = join(tempDir, 'edge.yaml');
        writeFileSync(
            edgeSpec,
            `openapi: 3.1.0
info:
  title: Edge
  version: 1.0.0
paths:
  /orgs/{orgId}/items:
    get:
      operationId: listOrgItems
      parameters:
        - name: orgId
          in: path
          required: true
          schema:
            type: string
        - name: cursor
          in: query
          schema:
            type: string
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [items, next_url]
                properties:
                  items:
                    type: array
                    items:
                      type: string
                  next_url:
                    anyOf:
                      - type: string
                        format: uri
                      - type: 'null'
  /logs:
    get:
      operationId: listLogs
      parameters:
        - name: offset
          in: query
          schema:
            type: integer
        - name: limit
          in: query
          schema:
            type: integer
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [items, next_offset]
                properties:
                  items:
                    type: array
                    items:
                      type: string
                  next_offset:
                    type: integer
`,
        );

        b = await bootOffline(edgeSpec, {
            server: { pages: { listOrgItems: 4, listLogs: 3 } },
        });

        // 1. Templated path + OpenAPI 3.1 anyOf nullable URI: follow next_url directly via fetch()
        let nextUrl: string | null = null;
        let orgPages = 0;
        while (true) {
            const target = nextUrl ?? `${b.base}/orgs/acme/items`;
            const res = await fetch(target);
            expect(res.status).toBe(200);
            const body = (await res.json()) as { items: string[]; next_url: string | null };
            orgPages++;
            expect(body.items.length).toBeGreaterThan(0);
            if (orgPages < 4) {
                expect(body.next_url?.startsWith(`${b.base}/orgs/acme/items?cursor=`)).toBe(true);
                nextUrl = body.next_url;
            } else {
                expect(body.next_url).toBeNull();
                break;
            }
        }
        expect(orgPages).toBe(4);

        // 2. Required non-nullable next_offset with NO more flag: 3 data pages + empty page 4
        let offset: number | undefined;
        let dataPages = 0;
        while (true) {
            const url =
                offset !== undefined
                    ? `${b.base}/logs?offset=${offset}&limit=2`
                    : `${b.base}/logs?limit=2`;
            const res = await fetch(url);
            expect(res.status).toBe(200);
            const body = (await res.json()) as { items: string[]; next_offset: number };
            if (body.items.length === 0) {
                break;
            }
            dataPages++;
            expect(body.items).toHaveLength(2);
            offset = body.next_offset;
        }
        expect(dataPages).toBe(3);

        // Page 1 determinism: /logs?limit=2 and /logs?offset=0&limit=2 return identical Page 1
        const implicit1 = await (await fetch(`${b.base}/logs?limit=2`)).json();
        const explicit1 = await (await fetch(`${b.base}/logs?offset=0&limit=2`)).json();
        expect(explicit1).toEqual(implicit1);
    });
});

describe('pages flag parsing and validation', () => {
    it('parses valid --pages flags and rejects malformed, unsafe, or __proto__ ones', () => {
        expect(parsePageFlags(['listMachines=200', 'POST /audit-logs=50'])).toEqual({
            listMachines: 200,
            'POST /audit-logs': 50,
        });
        expect(() => parsePageFlags(['listMachines'])).toThrow(/invalid --pages/);
        expect(() => parsePageFlags(['listMachines=0'])).toThrow(/between 1 and/);
        expect(() => parsePageFlags(['listMachines=-5'])).toThrow(/positive integer/);
        expect(() => parsePageFlags(['listMachines=abc'])).toThrow(/positive integer/);
        expect(() => parsePageFlags(['listMachines=0x10'])).toThrow(/positive integer/);
        expect(() => parsePageFlags(['listMachines=1e20'])).toThrow(/positive integer/);
        expect(() => parsePageFlags(['listMachines=999999999'])).toThrow(/between 1 and/);
        // __proto__ is stored as an own property on null-prototype map so resolveOperationPages rejects it
        const protoFlag = parsePageFlags(['__proto__=10']);
        expect(Object.hasOwn(protoFlag, '__proto__')).toBe(true);
    });

    it('fails fast on unknown, __proto__, or non-paged operations', async () => {
        const ops = await loadSpec(specPath('paged'));
        expect(() => resolveOperationPages(ops, { noSuchOp: 200 })).toThrow(
            /unknown operation "noSuchOp"/,
        );
        expect(() => resolveOperationPages(ops, parsePageFlags(['__proto__=10']))).toThrow(
            /unknown operation "__proto__"/,
        );
        expect(() => resolveOperationPages(ops, { listTags: 200 })).toThrow(
            /not a paged operation/,
        );
        expect(() => resolveOperationPages(ops, { listMachines: 0 })).toThrow(/between 1 and/);
    });
});
