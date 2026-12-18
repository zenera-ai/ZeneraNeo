import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resilient, type ProcResult, type Runner } from '@zenera/sandbox';

// ---------------------------------------------------------------------------
// The retry guard in `resilient()` (packages/sandbox/src/process.ts).
//
// Two halves, pinned separately:
//   1. A call that never produced output and failed on the transport is
//      retried, up to the attempt limit.
//   2. A call that produced output is never repeated, whatever stderr says.
//
// Every process goes through a scripted runner, so this tests the decision
// and not podman. The backoff timers are faked, so the file runs in
// milliseconds.
// ---------------------------------------------------------------------------

/** `ATTEMPTS` in process.ts is not exported. If it changes, the test below fails on purpose. */
const DEFAULT_ATTEMPTS = 4;

/**
 * Every alternative in the TRANSPORT pattern. Listing them one by one means a
 * change to that regex shows up in this file.
 */
const TRANSPORT_FAILURES = [
    'kex_exchange_identification: Connection closed by remote host',
    'ssh: handshake failed: EOF',
    'ssh: unexpected packet in response to channel open',
    'Connection closed by remote host',
    'Connection reset by peer',
    'connect to host: Connection refused',
];

function fail(stderr: string, extra: Partial<ProcResult> = {}): Partial<ProcResult> {
    return { code: 125, stderr, ...extra };
}

function ok(stdout = 'ok'): Partial<ProcResult> {
    return { code: 0, stdout };
}

/**
 * A runner that answers from `outcomes` in order. The last outcome repeats, so
 * "fails every time" is a one-element list. `calls()` counts invocations.
 */
function scripted(outcomes: Partial<ProcResult>[]): { run: Runner; calls: () => number } {
    let n = 0;
    const run: Runner = () => {
        const next = outcomes[Math.min(n, outcomes.length - 1)]!;
        n++;
        return Promise.resolve({
            code: 0,
            stdout: '',
            stderr: '',
            truncated: false,
            timedOut: false,
            ...next,
        });
    };
    return { run, calls: () => n };
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

/** Runs `resilient` to completion, advancing the faked backoff timers as it waits. */
async function attempt(run: Runner, attempts?: number): Promise<ProcResult> {
    const pending = resilient(run, attempts)('podman', ['exec', 'c', 'true']);
    await vi.runAllTimersAsync();
    return pending;
}

// ---------------------------------------------------------------------------
// Half 1: nothing ran, so the call may be repeated
// ---------------------------------------------------------------------------

describe('a transport failure with no output', () => {
    it.each(TRANSPORT_FAILURES)('is retried until it lands: "%s"', async (stderr) => {
        const s = scripted([fail(stderr), ok()]);
        const res = await attempt(s.run);

        expect(res.code).toBe(0);
        expect(res.stdout).toBe('ok');
        expect(s.calls()).toBe(2);
    });

    it('gives up at the default attempt count and returns the last answer', async () => {
        const s = scripted([fail('ssh: handshake failed: EOF')]);
        const res = await attempt(s.run);

        expect(res.code).toBe(125);
        expect(s.calls()).toBe(DEFAULT_ATTEMPTS);
    });

    it('counts attempts, not retries: an explicit limit of 2 is two calls', async () => {
        const s = scripted([fail('ssh: handshake failed: EOF')]);
        await attempt(s.run, 2);

        expect(s.calls()).toBe(2);
    });

    it('is not retried when the failure is not a transport failure', async () => {
        const s = scripted([fail('Error: no such container zn-x')]);
        const res = await attempt(s.run);

        expect(res.code).toBe(125);
        expect(s.calls()).toBe(1);
    });
});

// ---------------------------------------------------------------------------
// Half 2: the command produced output, so it must never be repeated
// ---------------------------------------------------------------------------

describe('a command that already produced stdout', () => {
    it.each(TRANSPORT_FAILURES)('is never repeated, even with "%s" on stderr', async (stderr) => {
        const s = scripted([fail(stderr, { stdout: 'partial output' })]);
        await attempt(s.run);

        expect(s.calls()).toBe(1);
    });

    it('is not retried when it exits non-zero on its own merits', async () => {
        const s = scripted([{ code: 1, stderr: 'npm ERR! test failed' }]);
        const res = await attempt(s.run);

        expect(res.code).toBe(1);
        expect(s.calls()).toBe(1);
    });
});

// ---------------------------------------------------------------------------
// Known gaps. These are pinned on purpose, so the current behaviour is visible
// in the test run and can't change without a test changing too.
// ---------------------------------------------------------------------------

describe('known gaps', () => {
    /**
     * GAP 1 (spec violation). The command wrote to stderr and then the
     * connection reset. The guard only checks stdout, so the command is run
     * again. The challenge says "never repeat a command that already produced
     * output", and stderr is output.
     *
     * `it.fails` means this test passes while the assertion fails. When someone
     * fixes the guard, the assertion starts passing, this test turns red, and
     * whoever fixed it must drop `.fails` so the test pins the fix.
     */
    it.fails(
        'does not repeat a command that wrote to stderr before the reset (GAP 1)',
        async () => {
            const s = scripted([fail('step 1 done\nConnection reset by peer')]);
            await attempt(s.run);

            expect(s.calls()).toBe(1);
        },
    );

    /**
     * GAP 2 (design question, pinned as current behaviour). A silent command
     * such as `rm -rf build` whose ssh session resets mid-run is run again. The
     * code can't tell a reset before the command started from one after it
     * started, because both have empty stdout and the same stderr.
     *
     * process.ts says a transport failure "happened before authentication, so
     * nothing ran". For `connection reset` and `connection closed` that claim
     * is not guaranteed.
     *
     * This test pins the current behaviour. It is not an endorsement. If the
     * team decides silent commands must not be repeated, this test goes red,
     * and that change should come with a decision recorded in the PR.
     */
    it('repeats a silent command whose connection reset after it started (GAP 2)', async () => {
        const s = scripted([fail('Connection reset by peer')]);
        await attempt(s.run);

        expect(s.calls()).toBe(DEFAULT_ATTEMPTS);
    });
});
