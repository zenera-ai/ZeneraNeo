// packages/gym/src/pages.ts
//
// Stateless, offline multi-page generator for paged operations configured to serve
// a chosen number of pages (e.g., 200 or 1000) without LLM calls or cross-request memory.
// Main: `parsePageFlags`, `resolveOperationPages`, `limiterCapsFor`, `compilePagePlans`,
//       `generatePage`, `encodePageCursor`.
// Used by: `server.ts`, `command.ts`.

import { createHash } from 'node:crypto';
import { sample } from './fake.ts';
import {
    encodePageCursor,
    endedMoreValue,
    getSentToken,
    MAX_CONFIGURED_PAGES,
    parsePageFromToken,
    unwrapToken,
    type Paging,
} from './paging.ts';
import {
    allowsNull,
    findPropertyPath,
    propertySchemaAt,
    resolve,
    schemaTypes,
    unwrapNonNull,
    type PropertyPath,
    type Schema,
} from './schema.ts';
import { called, SpecError, type Operation } from './spec.ts';

export { encodePageCursor, MAX_CONFIGURED_PAGES };

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Parses `--pages <op>=<count>` CLI flags into a null-prototype `{ target: pages }` map.
 * Splits on the last `=` so paths carrying pinned queries (`POST /x?a=b=200`) still parse.
 */
export function parsePageFlags(flags: readonly string[] | undefined): Record<string, number> {
    const out = Object.create(null) as Record<string, number>;
    for (const raw of flags ?? []) {
        const eq = raw.lastIndexOf('=');
        if (eq <= 0 || eq === raw.length - 1) {
            throw new SpecError(
                `invalid --pages value "${raw}"`,
                'use <operationId>=<pages> (for example --pages listMachines=200)',
            );
        }
        const target = raw.slice(0, eq).trim();
        const rawCount = raw.slice(eq + 1).trim();
        if (!target || !/^\d+$/.test(rawCount)) {
            throw new SpecError(
                `--pages "${raw}" must name an operation and a positive integer page count`,
                'for example --pages listMachines=200',
            );
        }
        const count = Number(rawCount);
        if (!Number.isSafeInteger(count) || count < 1 || count > MAX_CONFIGURED_PAGES) {
            throw new SpecError(
                `--pages "${raw}" page count must be an integer between 1 and ${MAX_CONFIGURED_PAGES}`,
                'for example --pages listMachines=200',
            );
        }
        out[target] = count;
    }
    return out;
}

/**
 * Resolves configured per-operation page counts into a map keyed by `Operation.key`.
 * Explicit `overrides` (`ServerOptions.pages` / `--pages`) win over `x-gym-pages`.
 */
export function resolveOperationPages(
    operations: readonly Operation[],
    overrides?: Readonly<Record<string, number>>,
): Map<string, number> {
    const resolved = new Map<string, number>();

    for (const op of operations) {
        if (op.pages !== undefined) {
            assertValidPages(op, op.pages);
            resolved.set(op.key, op.pages);
        }
    }
    for (const [target, count] of Object.entries(overrides ?? {})) {
        const op = findOperation(operations, target);
        assertValidPages(op, count);
        resolved.set(op.key, count);
    }
    return resolved;
}

/**
 * Per-operation `PaginationLimiter` caps derived from `resolvedPages`.
 * Operations with a required non-nullable `next` field and no `more` flag need
 * one extra sentinel page (`N + 1` with empty items) so page `N` keeps its data.
 */
export function limiterCapsFor(
    operations: readonly Operation[],
    resolvedPages: ReadonlyMap<string, number>,
): Map<string, number> {
    const caps = new Map<string, number>();
    for (const op of operations) {
        const count = resolvedPages.get(op.key);
        if (count === undefined) {
            continue;
        }
        const needsSentinel =
            Boolean(op.paging?.nextRequired) && !op.paging?.nextNullable && !op.paging?.more;
        caps.set(op.key, needsSentinel ? count + 1 : count);
    }
    return caps;
}

function assertValidPages(op: Operation, count: number): void {
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_CONFIGURED_PAGES) {
        throw new SpecError(
            `${op.operationId}: page count must be an integer between 1 and ${MAX_CONFIGURED_PAGES}, got ${String(count)}`,
        );
    }
    if (!op.paging) {
        throw new SpecError(
            `${op.operationId} (${op.method.toUpperCase()} ${called(op)}) is not a paged operation`,
            'only operations with a recognized pagination parameter and response envelope can set a page count',
        );
    }
    if (!op.success.schema) {
        throw new SpecError(`${op.operationId} has no response schema to generate pages for`);
    }
}

function findOperation(operations: readonly Operation[], target: string): Operation {
    const trimmed = target.trim();
    let matches = operations.filter((o) => o.operationId === trimmed || o.key === trimmed);
    if (matches.length === 0) {
        const space = trimmed.indexOf(' ');
        if (space > 0) {
            const method = trimmed.slice(0, space).toLowerCase();
            const path = trimmed.slice(space + 1).trim();
            matches = operations.filter(
                (o) => o.method === method && (o.path === path || called(o) === path),
            );
        }
    }
    if (matches.length === 0) {
        const paged = operations
            .filter((o) => o.paging)
            .map((o) => `${o.operationId} (${o.method.toUpperCase()} ${called(o)})`);
        throw new SpecError(
            `unknown operation "${target}" in pages configuration`,
            paged.length > 0
                ? `paged operations in this spec: ${paged.join(', ')}`
                : 'this spec has no paged operations',
        );
    }
    if (matches.length > 1) {
        const choices = matches.map((o) => `${o.method.toUpperCase()} ${called(o)} (${o.key})`);
        throw new SpecError(
            `ambiguous operation "${target}" matches ${matches.length} operations`,
            `disambiguate with one of: ${choices.join(', ')}`,
        );
    }
    return matches[0]!;
}

// ---------------------------------------------------------------------------
// Precompiled schema plan (computed once at startup, reused on every request)
// ---------------------------------------------------------------------------

export interface PagePlan {
    readonly operation: Operation;
    readonly paging: Paging;
    readonly totalPages: number;
    readonly rootSchema: Schema;
    readonly rootDefs: Record<string, Schema>;
    readonly itemsLoc?: PropertyPath;
    readonly itemSchema: Schema;
    readonly nextLoc?: PropertyPath;
    readonly nextLeaf?: Schema;
    readonly nextNullable: boolean;
    readonly moreLoc?: PropertyPath;
}

export function compilePagePlan(operation: Operation, totalPages: number): PagePlan {
    const paging = operation.paging!;
    const rootSchema = operation.success.schema!;
    const rootDefs = isObject(rootSchema.$defs) ? (rootSchema.$defs as Record<string, Schema>) : {};
    const itemsLoc = paging.items ? findPropertyPath(rootSchema, paging.items) : undefined;
    const nextLoc = paging.next ? findPropertyPath(rootSchema, paging.next) : undefined;
    const moreLoc = paging.more ? findPropertyPath(rootSchema, paging.more) : undefined;

    return {
        operation,
        paging,
        totalPages,
        rootSchema,
        rootDefs,
        itemsLoc,
        itemSchema: itemsLoc && isObject(itemsLoc.schema.items) ? itemsLoc.schema.items : {},
        nextLoc,
        nextLeaf: nextLoc ? unwrapNonNull(nextLoc.schema, rootSchema) : undefined,
        nextNullable: Boolean(
            paging.nextNullable || (nextLoc && allowsNull(nextLoc.schema, rootSchema)),
        ),
        moreLoc,
    };
}

export function compilePagePlans(
    operations: readonly Operation[],
    resolvedPages: ReadonlyMap<string, number>,
): Map<string, PagePlan> {
    const plans = new Map<string, PagePlan>();
    for (const op of operations) {
        const count = resolvedPages.get(op.key);
        if (count !== undefined) {
            plans.set(op.key, compilePagePlan(op, count));
        }
    }
    return plans;
}

// ---------------------------------------------------------------------------
// Stateless page generation
// ---------------------------------------------------------------------------

export interface PageRequest {
    pathname: string;
    origin: string;
    query: URLSearchParams;
    body: unknown;
    seed: number;
}

export interface GeneratedPage {
    value: unknown;
    page: number;
    totalPages: number;
    pastEnd: boolean;
}

const DEFAULT_PAGE_ITEMS = 2;
const MAX_PAGE_ITEMS = 500;
const PAGE_NUMBER_PARAMS = new Set(['page', 'pagenumber']);
const ZERO_PAGE_PARAMS = new Set(['pageindex']);

const squash = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Generates one page of a precompiled paged operation deterministically, without
 * network access and without retaining state between requests.
 */
export function generatePage(plan: PagePlan, req: PageRequest): GeneratedPage {
    const pageSize = requestedSize(req.query, req.body, plan.paging, plan.itemsLoc?.schema);
    const sent = getSentToken(req.query, req.body, plan.paging);
    const pos = resolvePosition(sent, plan.paging, plan.totalPages, pageSize);

    const pageSeed = deriveSeed(req.seed, plan.operation.key, pos.page);
    const sampled = sample(plan.rootSchema, plan.rootDefs, pageSeed);
    const envelope: Record<string, unknown> = isObject(sampled) ? sampled : {};

    writeItems(plan, envelope, pos.pastEnd, pageSize, pageSeed);
    writePagingFields(plan, envelope, pos, req, pageSeed);

    return { value: envelope, page: pos.page, totalPages: plan.totalPages, pastEnd: pos.pastEnd };
}

function writeItems(
    plan: PagePlan,
    envelope: Record<string, unknown>,
    pastEnd: boolean,
    pageSize: number,
    pageSeed: number,
): void {
    if (!plan.itemsLoc || !plan.paging.items) {
        return;
    }
    const parent = ensureParent(envelope, plan.itemsLoc.path, plan, pageSeed);
    if (pastEnd) {
        parent[plan.paging.items] = [];
        return;
    }
    const count = clampItemCount(pageSize, plan.itemsLoc.schema);
    parent[plan.paging.items] = Array.from({ length: count }, (_, i) =>
        sample(plan.itemSchema, plan.rootDefs, deriveSeed(pageSeed, 'item', i)),
    );
}

function writePagingFields(
    plan: PagePlan,
    envelope: Record<string, unknown>,
    pos: Position,
    req: PageRequest,
    pageSeed: number,
): void {
    const hasMore = !pos.pastEnd && pos.page < plan.totalPages;

    if (plan.moreLoc && plan.paging.more) {
        const parent = ensureParent(envelope, plan.moreLoc.path, plan, pageSeed);
        const endedVal = endedMoreValue(plan.paging.more);
        parent[plan.paging.more] = hasMore ? !endedVal : endedVal;
    }

    if (!plan.nextLoc || !plan.nextLeaf || !plan.paging.next) {
        return;
    }
    const parent = ensureParent(envelope, plan.nextLoc.path, plan, pageSeed);
    const mustEmitToken = hasMore || (!plan.nextNullable && plan.paging.nextRequired);

    if (mustEmitToken) {
        parent[plan.paging.next] = formatNextToken(plan, req, pos.page + 1, pos.nextOffset);
    } else if (plan.nextNullable) {
        parent[plan.paging.next] = null;
    } else {
        delete parent[plan.paging.next];
    }
}

// ---------------------------------------------------------------------------
// Position math & token formatting
// ---------------------------------------------------------------------------

interface Position {
    page: number;
    pastEnd: boolean;
    /** Numeric next offset or page number for offset-style APIs. */
    nextOffset: number;
}

function resolvePosition(
    sent: string | undefined,
    paging: Paging,
    totalPages: number,
    pageSize: number,
): Position {
    if (paging.style === 'cursor') {
        if (sent === undefined) {
            return { page: 1, pastEnd: false, nextOffset: 2 };
        }
        const decoded = parsePageFromToken(unwrapToken(sent, paging.param), 'cursor');
        if (decoded === undefined || decoded < 1 || decoded > totalPages) {
            return { page: totalPages + 1, pastEnd: true, nextOffset: totalPages + 2 };
        }
        return { page: decoded, pastEnd: false, nextOffset: decoded + 1 };
    }

    const paramKind = squash(paging.param);
    if (PAGE_NUMBER_PARAMS.has(paramKind)) {
        if (sent === undefined) {
            return { page: 1, pastEnd: false, nextOffset: 2 };
        }
        const n = parseNonNegativeInt(sent);
        if (n === undefined || n < 1 || n > totalPages) {
            return { page: totalPages + 1, pastEnd: true, nextOffset: totalPages + 2 };
        }
        return { page: n, pastEnd: false, nextOffset: n + 1 };
    }
    if (ZERO_PAGE_PARAMS.has(paramKind)) {
        if (sent === undefined) {
            return { page: 1, pastEnd: false, nextOffset: 1 };
        }
        const n = parseNonNegativeInt(sent);
        if (n === undefined || n >= totalPages) {
            return { page: totalPages + 1, pastEnd: true, nextOffset: totalPages + 1 };
        }
        return { page: n + 1, pastEnd: false, nextOffset: n + 1 };
    }

    const step = Math.max(1, pageSize);
    if (sent === undefined) {
        return { page: 1, pastEnd: false, nextOffset: step };
    }
    const offset = parseNonNegativeInt(sent);
    if (offset === undefined) {
        return { page: totalPages + 1, pastEnd: true, nextOffset: (totalPages + 1) * step };
    }
    const page = Math.floor(offset / step) + 1;
    if (page > totalPages) {
        return { page: totalPages + 1, pastEnd: true, nextOffset: (totalPages + 1) * step };
    }
    return { page, pastEnd: false, nextOffset: page * step };
}

function formatNextToken(
    plan: PagePlan,
    req: PageRequest,
    nextPage: number,
    nextOffset: number,
): string | number {
    const types = schemaTypes(plan.nextLeaf!);
    if (types.includes('integer') || types.includes('number')) {
        return plan.paging.style === 'offset' ? nextOffset : nextPage;
    }
    const raw = plan.paging.style === 'offset' ? String(nextOffset) : encodePageCursor(nextPage);
    const fmt = plan.nextLeaf!.format;
    if (fmt === 'uri' || fmt === 'url' || fmt === 'uri-reference') {
        const safePath = req.pathname
            .split('/')
            .map((seg) => encodeURIComponent(decodeSegment(seg)))
            .join('/');
        const built = new URL(safePath, req.origin);
        for (const [k, v] of Object.entries(plan.operation.fixed ?? {})) {
            built.searchParams.set(k, v);
        }
        built.searchParams.set(plan.paging.param, raw);
        return fmt === 'uri-reference' ? `${built.pathname}${built.search}` : built.toString();
    }
    return raw;
}

function requestedSize(
    query: URLSearchParams,
    body: unknown,
    paging: Paging,
    itemsSchema: Schema | undefined,
): number {
    const fallback = clampItemCount(DEFAULT_PAGE_ITEMS, itemsSchema);
    if (!paging.size) {
        return fallback;
    }
    const fromQuery = query.get(paging.size);
    const fromBody =
        isObject(body) && Object.hasOwn(body, paging.size) ? body[paging.size] : undefined;
    const raw = paging.paramIn === 'body' ? (fromBody ?? fromQuery) : (fromQuery ?? fromBody);
    if (raw === undefined || raw === null || raw === '') {
        return fallback;
    }
    const parsed =
        typeof raw === 'number'
            ? Number.isSafeInteger(raw) && raw >= 1
                ? raw
                : undefined
            : typeof raw === 'string'
              ? parseNonNegativeInt(raw.trim())
              : undefined;
    return parsed !== undefined && parsed >= 1 ? clampItemCount(parsed, itemsSchema) : fallback;
}

function clampItemCount(wanted: number, itemsSchema: Schema | undefined): number {
    const rawMax =
        typeof itemsSchema?.maxItems === 'number' ? itemsSchema.maxItems : MAX_PAGE_ITEMS;
    const max = Math.max(0, Math.min(rawMax, MAX_PAGE_ITEMS));
    if (max === 0) {
        return 0;
    }
    const rawMin = typeof itemsSchema?.minItems === 'number' ? itemsSchema.minItems : 1;
    const min = Math.max(0, Math.min(rawMin, max));
    return Math.max(min, Math.min(wanted, max));
}

function ensureParent(
    root: Record<string, unknown>,
    path: readonly string[],
    plan: PagePlan,
    seed: number,
): Record<string, unknown> {
    let cursor: Record<string, unknown> = root;
    let schemaNode = resolve(plan.rootSchema, plan.rootSchema) ?? plan.rootSchema;

    for (let i = 0; i < path.length - 1; i++) {
        const key = path[i]!;
        const nextSchema = propertySchemaAt(schemaNode, key, plan.rootSchema);
        if (!isObject(cursor[key])) {
            const built = nextSchema
                ? sample(nextSchema, plan.rootDefs, deriveSeed(seed, key, i))
                : {};
            cursor[key] = isObject(built) ? built : {};
        }
        cursor = cursor[key] as Record<string, unknown>;
        schemaNode = nextSchema ?? {};
    }
    return cursor;
}

function parseNonNegativeInt(raw: string): number | undefined {
    if (!/^\d+$/.test(raw)) {
        return undefined;
    }
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : undefined;
}

function decodeSegment(seg: string): string {
    try {
        return decodeURIComponent(seg);
    } catch {
        return seg;
    }
}

function deriveSeed(...parts: readonly (string | number)[]): number {
    const digest = createHash('sha256').update(JSON.stringify(parts)).digest();
    return digest.readUInt32BE(0) % (2 ** 31 - 1) || 1;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
