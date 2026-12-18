// A gateway wired to a fake (or real) API, an operator key, and helpers that
// do what the coordinator agent and the operator do — so a test reads as
// the workflow it exercises.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { generateOperatorKey, signDecision } from '../../src/approval.ts';
import { CalendarApi } from '../../src/calendar.ts';
import { createGateway } from '../../src/gateway.ts';
import { JsonClient, type Exchange } from '../../src/http.ts';
import { Ledger } from '../../src/ledger.ts';
import { MailApi } from '../../src/mail.ts';
import { loadPolicy } from '../../src/policy.ts';
import { PROJECT } from '../../src/runtime.ts';
import type { BookingProposal } from '../../src/types.ts';

export interface Desk {
    url: string;
    ledger: Ledger;
    exchanges: Exchange[];
    keys: {
        alice: { privateKeyPem: string; publicKeyPem: string };
        mallory: { privateKeyPem: string; publicKeyPem: string };
    };
    post(path: string, body?: unknown): Promise<{ status: number; body: any }>;
    get(path: string): Promise<{ status: number; body: any }>;
    /** what scripts/approve.ts does, without the prompt */
    decide(operationId: string, decision: 'approve' | 'reject', who?: 'alice' | 'mallory'): void;
    close(): Promise<void>;
}

export async function startDesk(
    apiUrl: string,
    opts: { timeoutMs?: number; clock?: () => number } = {},
): Promise<Desk> {
    const dir = mkdtempSync(join(tmpdir(), 'desk-'));
    const ledger = new Ledger(join(dir, 'ledger.sqlite'), opts.clock);
    const exchanges: Exchange[] = [];
    const client = new JsonClient({
        baseUrl: apiUrl,
        allowedBaseUrls: [apiUrl],
        timeoutMs: opts.timeoutMs ?? 2000,
        retryDelayMs: 10,
        onExchange: (e) => exchanges.push(e),
    });
    const alice = generateOperatorKey();
    const mallory = generateOperatorKey();
    const server = createGateway({
        ledger,
        mail: new MailApi(client),
        calendar: new CalendarApi(client),
        policy: loadPolicy(join(PROJECT, 'config', 'policy.json')),
        trustedOperators: { alice: alice.publicKeyPem },
        clock: opts.clock,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(url + path, {
            method,
            headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
            body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
        });
        return { status: res.status, body: await res.json() };
    };
    return {
        url,
        ledger,
        exchanges,
        keys: { alice, mallory },
        post: (path, body) => call('POST', path, body),
        get: (path) => call('GET', path),
        decide(operationId, decision, who = 'alice') {
            const op = ledger.get(operationId)!;
            const approval = signDecision(
                op.data.proposal as BookingProposal,
                decision,
                who,
                (who === 'alice' ? alice : mallory).privateKeyPem,
                opts.clock?.(),
            );
            ledger.transition(operationId, decision === 'approve' ? 'approved' : 'rejected', {
                actor: 'operator',
                patch: { approval },
            });
        },
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((r) => server.close(() => r()));
            ledger.close();
            rmSync(dir, { recursive: true, force: true });
        },
    };
}
