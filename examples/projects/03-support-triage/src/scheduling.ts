// ---------------------------------------------------------------------------
// Scheduling: validate what the scheduler agent extracted, then find slots
//
// The scheduler agent (an LLM with no tools) turns an email into a
// MeetingRequest and leaves out what the email does not say. This module
// decides — without a model — whether that request is complete and allowed,
// what to ask when it is not, and which slots are free.
// ---------------------------------------------------------------------------

import { addressOf, isObject } from './mail.ts';
import type { Policy } from './policy.ts';
import { formatInZone, isValidTimeZone, localParts, zonedToUtc } from './time.ts';
import type { MeetingRequest, Slot } from './types.ts';

export interface Issue {
    field: keyof MeetingRequest | 'request';
    problem: string;
    /** the question to put to the requester or operator */
    question: string;
}

export interface NormalizedRequest {
    messageId: string;
    summary: string;
    attendees: string[];
    durationMinutes: number;
    timeZone: string;
    dateFrom: string;
    dateTo: string;
    preferredTime?: string;
}

export type Validation =
    | { status: 'complete'; request: NormalizedRequest }
    | { status: 'needs_clarification'; issues: Issue[] };

const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A real calendar date in YYYY-MM-DD form. `Date.parse` rolls impossible
 * dates over ("2026-02-31" becomes 3 March), so the parsed components must
 * come back unchanged.
 */
export function isCalendarDate(v: string | undefined): v is string {
    if (!v || !DATE.test(v)) return false;
    const t = Date.parse(`${v}T00:00:00Z`);
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Parses the scheduler agent's JSON into a MeetingRequest, dropping anything malformed. */
export function parseMeetingRequest(raw: unknown, messageId: string): MeetingRequest {
    const r = isObject(raw) ? raw : {};
    const str = (v: unknown, max = 200): string | undefined =>
        typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
    return {
        messageId,
        summary: str(r.summary),
        attendees: Array.isArray(r.attendees)
            ? r.attendees
                  .filter((a): a is string => typeof a === 'string')
                  .map((a) => a.trim().toLowerCase())
            : undefined,
        durationMinutes: typeof r.durationMinutes === 'number' ? r.durationMinutes : undefined,
        timeZone: str(r.timeZone, 64),
        dateFrom: str(r.dateFrom, 10),
        dateTo: str(r.dateTo, 10),
        preferredTime: str(r.preferredTime, 5),
    };
}

/**
 * Who may be invited: anyone on an internal domain, the person who wrote the
 * email, and people on the requester's own domain. Anyone else needs a person
 * to decide, so it is a clarification rather than an invitation.
 */
export function attendeeAllowed(email: string, requester: string, policy: Policy): boolean {
    const domain = email.split('@')[1] ?? '';
    const requesterDomain = requester.split('@')[1] ?? '';
    return (
        policy.internalDomains.includes(domain) ||
        email === requester ||
        (requesterDomain !== '' &&
            domain === requesterDomain &&
            !policy.internalDomains.includes(requesterDomain))
    );
}

export function validateMeetingRequest(
    req: MeetingRequest,
    ctx: { policy: Policy; now: number; from: string },
): Validation {
    const { policy } = ctx;
    const requester = addressOf(ctx.from);
    const issues: Issue[] = [];

    if (!req.timeZone) {
        issues.push({
            field: 'timeZone',
            problem: 'no time zone given',
            question:
                'Which time zone should the meeting time be read in (for example Europe/London)?',
        });
    } else if (!isValidTimeZone(req.timeZone)) {
        issues.push({
            field: 'timeZone',
            problem: `"${req.timeZone}" is not an IANA time zone`,
            question:
                'Please confirm the time zone as a region name, for example Europe/London or America/New_York.',
        });
    }

    const d = policy.durationMinutes;
    if (req.durationMinutes === undefined) {
        issues.push({
            field: 'durationMinutes',
            problem: 'no duration given',
            question: 'How long should the meeting be?',
        });
    } else if (
        !Number.isInteger(req.durationMinutes) ||
        req.durationMinutes < d.min ||
        req.durationMinutes > d.max ||
        req.durationMinutes % d.step !== 0
    ) {
        issues.push({
            field: 'durationMinutes',
            problem: `${req.durationMinutes} minutes is outside ${d.min}-${d.max} in steps of ${d.step}`,
            question: `Meetings can be ${d.min} to ${d.max} minutes in ${d.step}-minute steps. Which length works?`,
        });
    }

    const attendees = [...new Set(req.attendees ?? [])];
    if (attendees.length === 0) {
        issues.push({
            field: 'attendees',
            problem: 'no attendees given',
            question: 'Who should attend the meeting?',
        });
    } else {
        const malformed = attendees.filter((a) => !EMAIL.test(a));
        if (malformed.length > 0) {
            issues.push({
                field: 'attendees',
                problem: `not email addresses: ${malformed.join(', ')}`,
                question: 'Please give the attendees as email addresses.',
            });
        }
        const unauthorized = attendees.filter(
            (a) => EMAIL.test(a) && !attendeeAllowed(a, requester, policy),
        );
        if (unauthorized.length > 0) {
            issues.push({
                field: 'attendees',
                problem: `not authorised to be invited automatically: ${unauthorized.join(', ')}`,
                question: `An operator has to confirm inviting ${unauthorized.join(', ')}.`,
            });
        }
        if (attendees.length > policy.maxAttendees) {
            issues.push({
                field: 'attendees',
                problem: `${attendees.length} attendees is more than ${policy.maxAttendees}`,
                question: 'Please reduce the attendee list.',
            });
        }
    }

    const fromOk = isCalendarDate(req.dateFrom);
    if (!fromOk) {
        issues.push({
            field: 'dateFrom',
            problem: req.dateFrom ? `"${req.dateFrom}" is not a real date` : 'no usable date given',
            question: 'Which day should the meeting be on?',
        });
    }
    const dateTo = req.dateTo ?? req.dateFrom;
    if (req.dateTo !== undefined && !isCalendarDate(req.dateTo)) {
        issues.push({
            field: 'dateTo',
            problem: `"${req.dateTo}" is not a real date`,
            question: 'Which days are possible?',
        });
    } else if (fromOk && dateTo && dateTo < req.dateFrom!) {
        issues.push({
            field: 'dateTo',
            problem: 'date range ends before it starts',
            question: 'Which days are possible?',
        });
    }
    if (req.preferredTime && !HHMM.test(req.preferredTime)) {
        issues.push({
            field: 'preferredTime',
            problem: `"${req.preferredTime}" is not HH:MM`,
            question: 'At what time should it start?',
        });
    }

    if (issues.length === 0) {
        const tz = req.timeZone!;
        const today = formatInZone(ctx.now, tz).slice(0, 10);
        const horizon = formatInZone(ctx.now + policy.horizonDays * 86_400_000, tz).slice(0, 10);
        if (dateTo! < today) {
            issues.push({
                field: 'dateFrom',
                problem: 'the requested date is in the past',
                question: 'Which upcoming day works?',
            });
        } else if (req.dateFrom! > horizon) {
            issues.push({
                field: 'dateFrom',
                problem: `the requested date is more than ${policy.horizonDays} days ahead`,
                question: 'Bookings that far ahead need an operator. Is an earlier date possible?',
            });
        } else if (dateTo! > horizon) {
            // Also bounds the day-by-day slot search.
            issues.push({
                field: 'dateTo',
                problem: `the date range runs more than ${policy.horizonDays} days ahead`,
                question: 'Which days within the next few weeks are possible?',
            });
        }
    }

    if (issues.length > 0) {
        return { status: 'needs_clarification', issues };
    }
    return {
        status: 'complete',
        request: {
            messageId: req.messageId,
            summary: req.summary ?? 'Customer follow-up',
            attendees,
            durationMinutes: req.durationMinutes!,
            timeZone: req.timeZone!,
            dateFrom: req.dateFrom!,
            dateTo: dateTo!,
            ...(req.preferredTime ? { preferredTime: req.preferredTime } : {}),
        },
    };
}

// --- slots -----------------------------------------------------------------

function ymd(date: string): { year: number; month: number; day: number } {
    const [year, month, day] = date.split('-').map(Number) as [number, number, number];
    return { year, month, day };
}

function hm(t: string): { hour: number; minute: number } {
    const [hour, minute] = t.split(':').map(Number) as [number, number];
    return { hour, minute };
}

function* days(from: string, to: string): Generator<string> {
    let t = Date.parse(`${from}T12:00:00Z`);
    const end = Date.parse(`${to}T12:00:00Z`);
    while (t <= end) {
        yield new Date(t).toISOString().slice(0, 10);
        t += 86_400_000;
    }
}

export const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number): boolean =>
    aStart < bEnd && bStart < aEnd;

/**
 * Free slots of `minutes` on the requested days, inside business hours as the
 * policy defines them (in the policy's zone), clear of every busy interval.
 */
export function freeSlots(
    req: NormalizedRequest,
    busy: readonly Slot[],
    policy: Policy,
    now: number,
): Slot[] {
    const intervals = busy.map((b) => [Date.parse(b.start), Date.parse(b.end)] as const);
    const out: Slot[] = [];
    const step = policy.slotStepMinutes * 60_000;
    const len = req.durationMinutes * 60_000;
    for (const day of days(req.dateFrom, req.dateTo)) {
        const open = zonedToUtc(
            { ...ymd(day), ...hm(policy.businessHours.start) },
            policy.timeZone,
        );
        const close = zonedToUtc({ ...ymd(day), ...hm(policy.businessHours.end) }, policy.timeZone);
        if (!policy.businessHours.days.includes(localParts(open, policy.timeZone).weekday)) {
            continue;
        }
        for (let s = open; s + len <= close; s += step) {
            if (s <= now) continue;
            if (intervals.some(([bs, be]) => overlaps(s, s + len, bs, be))) continue;
            out.push({
                start: formatInZone(s, req.timeZone),
                end: formatInZone(s + len, req.timeZone),
            });
        }
    }
    return out;
}

export type SlotPlan =
    | { kind: 'requested_free'; slot: Slot }
    | { kind: 'conflict'; requested: Slot; conflicts: Slot[]; alternatives: Slot[] }
    | { kind: 'outside_hours'; requested: Slot; alternatives: Slot[] }
    | { kind: 'options'; alternatives: Slot[] }
    | { kind: 'none'; reason: string };

/** Decides between the requested time, nearby alternatives, or nothing. */
export function planSlots(
    req: NormalizedRequest,
    busy: readonly Slot[],
    policy: Policy,
    now: number,
): SlotPlan {
    const free = freeSlots(req, busy, policy, now);
    const n = policy.alternatives;
    if (!req.preferredTime) {
        return free.length > 0
            ? { kind: 'options', alternatives: free.slice(0, n) }
            : { kind: 'none', reason: 'no free slot on the requested days' };
    }
    const start = zonedToUtc({ ...ymd(req.dateFrom), ...hm(req.preferredTime) }, req.timeZone);
    const end = start + req.durationMinutes * 60_000;
    const requested = {
        start: formatInZone(start, req.timeZone),
        end: formatInZone(end, req.timeZone),
    };
    const nearest = [...free]
        .sort(
            (a, b) => Math.abs(Date.parse(a.start) - start) - Math.abs(Date.parse(b.start) - start),
        )
        .slice(0, n)
        .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    if (start <= now) {
        return { kind: 'outside_hours', requested, alternatives: nearest };
    }
    const seen = new Set<string>();
    const conflicts = busy
        .filter((b) => overlaps(start, end, Date.parse(b.start), Date.parse(b.end)))
        .filter((b) => {
            const k = `${Date.parse(b.start)}-${Date.parse(b.end)}`;
            return seen.has(k) ? false : (seen.add(k), true);
        });
    if (conflicts.length > 0) {
        return { kind: 'conflict', requested, conflicts, alternatives: nearest };
    }
    if (!free.some((s) => Date.parse(s.start) === start)) {
        // Free but outside business hours, or off the slot grid but still inside hours.
        const open = zonedToUtc(
            { ...ymd(req.dateFrom), ...hm(policy.businessHours.start) },
            policy.timeZone,
        );
        const close = zonedToUtc(
            { ...ymd(req.dateFrom), ...hm(policy.businessHours.end) },
            policy.timeZone,
        );
        const weekday = localParts(start, policy.timeZone).weekday;
        if (start < open || end > close || !policy.businessHours.days.includes(weekday)) {
            return { kind: 'outside_hours', requested, alternatives: nearest };
        }
    }
    return { kind: 'requested_free', slot: requested };
}
