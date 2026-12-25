/** @zenera/server durable turn records used by runsRouter. claimRecord and startRecord
 * reserve identities, recordOutcome captures engine results, runStatus serves recovery. */
import {
    isStamp,
    renderRunReport,
    runPaths,
    runReportAvailable,
    runStateAvailable,
    type RunOutcome,
    type RunPaths,
    type SessionPaths,
} from '@zenera/engine';
import { turns, type TokenUsage, type OutputContract, type WorkOutcome } from '@zenera/neo';
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { HttpError } from './http.ts';
import { threadRunLogs } from './runLog.ts';

const ID = /^[\w-]{1,80}$/;

export interface RunRecord {
    contract?: OutputContract;
    outcome?: WorkOutcome;
    runId: string;
    startedAt: string;
    finishedAt?: string;
    status: 'running' | 'finished' | 'error' | 'cancelled' | 'timeout' | 'interrupted' | 'unknown';
    engineRunId?: string;
    durationMs?: number;
    agent?: string;
    stopReason?: string;
    error?: string;
    usage?: TokenUsage;
    modelCalls?: number;
    sessionModelCalls?: number;
    /** session trajectory length before this run; absent on records written before it was kept */
    trajectoryStart?: number;
    /** the digest of what the run was asked (run.accept.v1); absent on runs started without one */
    inputDigest?: string;
    /**
     * Before the run starts: claimed (accepted, nothing done yet), preparing (its files being
     * placed). Such a claim found with no run going is taken up again by the same request.
     */
    phase?: 'claimed' | 'preparing';
    /** the lease generation (token `gen`) the claim was made under */
    generation?: number;
    /** the message's files: how many it lists, and how many are in the workspace */
    attachments?: { expected: number; materialized: number };
    /** what a run that stopped suspended waits on */
    interrupts?: { interruptId: string; reason: string }[];
    /** a machine-readable reason for a failure (e.g. upload_gone) */
    code?: string;
}

/** What GET …/runs/:runId/status answers (run.status.v1). */
export interface RunStatus {
    contract?: OutputContract;
    outcome?: WorkOutcome;
    runId: string;
    state:
        | 'claimed'
        | 'preparing'
        | 'running'
        | 'suspended'
        | 'finished'
        | 'failed'
        | 'cancelled'
        | 'interrupted'
        | 'timeout';
    inputDigest: string | null;
    startedAt: string;
    finishedAt: string | null;
    stopReason: string | null;
    interrupts: { interruptId: string; reason: string }[];
    attachments: { expected: number; materialized: number };
    error: string | null;
    code: string | null;
}

/** A run's record, or undefined when the thread has none by that id. */
export function findRecord(dir: string, runId: string): RunRecord | undefined {
    const file = recordFile(dir, runId);
    if (!existsSync(file)) return undefined;
    return readRecord(dir, runId);
}

/** The run logs by that id (`<started ms>-<run id>.ndjson`). */
export function runLogFiles(dir: string, runId: string): string[] {
    if (!ID.test(runId) || !existsSync(dir)) return [];
    const name = new RegExp(`^\\d+-${runId}\\.ndjson$`);
    return readdirSync(dir)
        .filter((n) => name.test(n))
        .map((n) => join(dir, n));
}

/** Whether a run log by that id exists (a run started by a server older than its records). */
export function runLogExists(dir: string, runId: string): boolean {
    return runLogFiles(dir, runId).length > 0;
}

/**
 * Claims a run id for one input (run.accept.v1): its record, written before anything else the run
 * does. Throws 409 run_id_conflict when the id is taken.
 */
export function claimRecord(
    dir: string,
    claim: {
        runId: string;
        inputDigest: string;
        expected: number;
        generation?: number;
        contract?: OutputContract;
    },
): RunRecord {
    const file = recordFile(dir, claim.runId);
    mkdirSync(dir, { recursive: true });
    const conflict = () =>
        Object.assign(new HttpError(409, 'this run id has already been used for another input'), {
            code: 'run_id_conflict',
        });
    if (runLogExists(dir, claim.runId)) throw conflict();
    const record: RunRecord = {
        runId: claim.runId,
        startedAt: new Date().toISOString(),
        status: 'running',
        inputDigest: claim.inputDigest,
        contract: claim.contract,
        phase: 'claimed',
        attachments: { expected: claim.expected, materialized: 0 },
        ...(claim.generation !== undefined ? { generation: claim.generation } : {}),
    };
    try {
        writeFileSync(file, JSON.stringify(record), { flag: 'wx' });
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw conflict();
        throw err;
    }
    return record;
}

/** Removes a claim that never became durable, so the same request may claim it again. */
export function dropClaim(dir: string, runId: string): void {
    rmSync(recordFile(dir, runId), { force: true });
}

/** The status of a run by its record; `active`: it is going on this server now. */
export function runStatus(record: RunRecord, active: boolean): RunStatus {
    const state: RunStatus['state'] = record.phase
        ? record.phase
        : record.status === 'running'
          ? active
              ? 'running'
              : 'interrupted'
          : record.status === 'finished'
            ? record.stopReason === 'suspended'
                ? 'suspended'
                : 'finished'
            : record.status === 'error' || record.status === 'unknown'
              ? 'failed'
              : record.status;
    return {
        runId: record.runId,
        state,
        ...(record.contract ? { contract: record.contract } : {}),
        ...(state === 'finished' && record.outcome ? { outcome: record.outcome } : {}),
        inputDigest: record.inputDigest ?? null,
        startedAt: record.startedAt,
        finishedAt: record.finishedAt ?? null,
        stopReason: record.stopReason ?? null,
        interrupts: state === 'suspended' ? (record.interrupts ?? []) : [],
        attachments: record.attachments ?? { expected: 0, materialized: 0 },
        error:
            state === 'interrupted' && !record.error
                ? 'the run was interrupted before its recording completed'
                : (record.error ?? null),
        code: record.code ?? null,
    };
}

export interface RunSummary extends RunRecord {
    recording: 'available' | 'pending' | 'unavailable';
    reportAvailable: boolean;
}

export function recordOutcome(
    record: RunRecord,
    outcome: RunOutcome,
    before: { usage?: TokenUsage; modelCalls: number; trajectoryLength?: number },
): void {
    const usage = outcome.result.usage;
    Object.assign(record, {
        ...(outcome.contract ? { contract: outcome.contract, outcome: outcome.outcome } : {}),
        engineRunId: outcome.run.id,
        durationMs: outcome.durationMs,
        agent: outcome.result.agent,
        stopReason: outcome.result.stopReason,
        usage: {
            inputTokens: usage.inputTokens - (before.usage?.inputTokens ?? 0),
            cachedInputTokens: usage.cachedInputTokens - (before.usage?.cachedInputTokens ?? 0),
            outputTokens: usage.outputTokens - (before.usage?.outputTokens ?? 0),
            reasoningTokens: usage.reasoningTokens - (before.usage?.reasoningTokens ?? 0),
        },
        modelCalls: turns(outcome.result.state) - before.modelCalls,
        sessionModelCalls: turns(outcome.result.state),
        trajectoryStart: before.trajectoryLength ?? 0,
        status:
            outcome.result.stopReason === 'failed'
                ? 'error'
                : outcome.result.stopReason === 'aborted'
                  ? 'cancelled'
                  : 'finished',
        error: outcome.result.state.error,
    });
    const suspended = outcome.result.state.suspended ?? [];
    if (outcome.result.stopReason === 'suspended' && suspended.length) {
        record.interrupts = suspended.map((s) => {
            const id = (s.data as { interruptId?: unknown } | undefined)?.interruptId;
            return { interruptId: typeof id === 'string' ? id : s.callId, reason: s.reason };
        });
    }
}

function recordFile(dir: string, runId: string): string {
    if (!ID.test(runId)) throw new HttpError(400, 'invalid run id');
    return join(dir, `${runId}.json`);
}

export function startRecord(dir: string, runId: string, contract?: OutputContract): RunRecord {
    const file = recordFile(dir, runId);
    mkdirSync(dir, { recursive: true });
    if (readdirSync(dir).some((name) => new RegExp(`^\\d+-${runId}\\.ndjson$`).test(name))) {
        throw new HttpError(409, 'this run id has already been used');
    }
    const record: RunRecord = {
        runId,
        contract,
        startedAt: new Date().toISOString(),
        status: 'running',
    };
    try {
        writeFileSync(file, JSON.stringify(record), { flag: 'wx' });
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new HttpError(409, 'this run id has already been used');
        }
        throw err;
    }
    return record;
}

export function saveRecord(dir: string, record: RunRecord): void {
    const file = recordFile(dir, record.runId);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(record));
    renameSync(tmp, file);
}

function readRecord(dir: string, runId: string): RunRecord {
    const record: RunRecord = JSON.parse(readFileSync(recordFile(dir, runId), 'utf8'));
    if (record.runId !== runId || (record.engineRunId && !isStamp(record.engineRunId))) {
        throw new HttpError(500, 'invalid recorded run identity');
    }
    return record;
}

// Built from the run's state when asked (renderRunReport): runs do not write report.html.
function reportExists(session: SessionPaths | null, record: RunRecord): boolean {
    if (!session || !record.engineRunId) return false;
    return runReportAvailable(runPaths(session, record.engineRunId));
}

export async function listRunRecords(
    dir: string,
    session: SessionPaths | null,
    activeRunId?: string,
): Promise<RunSummary[]> {
    let names: string[];
    try {
        names = await readdir(dir);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw err;
    }
    const records = new Map<string, RunRecord>();
    for (const name of names) {
        if (!name.endsWith('.json') || !ID.test(name.slice(0, -5))) continue;
        const record = readRecord(dir, name.slice(0, -5));
        records.set(record.runId, record);
    }
    // Older chats have event logs but no reliable engine-run mapping.
    for (const log of await threadRunLogs(dir)) {
        if (!records.has(log.runId)) {
            records.set(log.runId, {
                runId: log.runId,
                startedAt: new Date(Number(basename(log.file).split('-')[0])).toISOString(),
                status: 'unknown',
            });
        }
    }
    return Promise.all(
        [...records.values()]
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
            .map(async (record) => {
                const active = record.runId === activeRunId;
                const interrupted = record.status === 'running' && !active;
                return {
                    ...record,
                    ...(interrupted
                        ? {
                              status: 'interrupted' as const,
                              error: 'the run was interrupted before its recording completed',
                          }
                        : {}),
                    recording: record.engineRunId
                        ? 'available'
                        : active
                          ? 'pending'
                          : 'unavailable',
                    reportAvailable: reportExists(session, record),
                };
            }),
    );
}

export async function recordedReport(
    dir: string,
    session: SessionPaths | null,
    runId: string,
    title?: string,
): Promise<string> {
    const file = recordFile(dir, runId);
    if (!existsSync(file)) throw new HttpError(404, 'no recording for this run');
    const record = readRecord(dir, runId);
    if (!reportExists(session, record) || !session || !record.engineRunId) {
        throw new HttpError(404, 'the inspector report is unavailable for this run');
    }
    const run = runPaths(session, record.engineRunId);
    return renderRunReport(session, run, { title: title ? `${title} · ${run.id}` : run.id });
}

/** The run's record and its engine run, or 404 when its state was never recorded. */
export function recordedRun(
    dir: string,
    session: SessionPaths | null,
    runId: string,
): { record: RunRecord; session: SessionPaths; run: RunPaths } {
    const file = recordFile(dir, runId);
    if (!existsSync(file)) throw new HttpError(404, 'no recording for this run');
    const record = readRecord(dir, runId);
    if (!session || !record.engineRunId) {
        throw new HttpError(404, 'this run has no engine recording');
    }
    const run = runPaths(session, record.engineRunId);
    if (!runStateAvailable(run)) throw new HttpError(404, 'the recorded run state is missing');
    return { record, session, run };
}
