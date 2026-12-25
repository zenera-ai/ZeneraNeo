// Wiring shared by the gateway, the operator CLI and the tests: one place
// that reads configuration from the environment.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CalendarApi } from './calendar.ts';
import { JsonClient, type Exchange } from './http.ts';
import { MailApi } from './mail.ts';
import { loadPolicy, type Policy } from './policy.ts';

export const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface Config {
    mailBaseUrl: string;
    calendarBaseUrl: string;
    ledgerFile: string;
    operatorsFile: string;
    keysDir: string;
    policy: Policy;
    timeoutMs: number;
}

export function config(env: NodeJS.ProcessEnv = process.env): Config {
    return {
        mailBaseUrl: env.MAIL_API_BASE_URL ?? 'http://127.0.0.1:8787',
        calendarBaseUrl: env.CALENDAR_API_BASE_URL ?? 'http://127.0.0.1:8787',
        ledgerFile: env.DESK_LEDGER ?? join(PROJECT, '.tmp', 'ledger.sqlite'),
        keysDir: env.DESK_KEYS_DIR ?? join(PROJECT, '.keys'),
        operatorsFile:
            env.DESK_OPERATORS ??
            join(env.DESK_KEYS_DIR ?? join(PROJECT, '.keys'), 'operators.json'),
        policy: loadPolicy(env.DESK_POLICY ?? join(PROJECT, 'config', 'policy.json')),
        timeoutMs: Number(env.DESK_HTTP_TIMEOUT_MS ?? 15_000),
    };
}

export function trustedOperators(file: string): Record<string, string> {
    if (!existsSync(file)) return {};
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [name, pem] of Object.entries(raw)) {
        if (
            /^[a-z0-9._-]{1,40}$/.test(name) &&
            typeof pem === 'string' &&
            pem.includes('PUBLIC KEY')
        ) {
            out[name] = pem;
        }
    }
    return out;
}

/** Bodies are dropped from exchange logs: ids and status are enough to trace, content is not needed. */
export function exchangeLine(e: Exchange): string {
    return `${e.method} ${new URL(e.url).pathname} ${e.status ?? e.error} ${e.ms}ms attempt=${e.attempt}`;
}

export function apis(c: Config, onExchange?: (e: Exchange) => void) {
    const allowed = [c.mailBaseUrl, c.calendarBaseUrl];
    const client = (baseUrl: string) =>
        new JsonClient({ baseUrl, allowedBaseUrls: allowed, timeoutMs: c.timeoutMs, onExchange });
    return {
        mail: new MailApi(client(c.mailBaseUrl)),
        calendar: new CalendarApi(client(c.calendarBaseUrl)),
    };
}
