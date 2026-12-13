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

/** Loads and checks config/policy.json; a policy that does not make sense stops the process. */
export function loadPolicy(file: string): Policy {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Policy;
    const problems: string[] = [];
    if (!isValidTimeZone(raw.timeZone)) problems.push('timeZone is not an IANA zone');
    if (!HHMM.test(raw.businessHours?.start) || !HHMM.test(raw.businessHours?.end)) {
        problems.push('businessHours start/end must be HH:MM');
    } else if (raw.businessHours.start >= raw.businessHours.end) {
        problems.push('businessHours start must be before end');
    }
    const d = raw.durationMinutes;
    if (!(d?.min > 0 && d.max >= d.min && d.step > 0))
        problems.push('durationMinutes is inconsistent');
    if (!Array.isArray(raw.internalDomains) || raw.internalDomains.length === 0) {
        problems.push('internalDomains must list at least one domain');
    }
    if (!(raw.minConfidence >= 0 && raw.minConfidence <= 1))
        problems.push('minConfidence must be 0..1');
    if (problems.length > 0) {
        throw new Error(`invalid policy ${file}: ${problems.join('; ')}`);
    }
    return raw;
}
