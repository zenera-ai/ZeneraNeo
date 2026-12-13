// ---------------------------------------------------------------------------
// The mail API (examples/mock-apis/specs/mail.yaml), read side
//
// Listing is the dangerous part of a mailbox API: it is where a client can
// loop forever or silently miss mail. So the walk is bounded (pages, items),
// a repeated token stops it, and the result says whether it is complete —
// Gym is observed to end a listing early without a nextPageToken, so
// "no more pages" and "everything" are not the same thing.
// ---------------------------------------------------------------------------

import { ApiError, path, type JsonClient } from './http.ts';
import type { MailMessage } from './types.ts';

const MESSAGE_ID = /^[0-9a-f]{16}$/;

export interface InboxListing {
    ids: string[];
    pages: number;
    /** the service's own estimate of how many messages match */
    estimate?: number;
    /** why the walk stopped */
    stoppedBecause: 'last_page' | 'page_limit' | 'item_limit' | 'repeated_token';
    /** false when the walk stopped early or saw fewer ids than the service estimated */
    complete: boolean;
    warnings: string[];
}

export interface ListOptions {
    query?: string;
    pageSize?: number;
    maxPages?: number;
    maxItems?: number;
}

export class MailApi {
    readonly #http: JsonClient;
    readonly #user: string;

    constructor(http: JsonClient, user = 'me') {
        this.#http = http;
        this.#user = user;
    }

    async listInbox(opts: ListOptions = {}): Promise<InboxListing> {
        const pageSize = Math.max(1, Math.min(opts.pageSize ?? 100, 500));
        const maxPages = Math.max(1, Math.min(opts.maxPages ?? 20, 100));
        const maxItems = Math.max(1, Math.min(opts.maxItems ?? 1000, 5000));
        const seenTokens = new Set<string>();
        const ids: string[] = [];
        const seenIds = new Set<string>();
        const warnings: string[] = [];
        let token: string | undefined;
        let estimate: number | undefined;
        let pages = 0;
        let stoppedBecause: InboxListing['stoppedBecause'] = 'last_page';

        while (true) {
            if (pages >= maxPages) {
                stoppedBecause = 'page_limit';
                break;
            }
            const page = await this.#http.get<unknown>(
                'mail.listMessages',
                path('/users/{userId}/messages', { userId: this.#user }),
                {
                    q: opts.query,
                    maxResults: String(pageSize),
                    pageToken: token,
                },
            );
            pages++;
            const parsed = parseListPage(page);
            estimate = parsed.estimate ?? estimate;
            for (const ref of parsed.ids) {
                if (seenIds.has(ref)) {
                    warnings.push(`message ${ref} listed twice; kept once`);
                    continue;
                }
                seenIds.add(ref);
                ids.push(ref);
                if (ids.length >= maxItems) {
                    break;
                }
            }
            if (ids.length >= maxItems) {
                stoppedBecause = 'item_limit';
                break;
            }
            if (!parsed.next) {
                break;
            }
            if (seenTokens.has(parsed.next) || parsed.next === token) {
                stoppedBecause = 'repeated_token';
                warnings.push('the service repeated a page token; listing stopped');
                break;
            }
            seenTokens.add(parsed.next);
            token = parsed.next;
        }
        if (estimate !== undefined && ids.length < estimate && stoppedBecause === 'last_page') {
            warnings.push(
                `the service estimated ${estimate} messages but listed ${ids.length}; the listing may be truncated`,
            );
        }
        return {
            ids,
            pages,
            estimate,
            stoppedBecause,
            complete:
                stoppedBecause === 'last_page' &&
                (estimate === undefined || ids.length >= estimate),
            warnings,
        };
    }

    async getMessage(id: string): Promise<MailMessage> {
        if (!MESSAGE_ID.test(id)) {
            throw new ApiError('forbidden', 'mail.getMessage', 'message id is not 16 hex digits');
        }
        const raw = await this.#http.get<unknown>(
            'mail.getMessage',
            path('/users/{userId}/messages/{id}', { userId: this.#user, id }),
            { format: 'full' },
        );
        const message = parseMessage(raw);
        if (message.id !== id) {
            throw new ApiError(
                'malformed',
                'mail.getMessage',
                `asked for ${id}, got ${message.id}`,
            );
        }
        return message;
    }

    async send(input: { to: string[]; subject: string; body: string; threadId?: string }) {
        return parseMessage(
            await this.#http.write<unknown>(
                'mail.sendMessage',
                path('/users/{userId}/messages/send', { userId: this.#user }),
                input,
            ),
        );
    }
}

export function parseListPage(raw: unknown): { ids: string[]; next?: string; estimate?: number } {
    if (!isObject(raw)) {
        throw new ApiError('malformed', 'mail.listMessages', 'page is not an object');
    }
    const messages = raw.messages ?? [];
    if (!Array.isArray(messages)) {
        throw new ApiError('malformed', 'mail.listMessages', 'messages is not an array');
    }
    const ids: string[] = [];
    for (const m of messages) {
        if (!isObject(m) || typeof m.id !== 'string' || !MESSAGE_ID.test(m.id)) {
            throw new ApiError(
                'malformed',
                'mail.listMessages',
                'a message reference has no valid id',
            );
        }
        ids.push(m.id);
    }
    const next = raw.nextPageToken;
    if (
        next !== undefined &&
        (typeof next !== 'string' || next.length === 0 || next.length > 2048)
    ) {
        throw new ApiError(
            'malformed',
            'mail.listMessages',
            'nextPageToken is not a usable string',
        );
    }
    const estimate =
        typeof raw.resultSizeEstimate === 'number' && raw.resultSizeEstimate >= 0
            ? raw.resultSizeEstimate
            : undefined;
    return { ids, next: next as string | undefined, estimate };
}

/** Checks the fields the triage relies on; anything else in the body is ignored. */
export function parseMessage(raw: unknown): MailMessage {
    const bad = (why: string): never => {
        throw new ApiError('malformed', 'mail.getMessage', why);
    };
    if (!isObject(raw)) {
        return bad('message is not an object');
    }
    for (const field of ['id', 'threadId', 'snippet', 'internalDate', 'from', 'subject'] as const) {
        if (typeof raw[field] !== 'string') {
            bad(`field ${field} is missing or not a string`);
        }
    }
    if (!MESSAGE_ID.test(raw.id as string)) {
        bad('id is not 16 hex digits');
    }
    if (!Array.isArray(raw.to) || raw.to.some((t) => typeof t !== 'string')) {
        bad('to is not a list of addresses');
    }
    if (!/^\d{13}$/.test(raw.internalDate as string)) {
        bad('internalDate is not epoch milliseconds');
    }
    return {
        id: raw.id as string,
        threadId: raw.threadId as string,
        labelIds: Array.isArray(raw.labelIds) ? raw.labelIds.map(String) : [],
        snippet: (raw.snippet as string).slice(0, 2000),
        internalDate: raw.internalDate as string,
        from: (raw.from as string).slice(0, 320),
        to: (raw.to as string[]).slice(0, 50),
        ...(Array.isArray(raw.cc) ? { cc: raw.cc.map(String).slice(0, 50) } : {}),
        subject: (raw.subject as string).slice(0, 998),
        ...(typeof raw.unread === 'boolean' ? { unread: raw.unread } : {}),
    };
}

export function isObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `"Dana Kim <dana@acme.example.org>"` → `dana@acme.example.org` (lower-cased). */
export function addressOf(from: string): string {
    const m = /<([^<>\s]+@[^<>\s]+)>/.exec(from) ?? /([^\s<>"]+@[^\s<>"]+)/.exec(from);
    return (m?.[1] ?? from).trim().toLowerCase();
}
