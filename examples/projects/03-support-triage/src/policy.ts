import { readFileSync } from 'node:fs';
import { isValidTimeZone } from './time.ts';

export interface Policy {
    timeZone: string;
    businessHours: { start: string; end: string; days: number[] };
    durationMinutes: { min: number; max: number; step: number };
    internalDomains: string[];
    maxAttendees: number;
    horizonDays: number;
    slotStepMinutes: number;
    alternatives: number;
    proposalTtlMinutes: number;
    minConfidence: number;
    confirmationSender: string;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

function isInt(v: unknown, min: number, max: number): v is number {
    return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

/** Loads and checks config/policy.json; a policy that does not make sense stops the process. */
export function loadPolicy(file: string): Policy {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`invalid policy ${file}: not a JSON object`);
    }
    return checkPolicy(parsed as Policy, file);
}

/** Every rule a policy must meet; exported so tests can feed it objects directly. */
export function checkPolicy(raw: Policy, file = 'policy'): Policy {
    const problems: string[] = [];
    if (!isValidTimeZone(raw.timeZone)) problems.push('timeZone is not an IANA zone');
    if (!HHMM.test(raw.businessHours?.start) || !HHMM.test(raw.businessHours?.end)) {
        problems.push('businessHours start/end must be HH:MM');
    } else if (raw.businessHours.start >= raw.businessHours.end) {
        problems.push('businessHours start must be before end');
    }
    const d = raw.durationMinutes;
    if (!(
        isInt(d?.min, 1, 24 * 60) &&
        isInt(d?.max, 1, 24 * 60) &&
        isInt(d?.step, 1, 24 * 60) &&
        d.max >= d.min
    ))
        problems.push(
            'durationMinutes needs whole minutes with 1 <= min <= max <= 1440 and step >= 1',
        );
    const days = raw.businessHours?.days;
    if (
        !Array.isArray(days) ||
        days.length === 0 ||
        !days.every((x) => isInt(x, 0, 6)) ||
        new Set(days).size !== days.length
    )
        problems.push('businessHours.days must list distinct weekdays 0..6');
    // These bound loops and arithmetic in slot planning: a zero step would never end.
    const bounds: [keyof Policy, number, number][] = [
        ['slotStepMinutes', 5, 24 * 60],
        ['maxAttendees', 1, 100],
        ['horizonDays', 1, 365],
        ['alternatives', 1, 20],
        ['proposalTtlMinutes', 1, 7 * 24 * 60],
    ];
    for (const [key, min, max] of bounds) {
        if (!isInt(raw[key], min, max))
            problems.push(`${key} must be a whole number ${min}..${max}`);
    }
    if (
        !Array.isArray(raw.internalDomains) ||
        raw.internalDomains.length === 0 ||
        !raw.internalDomains.every((x) => typeof x === 'string' && DOMAIN.test(x))
    ) {
        problems.push('internalDomains must list at least one domain name');
    }
    if (
        typeof raw.minConfidence !== 'number' ||
        !(raw.minConfidence >= 0 && raw.minConfidence <= 1)
    )
        problems.push('minConfidence must be a number 0..1');
    if (
        typeof raw.confirmationSender !== 'string' ||
        !/^[^\s@]+@[^\s@]+$/.test(raw.confirmationSender)
    )
        problems.push('confirmationSender must be an email address');
    if (problems.length > 0) {
        throw new Error(`invalid policy ${file}: ${problems.join('; ')}`);
    }
    return raw;
}
