// ---------------------------------------------------------------------------
// The calendar API (examples/mock-apis/specs/calendar.yaml)
// ---------------------------------------------------------------------------

import { ApiError, path, type JsonClient } from './http.ts';
import { isObject } from './mail.ts';
import { parseRfc3339 } from './time.ts';
import type { Slot } from './types.ts';

const EVENT_ID = /^[a-v0-9]{5,1024}$/;

export interface CalendarEvent {
    id: string;
    status: string;
    summary: string;
    description?: string;
    start: { dateTime: string; timeZone?: string };
    end: { dateTime: string; timeZone?: string };
    attendees?: { email: string; responseStatus: string }[];
    organizer?: { email: string };
}

export interface EventInput {
    summary: string;
    description: string;
    start: { dateTime: string; timeZone: string };
    end: { dateTime: string; timeZone: string };
    attendees: { email: string; responseStatus: 'needsAction' }[];
}

export class CalendarApi {
    readonly #http: JsonClient;

    constructor(http: JsonClient) {
        this.#http = http;
    }

    /** Busy intervals per calendar id or attendee address. */
    async freeBusy(
        timeMin: string,
        timeMax: string,
        ids: string[],
    ): Promise<Record<string, Slot[]>> {
        const raw = await this.#http.query<unknown>('calendar.queryFreeBusy', '/freeBusy', {
            timeMin,
            timeMax,
            items: ids.map((id) => ({ id })),
        });
        if (!isObject(raw) || !isObject(raw.calendars)) {
            throw new ApiError('malformed', 'calendar.queryFreeBusy', 'no calendars object');
        }
        const out: Record<string, Slot[]> = {};
        for (const id of ids) {
            const entry = raw.calendars[id];
            if (!isObject(entry) || !Array.isArray(entry.busy)) {
                // A calendar the service did not answer for is unknown, not free.
                throw new ApiError('malformed', 'calendar.queryFreeBusy', `no busy list for ${id}`);
            }
            out[id] = entry.busy.map((b) => {
                if (
                    !isObject(b) ||
                    parseRfc3339(b.start) === undefined ||
                    parseRfc3339(b.end) === undefined
                ) {
                    throw new ApiError(
                        'malformed',
                        'calendar.queryFreeBusy',
                        'busy interval is not RFC 3339',
                    );
                }
                return { start: b.start as string, end: b.end as string };
            });
        }
        return out;
    }

    /**
     * Events overlapping [timeMin, timeMax), every page up to a bound. Returns
     * only a complete listing; one that cannot be completed is an error.
     */
    async listEvents(opts: { timeMin?: string; timeMax?: string; q?: string; maxPages?: number }) {
        const items: CalendarEvent[] = [];
        const tokens = new Set<string>();
        let token: string | undefined;
        const maxPages = opts.maxPages ?? 10;
        for (let page = 0; page < maxPages; page++) {
            const raw = await this.#http.get<unknown>(
                'calendar.listEvents',
                path('/calendars/{calendarId}/events', { calendarId: 'primary' }),
                {
                    timeMin: opts.timeMin,
                    timeMax: opts.timeMax,
                    q: opts.q,
                    maxResults: '250',
                    pageToken: token,
                },
            );
            if (!isObject(raw) || !Array.isArray(raw.items)) {
                throw new ApiError('malformed', 'calendar.listEvents', 'items is not an array');
            }
            items.push(...raw.items.map(parseEvent));
            // Only an absent token ends the listing. Anything else that cannot be
            // followed would make a partial listing look complete, and verification
            // would then report a booked event as missing.
            const next = raw.nextPageToken;
            if (next === undefined) return items;
            if (typeof next !== 'string' || next.length === 0 || next.length > 2048) {
                throw new ApiError(
                    'malformed',
                    'calendar.listEvents',
                    'nextPageToken is not a usable string',
                );
            }
            if (tokens.has(next)) {
                throw new ApiError(
                    'malformed',
                    'calendar.listEvents',
                    'nextPageToken repeats; the listing cannot be completed',
                );
            }
            tokens.add(next);
            token = next;
        }
        throw new ApiError(
            'malformed',
            'calendar.listEvents',
            `more than ${maxPages} pages; the listing was not completed`,
        );
    }

    async getEvent(id: string): Promise<CalendarEvent> {
        if (!EVENT_ID.test(id)) {
            throw new ApiError('forbidden', 'calendar.getEvent', 'event id has an invalid format');
        }
        return parseEvent(
            await this.#http.get<unknown>(
                'calendar.getEvent',
                path('/calendars/{calendarId}/events/{eventId}', {
                    calendarId: 'primary',
                    eventId: id,
                }),
            ),
        );
    }

    async insertEvent(input: EventInput): Promise<CalendarEvent> {
        return parseEvent(
            await this.#http.write<unknown>(
                'calendar.insertEvent',
                path('/calendars/{calendarId}/events', { calendarId: 'primary' }),
                input,
            ),
        );
    }
}

export function parseEvent(raw: unknown): CalendarEvent {
    const bad = (why: string): never => {
        throw new ApiError('malformed', 'calendar.event', why);
    };
    if (!isObject(raw)) {
        return bad('event is not an object');
    }
    if (typeof raw.id !== 'string' || !EVENT_ID.test(raw.id)) {
        bad('event id is missing or malformed');
    }
    if (typeof raw.summary !== 'string') {
        bad('summary is missing');
    }
    const when = (w: unknown, name: string) => {
        if (!isObject(w) || parseRfc3339(w.dateTime) === undefined) {
            bad(`${name}.dateTime is not RFC 3339`);
        }
        const o = w as Record<string, unknown>;
        return {
            dateTime: o.dateTime as string,
            ...(typeof o.timeZone === 'string' ? { timeZone: o.timeZone } : {}),
        };
    };
    return {
        id: raw.id as string,
        status: typeof raw.status === 'string' ? raw.status : 'confirmed',
        summary: raw.summary as string,
        ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
        start: when(raw.start, 'start'),
        end: when(raw.end, 'end'),
        ...(Array.isArray(raw.attendees)
            ? {
                  attendees: raw.attendees.filter(isObject).map((a) => ({
                      email: String(a.email ?? '').toLowerCase(),
                      responseStatus: String(a.responseStatus ?? ''),
                  })),
              }
            : {}),
        ...(isObject(raw.organizer) ? { organizer: { email: String(raw.organizer.email) } } : {}),
    };
}
