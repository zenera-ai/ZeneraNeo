/**
 * Portable output contracts for @zenera/neo, used by the kernel, runner and HTTP server.
 * parseContract checks the bounded v1 schema and file manifest; outputParameters describes final_output;
 * validateOutcome checks model arguments without executing user-provided schema code.
 */
import { isDeepStrictEqual } from 'node:util';
import type { JsonSchema } from './types.ts';

export interface OutputContract {
    version: 1;
    schema: Record<string, unknown>;
    allowSkip: boolean;
    maxRepairs: number;
    maxModelCalls: number;
    itemId: string;
    attemptId: string;
    fresh: boolean;
    files?: {
        inputs?: { id: string; name: string; path: string }[];
        outputSchema?: Record<string, unknown>;
    };
}

export type WorkOutcome =
    { kind: 'result'; value: unknown; files?: string[] } | { kind: 'skip'; reason: string };

type Schema = Record<string, unknown>;
function object(v: unknown): v is Schema {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function only(v: Schema, keys: string[]): boolean {
    return Object.keys(v).every((k) => keys.includes(k));
}

function bounded(v: unknown, min: number, max: number): boolean {
    return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function id(v: unknown): boolean {
    return typeof v === 'string' && v.trim().length > 0 && v.length <= 128;
}

export const CHANNEL_FILE_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export const CHANNEL_FILE_BYTES = 20 * 1024 * 1024;
export const CHANNEL_FILE_COUNT = 10;

function validFiles(files: unknown, itemId: unknown, compiled: unknown): boolean {
    if (!object(files) || !only(files, ['inputs', 'outputSchema'])) return false;
    if (files.inputs !== undefined) {
        if (!Array.isArray(files.inputs) || files.inputs.length > CHANNEL_FILE_COUNT) return false;
        const ids = new Set<string>();
        for (const input of files.inputs) {
            if (
                !object(input) ||
                !only(input, ['id', 'name', 'path']) ||
                typeof input.id !== 'string' ||
                !CHANNEL_FILE_ID.test(input.id) ||
                ids.has(input.id) ||
                typeof input.name !== 'string' ||
                !input.name.trim() ||
                input.name.length > 255 ||
                typeof itemId !== 'string' ||
                !/^[\w-][\w.-]*$/.test(itemId) ||
                typeof input.path !== 'string'
            )
                return false;
            const name = input.name.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '') || 'file';
            if (input.path !== `inputs/${itemId}/${input.id}/${name}`) return false;
            ids.add(input.id);
        }
    }
    if (files.outputSchema === undefined) return true;
    if (
        !object(files.outputSchema) ||
        Buffer.byteLength(JSON.stringify(files.outputSchema)) > 16384
    )
        return false;
    const schema = structuredClone(files.outputSchema);
    function compile(s: unknown, depth: number): boolean {
        if (!object(s) || depth > 8) return false;
        if (s.type === 'file') {
            if (
                !only(s, ['type', 'accept', 'maxSize']) ||
                (s.maxSize !== undefined && !bounded(s.maxSize, 1, CHANNEL_FILE_BYTES)) ||
                (s.accept !== undefined &&
                    (!Array.isArray(s.accept) ||
                        !s.accept.length ||
                        !s.accept.every(
                            (t) => typeof t === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(t),
                        )))
            )
                return false;
            s.type = 'string';
            delete s.accept;
            delete s.maxSize;
        } else if (s.type === 'object') {
            return (
                object(s.properties) &&
                Object.values(s.properties).every((v) => compile(v, depth + 1))
            );
        } else if (s.type === 'array') return compile(s.items, depth + 1);
        return true;
    }
    return compile(schema, 0) && isDeepStrictEqual(schema, compiled);
}

export function parseContract(v: unknown): OutputContract {
    let nodes = 0;
    function schema(s: unknown, depth: number): boolean {
        if (depth > 8 || ++nodes > 1024 || !object(s)) return false;
        if (s.type === 'object') {
            const p = s.properties;
            const required = s.required === undefined ? [] : s.required;
            return (
                only(s, ['type', 'properties', 'required', 'additionalProperties']) &&
                s.additionalProperties === false &&
                object(p) &&
                Array.isArray(required) &&
                required.length <= 1024 &&
                new Set(required).size === required.length &&
                required.every((k) => typeof k === 'string' && Object.hasOwn(p, k)) &&
                Object.entries(p).every(
                    ([k, child]) =>
                        !['__proto__', 'constructor', 'prototype'].includes(k) &&
                        schema(child, depth + 1),
                )
            );
        }
        if (s.type === 'array') return only(s, ['type', 'items']) && schema(s.items, depth + 1);
        return (
            only(s, ['type']) &&
            ['string', 'number', 'integer', 'boolean'].some((t) => t === s.type)
        );
    }
    if (
        !object(v) ||
        !only(v, [
            'version',
            'schema',
            'allowSkip',
            'maxRepairs',
            'maxModelCalls',
            'itemId',
            'attemptId',
            'fresh',
            'files',
        ]) ||
        v.version !== 1 ||
        !id(v.itemId) ||
        !id(v.attemptId) ||
        typeof v.allowSkip !== 'boolean' ||
        typeof v.fresh !== 'boolean' ||
        !bounded(v.maxRepairs, 0, 10) ||
        !bounded(v.maxModelCalls, 1, 100) ||
        !schema(v.schema, 0) ||
        Buffer.byteLength(JSON.stringify(v.schema)) > 16384 ||
        (v.files !== undefined && !validFiles(v.files, v.itemId, v.schema))
    ) {
        throw new TypeError('invalid v1 output contract or unsupported schema');
    }
    return structuredClone(v) as unknown as OutputContract;
}

export function outputParameters(c: OutputContract): JsonSchema {
    return {
        type: 'object',
        properties: {
            kind: { type: 'string', enum: c.allowSkip ? ['result', 'skip'] : ['result'] },
            value: c.schema,
            ...(c.allowSkip ? { reason: { type: 'string' } } : {}),
        },
        required: c.allowSkip ? ['kind'] : ['kind', 'value'],
        additionalProperties: false,
    };
}

function matches(s: Schema, v: unknown): boolean {
    switch (s.type) {
        case 'object': {
            const p = s.properties as Record<string, Schema>;
            return (
                object(v) &&
                ((s.required ?? []) as string[]).every((k) => Object.hasOwn(v, k)) &&
                Object.entries(v).every(([k, child]) => Object.hasOwn(p, k) && matches(p[k], child))
            );
        }
        case 'array':
            return Array.isArray(v) && v.every((child) => matches(s.items as Schema, child));
        case 'number':
            return Number.isFinite(v);
        case 'integer':
            return Number.isSafeInteger(v);
        default:
            return typeof v === s.type;
    }
}

export function validateOutcome(c: OutputContract, args: unknown): args is WorkOutcome {
    if (!object(args)) return false;
    if (args.kind === 'skip') {
        return (
            c.allowSkip &&
            only(args, ['kind', 'reason']) &&
            typeof args.reason === 'string' &&
            args.reason.trim().length > 0 &&
            args.reason.trim().length <= 1000
        );
    }
    return args.kind === 'result' && only(args, ['kind', 'value']) && matches(c.schema, args.value);
}
