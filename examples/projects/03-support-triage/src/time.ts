// ---------------------------------------------------------------------------
// Time zones without a dependency
//
// Scheduling has to turn "Tuesday 10:00 Europe/London" into an instant and
// back. Node's Intl knows every IANA zone, so the offset of a zone at an
// instant is read from Intl rather than from a table that goes stale.
// ---------------------------------------------------------------------------

export interface LocalParts {
    year: number;
    month: number; // 1-12
    day: number;
    hour: number;
    minute: number;
    /** 0 = Sunday ... 6 = Saturday */
    weekday: number;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
    let f = formatters.get(timeZone);
    if (!f) {
        f = new Intl.DateTimeFormat('en-US', {
            timeZone,
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            weekday: 'short',
        });
        formatters.set(timeZone, f);
    }
    return f;
}

/** True for a zone name Intl accepts, e.g. `Europe/London`. Abbreviations like `PST` are refused. */
export function isValidTimeZone(timeZone: unknown): timeZone is string {
    if (typeof timeZone !== 'string' || !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$|^UTC$/.test(timeZone)) {
        return false;
    }
    try {
        formatter(timeZone);
        return true;
    } catch {
        return false;
    }
}

export function localParts(ms: number, timeZone: string): LocalParts {
    const parts: Record<string, string> = {};
    for (const p of formatter(timeZone).formatToParts(new Date(ms))) {
        parts[p.type] = p.value;
    }
    return {
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(parts.hour),
        minute: Number(parts.minute),
        weekday: WEEKDAYS[parts.weekday ?? 'Sun'] ?? 0,
    };
}

/** Offset of `timeZone` from UTC at instant `ms`, in minutes (London summer: +60). */
export function offsetMinutes(ms: number, timeZone: string): number {
    const p = localParts(ms, timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const floored = Math.floor(ms / 60_000) * 60_000;
    return Math.round((asUtc - floored) / 60_000);
}

/**
 * The instant at which the wall clock in `timeZone` reads the given local time.
 * A time skipped by a DST change resolves to the instant after the gap.
 */
export function zonedToUtc(
    local: { year: number; month: number; day: number; hour: number; minute: number },
    timeZone: string,
): number {
    const naive = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
    let guess = naive - offsetMinutes(naive, timeZone) * 60_000;
    const second = naive - offsetMinutes(guess, timeZone) * 60_000;
    if (second !== guess) {
        guess = second;
    }
    return guess;
}

/** RFC 3339 with the zone's offset at that instant: `2026-12-15T10:00:00+00:00`. */
export function formatInZone(ms: number, timeZone: string): string {
    const p = localParts(ms, timeZone);
    const off = offsetMinutes(ms, timeZone);
    const sign = off >= 0 ? '+' : '-';
    const abs = Math.abs(off);
    const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
    return (
        `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:00` +
        `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
    );
}

/** `YYYY-MM-DD` of the instant in the zone. */
export function localDate(ms: number, timeZone: string): string {
    const p = localParts(ms, timeZone);
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Strict RFC 3339 date-time with an explicit offset or Z. A bare local time is refused. */
export function parseRfc3339(value: unknown): number | undefined {
    if (
        typeof value !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)
    ) {
        return undefined;
    }
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
}
