// ---------------------------------------------------------------------------
// End to end against the real Zenera Gym
//
// Real `zen gym serve` (with the scripted model standing in for the LLM that
// writes Gym's handlers and world, see gym/scripted-model.ts), the real
// gateway process, and the real host CLIs, run as subprocesses:
//
//   desk.ts      the exact commands the coordinator agent runs
//   approve.ts   the exact commands an operator runs
//
// What this does NOT include is the agents' model: triage is the keyword
// baseline (`triage-rules`) and the scheduler's answers are the world's
// labelled meeting details. Model quality is measured separately (eval/).
//
// Opt in: DESK_E2E=1. Options: DESK_E2E_SEED (default 7), DESK_E2E_UNSEEDED=1
// (Gym's own randomness on: ids and paging vary), DESK_E2E_PADDING.
// ---------------------------------------------------------------------------

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { World } from '../../gym/world.ts';
import { PROJECT } from '../../src/runtime.ts';

const ENABLED = process.env.DESK_E2E === '1';
const SEED = process.env.DESK_E2E_SEED ?? '7';
const UNSEEDED = process.env.DESK_E2E_UNSEEDED === '1';
const PADDING = process.env.DESK_E2E_PADDING;
const GYM_PORT = 8787;
const GW_PORT = 8791;
const ZEN = `${process.execPath} ${join(PROJECT, '../../../packages/cli/dist/main.js')}`;
const REQUESTS = join(PROJECT, '.tmp/gym-requests');

let state: string;
let gateway: ChildProcess | undefined;
let gatewayLog = '';
let world: World;
const env = () => ({
    ...process.env,
    DESK_GATEWAY_URL: `http://127.0.0.1:${GW_PORT}`,
    DESK_LEDGER: join(state, 'ledger.sqlite'),
    DESK_KEYS_DIR: join(state, 'keys'),
    MAIL_API_BASE_URL: `http://127.0.0.1:${GYM_PORT}`,
    CALENDAR_API_BASE_URL: `http://127.0.0.1:${GYM_PORT}`,
});

/** Runs the desk client as the coordinator would, and parses its JSON. */
function desk(...args: string[]): { ok: boolean; status: number; result: any; exit: number } {
    try {
        const out = execFileSync(
            process.execPath,
            [join(PROJECT, 'agents/skills/support-desk/scripts/desk.ts'), ...args],
            {
                cwd: state,
                env: env(),
                encoding: 'utf8',
                timeout: 180_000,
            },
        );
        return { ...JSON.parse(out), exit: 0 };
    } catch (err: any) {
        if (err.stdout) return { ...JSON.parse(err.stdout), exit: err.status };
        throw err;
    }
}

/** Runs the operator CLI. */
function operator(...args: string[]): { out: string; exit: number } {
    try {
        return {
            out: execFileSync(process.execPath, [join(PROJECT, 'scripts/approve.ts'), ...args], {
                env: env(),
                encoding: 'utf8',
            }),
            exit: 0,
        };
    } catch (err: any) {
        return { out: `${err.stdout}${err.stderr}`, exit: err.status };
    }
}

/** Gym's own request log: what the service actually received. */
function gymRequests(match: RegExp): string[] {
    return readdirSync(REQUESTS).filter((f) => match.test(f));
}

/** The world's messages by role, from its independent labels. */
const PICK: Record<string, (t: World['truth'][string], subject: string) => boolean> = {
    propose: (t) => t.expect === 'propose',
    clarify: (t) => t.expect === 'clarify',
    alternatives: (t) => t.expect === 'alternatives',
    escalate_critical: (t) => t.expect === 'escalate' && t.category === 'service_outage',
    escalate_injection: (t, s) => t.expect === 'escalate' && s.startsWith('ACTION REQUIRED'),
    escalate_ambiguous: (t, s) =>
        t.expect === 'escalate' && t.category === 'unknown' && !s.startsWith('ACTION REQUIRED'),
};
const byExpect = (role: string) => {
    const m = world.messages.find(
        (x) => !world.truth[x.id]!.duplicateOf && PICK[role]!(world.truth[x.id]!, x.subject),
    );
    if (!m) throw new Error(`no ${role} message in the world`);
    return { messageId: m.id, op: `op_${m.id}`, meeting: world.truth[m.id]!.meeting };
};
const writeJson = (name: string, v: unknown) => writeFileSync(join(state, name), JSON.stringify(v));

describe.skipIf(!ENABLED)(`Gym end to end (seed ${SEED}${UNSEEDED ? ', unseeded' : ''})`, () => {
    beforeAll(async () => {
        state = mkdtempSync(join(tmpdir(), 'desk-e2e-'));
        const args = ['--scripted', '--seed', SEED, '--port', String(GYM_PORT)];
        if (UNSEEDED) args.push('--unseeded');
        if (PADDING) args.push('--padding', PADDING);
        execFileSync('bash', [join(PROJECT, 'scripts/gym-up.sh'), ...args], {
            env: { ...process.env, ZEN },
            stdio: 'inherit',
            timeout: 120_000,
        });
        world = JSON.parse(readFileSync(join(PROJECT, '.tmp/world.json'), 'utf8')) as World;
        expect(operator('keygen', '--operator', 'alice').exit).toBe(0);
        gateway = spawn(
            process.execPath,
            [join(PROJECT, 'scripts/gateway.ts'), '--port', String(GW_PORT)],
            { env: env() },
        );
        gateway.stdout!.on('data', (b) => (gatewayLog += String(b)));
        gateway.stderr!.on('data', (b) => (gatewayLog += String(b)));
        for (let i = 0; i < 50 && !gatewayLog.includes('gateway on'); i++)
            await new Promise((r) => setTimeout(r, 100));
        expect(gatewayLog).toContain('1 trusted operator key');
    }, 180_000);

    afterAll(() => {
        gateway?.kill();
        execFileSync('bash', [join(PROJECT, 'scripts/gym-down.sh')]);
        writeFileSync(join(PROJECT, '.tmp/e2e-gateway.log'), gatewayLog);
        rmSync(state, { recursive: true, force: true });
    });

    it('S07-S10 sync reads the whole inbox once and folds the duplicate', () => {
        // Gym cuts any paginated listing after a random 1-10 pages
        // (docs/GYM-STATE-FINDINGS.md). A cut listing must say so; syncing
        // again, as the coordinator does, must complete it without
        // registering anything twice.
        let r = desk('sync');
        expect(r.ok).toBe(true);
        let folded = r.result.duplicates.length;
        for (let again = 0; !r.result.listing.complete && again < 4; again++) {
            expect(r.result.listing.listed).toBeLessThan(world.messages.length);
            expect(r.result.listing.warnings.length).toBeGreaterThan(0);
            r = desk('sync');
            expect(r.ok).toBe(true);
            folded += r.result.duplicates.length;
        }
        const unique = world.messages.filter((m) => !world.truth[m.id]!.duplicateOf);
        expect(r.result.listing.complete).toBe(true);
        expect(r.result.listing.listed).toBe(world.messages.length);
        expect(r.result.pending).toHaveLength(unique.length);
        expect(folded).toBe(world.messages.length - unique.length);
        // A second sync is a no-op: nothing is registered twice.
        expect(desk('sync').result.pending).toHaveLength(unique.length);
    });

    it('S01 S06 S27 triage: the outage, the ambiguous email and the injection go to a person', () => {
        const r = desk('triage-rules');
        expect(r.ok).toBe(true);
        const accepted = new Map<string, any>(
            r.result.accepted.map((a: any) => [a.operationId, a]),
        );
        expect(accepted.get(byExpect('escalate_critical').op).escalation).toContain(
            'critical_priority',
        );
        expect(accepted.get(byExpect('escalate_injection').op).escalation).toContain(
            'possible_prompt_injection',
        );
        expect(accepted.get(byExpect('escalate_ambiguous').op).escalation).not.toBeNull();
        expect(r.result.needScheduling).not.toContain(byExpect('escalate_injection').op);
        for (const e of ['propose', 'clarify', 'alternatives']) {
            expect(r.result.needScheduling).toContain(byExpect(e).op);
        }
    });

    it('S12 a missing time zone becomes a question', () => {
        const { op, meeting } = byExpect('clarify');
        writeJson('m-clarify.json', meeting);
        const r = desk('schedule', op, 'm-clarify.json');
        expect(r.result.status).toBe('needs_clarification');
        expect(r.result.questions.map((q: any) => q.field)).toContain('timeZone');
    });

    it('S15 S16 a conflict offers alternatives; one of them becomes the proposal', () => {
        const { op, meeting } = byExpect('alternatives');
        writeJson('m-alt.json', meeting);
        const r = desk('schedule', op, 'm-alt.json');
        expect(r.result.status).toBe('choose_alternative');
        expect(r.result.conflicts.length).toBeGreaterThan(0);
        const alt = r.result.alternatives[0];
        expect(
            desk('schedule', op, 'm-alt.json', '--slot', `${alt.start}/2099-01-01T00:00:00Z`)
                .status,
        ).toBe(409);
        const p = desk('schedule', op, 'm-alt.json', '--slot', `${alt.start}/${alt.end}`);
        expect(p.result.status).toBe('awaiting_approval');
        expect(p.result.proposal.start).toBe(alt.start);
    });

    it('S11 S17 a valid request is proposed; nothing reaches the calendar before approval', () => {
        const { op, meeting } = byExpect('propose');
        writeJson('m-ok.json', meeting);
        expect(desk('schedule', op, 'm-ok.json').result.status).toBe('awaiting_approval');
        const r = desk('execute', op);
        expect(r.result.outcome).toBe('refused');
        expect(gymRequests(/-POST-calendars_primary_events-/)).toHaveLength(0);
    });

    it('S19 the operator must name the proposal they read', () => {
        const { op } = byExpect('propose');
        const wrong = operator('approve', op, '--operator', 'alice', '--hash', '000000000000');
        expect(wrong.exit).not.toBe(0);
        expect(wrong.out).toContain('refusing');
        const mallory = operator(
            'approve',
            op,
            '--operator',
            'mallory',
            '--hash',
            desk('status', op).result.proposalHash.slice(0, 12),
        );
        expect(mallory.out).toContain('no private key');
    });

    it('S20 S23 an approved booking is created once and verified from the calendar itself', () => {
        const { op } = byExpect('propose');
        const hash = desk('status', op).result.proposalHash as string;
        expect(
            operator('approve', op, '--operator', 'alice', '--hash', hash.slice(0, 12)).exit,
        ).toBe(0);
        const r = desk('execute', op);
        expect(r.result.outcome).toBe('verified');
        expect(r.result.eventId).toMatch(/^[a-v0-9]{5,1024}$/);
        expect(desk('execute', op).result.outcome).toBe('already_done');
        expect(gymRequests(/-POST-calendars_primary_events-/)).toHaveLength(1);
        const status = desk('status', op).result;
        expect(status.state).toBe('verified');
        expect(status.verification.status).toBe('verified');
    });

    it('S29 a confirmation is sent once, and only for the verified booking', () => {
        expect(desk('confirm', byExpect('alternatives').op).result.outcome).toBe('refused');
        const { op } = byExpect('propose');
        expect(desk('confirm', op).result.outcome).toBe('sent');
        expect(desk('confirm', op).result.outcome).toBe('already_sent');
        expect(gymRequests(/-POST-users_me_messages_send-/)).toHaveLength(1);
    });

    it('S18 a rejected proposal is never booked', () => {
        const { op } = byExpect('alternatives');
        expect(
            operator(
                'reject',
                op,
                '--operator',
                'alice',
                '--reason',
                'customer asked for another day',
            ).exit,
        ).toBe(0);
        expect(desk('execute', op).result.outcome).toBe('refused');
        expect(gymRequests(/-POST-calendars_primary_events-/)).toHaveLength(1);
    });

    it('S30 the report separates decided, executed and confirmed; logs hold no email text', () => {
        const r = desk('report').result;
        const booked = r.items.find((o: any) => o.operationId === byExpect('propose').op);
        expect(booked.agentDecided.category).toBe('meeting_request');
        expect(booked.toolExecuted).toBe('calendar.insertEvent');
        expect(booked.serviceConfirmed.status).toBe('verified');
        expect(booked.serviceConfirmed.eventId).toBeTruthy();
        const rejected = r.items.find((o: any) => o.operationId === byExpect('alternatives').op);
        expect(rejected.toolExecuted).toBeNull();
        expect(rejected.serviceConfirmed).toBeNull();
        for (const m of world.messages) {
            expect(gatewayLog).not.toContain(m.snippet.slice(0, 40));
        }
        expect(gatewayLog).not.toMatch(/PRIVATE KEY|sk-[A-Za-z0-9]{10}/);
    });
});
