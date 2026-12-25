// @zenera/server run acceptance (run.accept.v1, attachments.manifest.v1, contract.output.v1; ZeneraLite
// doc/plans/agent-runtime-contract.md section 3): what lets a caller send the same turn again
// without it running twice. The caller names the run (`runId`), says what it asks with a digest
// of the input (`inputDigest`), and lists the message's files in order (`attachments`); the
// server claims the run id for that digest before any side effect (runs.ts).
//   ACCEPT_HEADER, acceptsAsync - `x-zenera-accept: async`: answer 202 with the run's status once
//                       the claim is durable, instead of streaming the run
//   REPLAY_HEADER     - `x-zenera-replay: 1` on a stream that replays a run already accepted
//   canonicalJson     - RFC 8785 for the values a digest covers (no floats beyond JS's own)
//   inputDigest       - `sha256:<hex>` of a turn's canonical input; callers compute the same
//   attachmentsOf     - the request's file list, checked against the message's parts
//   DigestInput, Attachment
import type { ResumeEntry } from '@ag-ui/core';
import type { OutputContract } from '@zenera/neo';
import { createHash } from 'node:crypto';
import { HttpError } from './http.ts';

export const ACCEPT_HEADER = 'x-zenera-accept';
export const REPLAY_HEADER = 'x-zenera-replay';

export function acceptsAsync(value: string | undefined): boolean {
    return value?.trim().toLowerCase() === 'async';
}

/** One file of a message, as the caller lists it. */
export interface Attachment {
    position: number;
    /** the staged upload (uploads.ts) holding it on this server */
    uploadId: string;
    name: string;
    mimeType?: string;
    size: number;
    /** hex */
    sha256: string;
    /** the caller's own id for the file; not part of the digest */
    artifactId?: string;
}

export type DigestInput =
    | {
          kind: 'message';
          contract?: OutputContract;
          text: string;
          attachments: readonly Pick<Attachment, 'position' | 'sha256' | 'size'>[];
      }
    | { kind: 'resume'; resume: readonly ResumeEntry[] }
    | { kind: 'retry' }
    | { kind: 'continue' };

/** JSON with object keys sorted at every level and nothing undefined: equal values, equal text. */
export function canonicalJson(value: unknown): string {
    if (value === null || typeof value !== 'object') {
        if (typeof value === 'number' && !Number.isFinite(value)) {
            throw new TypeError('a digest covers finite numbers only');
        }
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
    }
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * The digest of what a turn asks. Upload and artifact ids are left out: the same bytes staged
 * again give the same digest. A message's text is as the server reads it (its text parts joined
 * by a newline, trimmed).
 */
export function inputDigest(input: DigestInput): string {
    const body =
        input.kind === 'message'
            ? {
                  v: 1,
                  kind: 'message',
                  contract: input.contract,
                  text: input.text,
                  attachments: input.attachments.map((a) => ({
                      position: a.position,
                      sha256: a.sha256,
                      size: a.size,
                  })),
              }
            : input.kind === 'resume'
              ? {
                    v: 1,
                    kind: 'resume',
                    text: '',
                    attachments: [],
                    resume: input.resume.map((e) => ({
                        interruptId: e.interruptId,
                        status: e.status,
                        payload: e.payload,
                    })),
                }
              : input.kind === 'retry'
                ? { v: 1, kind: 'retry', text: '', attachments: [], retry: true }
                : { v: 1, kind: 'continue', text: '', attachments: [], continue: true };
    return `sha256:${createHash('sha256').update(canonicalJson(body)).digest('hex')}`;
}

const SHA256 = /^[0-9a-f]{64}$/;

function mismatch(message: string): HttpError {
    return Object.assign(new HttpError(422, message), { code: 'attachment_mismatch' });
}

/**
 * The request's `attachments`, in order, checked against the uploads its message parts name:
 * the same files in the same order, each with a size and hash. No list with no files is fine.
 */
export function attachmentsOf(body: unknown, uploads: readonly string[]): Attachment[] {
    const raw = (body as { attachments?: unknown })?.attachments;
    if (raw === undefined && !uploads.length) return [];
    if (!Array.isArray(raw)) throw mismatch('the message has files but no attachments list');
    const list = raw.map((item, i): Attachment => {
        const a = item as Partial<Attachment> | null;
        if (
            !a ||
            a.position !== i ||
            typeof a.uploadId !== 'string' ||
            typeof a.name !== 'string' ||
            !Number.isSafeInteger(a.size) ||
            (a.size as number) < 0 ||
            typeof a.sha256 !== 'string' ||
            !SHA256.test(a.sha256)
        ) {
            throw mismatch(`attachment ${i} needs position ${i}, uploadId, name, size and sha256`);
        }
        return {
            position: i,
            uploadId: a.uploadId,
            name: a.name,
            mimeType: typeof a.mimeType === 'string' ? a.mimeType : undefined,
            size: a.size as number,
            sha256: a.sha256,
            artifactId: typeof a.artifactId === 'string' ? a.artifactId : undefined,
        };
    });
    if (list.length !== uploads.length || list.some((a, i) => a.uploadId !== uploads[i])) {
        throw mismatch('the attachments list and the message’s files disagree');
    }
    return list;
}
