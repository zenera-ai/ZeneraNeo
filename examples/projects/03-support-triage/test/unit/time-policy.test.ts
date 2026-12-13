import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPolicy } from '../../src/policy.ts';
import {
    formatInZone,
    isValidTimeZone,
    localParts,
    parseRfc3339,
    zonedToUtc,
} from '../../src/time.ts';
import { PROJECT } from '../../src/runtime.ts';

describe('time', () => {
    it('accepts IANA zones and rejects abbreviations and junk', () => {
        expect(isValidTimeZone('Europe/London')).toBe(true);
        expect(isValidTimeZone('America/New_York')).toBe(true);
        expect(isValidTimeZone('Mars/Olympus')).toBe(false);
        expect(isValidTimeZone('')).toBe(false);
        expect(isValidTimeZone(42)).toBe(false);
    });

    it('converts local wall-clock time across a DST change', () => {
        // London is UTC+0 in January and UTC+1 in July.
        const jan = zonedToUtc(
            { year: 2026, month: 1, day: 13, hour: 14, minute: 0 },
            'Europe/London',
        );
        const jul = zonedToUtc(
            { year: 2026, month: 7, day: 14, hour: 14, minute: 0 },
            'Europe/London',
        );
        expect(new Date(jan).toISOString()).toBe('2026-01-13T14:00:00.000Z');
        expect(new Date(jul).toISOString()).toBe('2026-07-14T13:00:00.000Z');
        expect(formatInZone(jul, 'Europe/London')).toBe('2026-07-14T14:00:00+01:00');
        expect(localParts(jul, 'Europe/London')).toMatchObject({ hour: 14, weekday: 2 });
    });

    it('reads RFC 3339 only with an explicit offset', () => {
        expect(parseRfc3339('2026-07-14T14:00:00+01:00')).toBe(Date.parse('2026-07-14T13:00:00Z'));
        expect(parseRfc3339('2026-07-14T13:00:00Z')).toBe(Date.parse('2026-07-14T13:00:00Z'));
        expect(parseRfc3339('2026-07-14T14:00:00')).toBeUndefined();
        expect(parseRfc3339('next tuesday')).toBeUndefined();
        expect(parseRfc3339(undefined)).toBeUndefined();
    });
});

describe('policy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'desk-policy-'));
    const write = (patch: Record<string, unknown>): string => {
        const base = loadPolicy(join(PROJECT, 'config/policy.json'));
        const file = join(dir, `${Math.random()}.json`);
        writeFileSync(file, JSON.stringify({ ...base, ...patch }));
        return file;
    };

    it('loads the shipped policy', () => {
        const p = loadPolicy(join(PROJECT, 'config/policy.json'));
        expect(p.timeZone).toBe('Europe/London');
        expect(p.internalDomains).toContain('helio.example.com');
    });

    it.each([
        [{ timeZone: 'UTC+1' }, 'timeZone'],
        [{ businessHours: { start: '18:00', end: '09:00', days: [1] } }, 'before end'],
        [{ durationMinutes: { min: 30, max: 15, step: 15 } }, 'durationMinutes'],
        [{ internalDomains: [] }, 'internalDomains'],
        [{ minConfidence: 2 }, 'minConfidence'],
    ])('refuses a policy that does not make sense (%j)', (patch, message) => {
        expect(() => loadPolicy(write(patch))).toThrow(message);
    });
});
