import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPolicy } from '../../src/policy.ts';
import { PROJECT } from '../../src/runtime.ts';
import {
    attendeeAllowed,
    isCalendarDate,
    parseMeetingRequest,
    planSlots,
    validateMeetingRequest,
    type NormalizedRequest,
} from '../../src/scheduling.ts';
import type { MeetingRequest } from '../../src/types.ts';

const policy = loadPolicy(join(PROJECT, 'config/policy.json'));
// Friday 2026-07-10 10:00 London; the next week is Mon 13 .. Fri 17 July (BST, UTC+1).
const NOW = Date.parse('2026-07-10T09:00:00Z');
const FROM = 'Dana Wu <dana@initech.example.net>';
const base: MeetingRequest = {
    messageId: '0123456789abcdef',
    summary: 'Onboarding review',
    attendees: ['dana@initech.example.net', 'maya.okafor@helio.example.com'],
    durationMinutes: 45,
    timeZone: 'Europe/London',
    dateFrom: '2026-07-14',
    preferredTime: '14:00',
};
const validate = (patch: Partial<MeetingRequest>) =>
    validateMeetingRequest({ ...base, ...patch }, { policy, now: NOW, from: FROM });
const fields = (patch: Partial<MeetingRequest>) => {
    const v = validate(patch);
    return v.status === 'needs_clarification' ? v.issues.map((i) => i.field) : [];
};

describe('parseMeetingRequest', () => {
    it('keeps what is there and drops what is malformed', () => {
        const r = parseMeetingRequest(
            {
                summary: '  Call ',
                attendees: ['A@X.example', 3],
                durationMinutes: '30',
                timeZone: '',
            },
            'id',
        );
        expect(r).toEqual({
            messageId: 'id',
            summary: 'Call',
            attendees: ['a@x.example'],
            durationMinutes: undefined,
            timeZone: undefined,
            dateFrom: undefined,
            dateTo: undefined,
            preferredTime: undefined,
        });
        expect(parseMeetingRequest(null, 'id').attendees).toBeUndefined();
    });
});

describe('validateMeetingRequest', () => {
    it('accepts a complete request', () => {
        const v = validate({});
        expect(v.status).toBe('complete');
        if (v.status === 'complete') expect(v.request.dateTo).toBe('2026-07-14');
    });

    it.each([
        ['missing time zone (S12)', { timeZone: undefined }, 'timeZone'],
        ['invalid time zone', { timeZone: 'PST' }, 'timeZone'],
        ['missing duration', { durationMinutes: undefined }, 'durationMinutes'],
        ['duration off the grid (S13)', { durationMinutes: 50 }, 'durationMinutes'],
        ['duration too long (S13)', { durationMinutes: 480 }, 'durationMinutes'],
        ['negative duration (S13)', { durationMinutes: -30 }, 'durationMinutes'],
        ['missing attendees (S14)', { attendees: [] }, 'attendees'],
        ['malformed attendee', { attendees: ['dana at initech'] }, 'attendees'],
        ['an outsider attendee', { attendees: ['eve@evil.example.com'] }, 'attendees'],
        [
            'too many attendees',
            { attendees: Array.from({ length: 9 }, (_, i) => `p${i}@helio.example.com`) },
            'attendees',
        ],
        ['missing date', { dateFrom: undefined }, 'dateFrom'],
        ['date in the past', { dateFrom: '2026-07-01' }, 'dateFrom'],
        ['date beyond the horizon', { dateFrom: '2026-12-01' }, 'dateFrom'],
        ['range that ends before it starts', { dateTo: '2026-07-13' }, 'dateTo'],
        // review: Date.parse rolls impossible dates over instead of failing
        ['an impossible start date', { dateFrom: '2026-02-31' }, 'dateFrom'],
        ['month 13', { dateFrom: '2026-13-01' }, 'dateFrom'],
        ['an impossible end date', { dateTo: '2026-07-32' }, 'dateTo'],
        ['an end date that is not a date', { dateTo: 'next week' }, 'dateTo'],
        ['29 February in a common year', { dateTo: '2027-02-29' }, 'dateTo'],
        ['a range that runs past the horizon', { dateTo: '2099-12-31' }, 'dateTo'],
        ['bad time', { preferredTime: '2pm' }, 'preferredTime'],
    ])('asks for clarification: %s', (_, patch, field) => {
        expect(fields(patch as Partial<MeetingRequest>)).toContain(field);
    });

    it('names an impossible date as such, not as a past or distant one', () => {
        const v = validate({ dateFrom: '2026-07-14', dateTo: '2026-06-31' });
        expect(v.status).toBe('needs_clarification');
        if (v.status === 'needs_clarification')
            expect(v.issues).toContainEqual(
                expect.objectContaining({
                    field: 'dateTo',
                    problem: '"2026-06-31" is not a real date',
                }),
            );
        const w = validate({ dateFrom: '2026-09-31' });
        if (w.status === 'needs_clarification')
            expect(w.issues[0]!.problem).toBe('"2026-09-31" is not a real date');
        else expect.fail('2026-09-31 was accepted');
    });

    it('accepts a real leap day and a range inside the horizon', () => {
        expect(validate({ dateFrom: '2026-07-14', dateTo: '2026-07-20' }).status).toBe('complete');
        expect(isCalendarDate('2028-02-29')).toBe(true);
        expect(isCalendarDate('2026-02-29')).toBe(false);
        expect(isCalendarDate('2026-02-31')).toBe(false);
        expect(isCalendarDate(undefined)).toBe(false);
    });

    it('reports every problem at once, each with a question', () => {
        const v = validate({
            timeZone: undefined,
            durationMinutes: undefined,
            attendees: undefined,
        });
        expect(v.status).toBe('needs_clarification');
        if (v.status === 'needs_clarification') {
            expect(v.issues.map((i) => i.field)).toEqual([
                'timeZone',
                'durationMinutes',
                'attendees',
            ]);
            expect(
                v.issues.every((i) => i.question.endsWith('?') || i.question.endsWith('.')),
            ).toBe(true);
        }
    });
});

describe('attendeeAllowed', () => {
    const requester = 'dana@initech.example.net';
    it.each([
        ['maya.okafor@helio.example.com', true],
        ['dana@initech.example.net', true],
        ['cto@initech.example.net', true],
        ['eve@evil.example.com', false],
    ])('%s -> %s', (email, allowed) => {
        expect(attendeeAllowed(email, requester, policy)).toBe(allowed);
    });

    it('an internal requester cannot widen the internal domain to outsiders', () => {
        expect(attendeeAllowed('eve@evil.example.com', 'tom.reyes@helio.example.com', policy)).toBe(
            false,
        );
    });
});

describe('planSlots', () => {
    const req: NormalizedRequest = {
        messageId: 'x',
        summary: 'Review',
        attendees: ['dana@initech.example.net'],
        durationMinutes: 60,
        timeZone: 'Europe/London',
        dateFrom: '2026-07-15',
        dateTo: '2026-07-15',
        preferredTime: '10:00',
    };
    const incident = { start: '2026-07-15T10:00:00+01:00', end: '2026-07-15T11:00:00+01:00' };

    it('books the requested time when it is free (S11)', () => {
        expect(planSlots(req, [], policy, NOW)).toEqual({
            kind: 'requested_free',
            slot: { start: '2026-07-15T10:00:00+01:00', end: '2026-07-15T11:00:00+01:00' },
        });
    });

    it('reports a conflict once, with free alternatives near the requested time (S15, S16)', () => {
        const plan = planSlots(req, [incident, incident], policy, NOW);
        expect(plan.kind).toBe('conflict');
        if (plan.kind !== 'conflict') return;
        expect(plan.conflicts).toHaveLength(1);
        expect(plan.alternatives).toHaveLength(3);
        for (const a of plan.alternatives) {
            const s = Date.parse(a.start);
            const e = Date.parse(a.end);
            expect(e - s).toBe(60 * 60_000);
            expect(s < Date.parse(incident.end) && Date.parse(incident.start) < e).toBe(false);
        }
    });

    it('treats a time outside business hours as needing an alternative', () => {
        expect(planSlots({ ...req, preferredTime: '19:00' }, [], policy, NOW).kind).toBe(
            'outside_hours',
        );
        // Saturday
        expect(
            planSlots({ ...req, dateFrom: '2026-07-18', dateTo: '2026-07-18' }, [], policy, NOW)
                .kind,
        ).toBe('outside_hours');
    });

    it('offers options when no time was asked for, and none when the day is full', () => {
        const open = { ...req, preferredTime: undefined };
        expect(planSlots(open, [], policy, NOW)).toMatchObject({ kind: 'options' });
        const allDay = [{ start: '2026-07-15T00:00:00+01:00', end: '2026-07-16T00:00:00+01:00' }];
        expect(planSlots(open, allDay, policy, NOW).kind).toBe('none');
    });

    it('never offers a slot in the past', () => {
        const today = {
            ...req,
            dateFrom: '2026-07-10',
            dateTo: '2026-07-10',
            preferredTime: undefined,
        };
        const plan = planSlots(today, [], policy, NOW);
        if (plan.kind === 'options') {
            expect(plan.alternatives.every((s) => Date.parse(s.start) > NOW)).toBe(true);
        }
    });
});
