// @zenera/server chat and contracted work-item turns. A run belongs to the process, not to the request that started it: it goes on
// when the browser leaves, writes every AG-UI event to its run log, and can be followed again at
// any time, also long after it ended. Only a cancel, the run time cap or the pod stopping end it early.
// The same code serves private chats (runtime) and Test-tab chats (manager): a ChatStore
// (sessions.ts) says where a thread's things are.
//   runsRouter(store)     - POST /:tid/runs (start a run and follow it; with AG-UI `resume`
//                           entries instead of a message: continue a run that stopped suspended,
//                           sent only by zenera-app's interrupt service; with `retry: true`: make
//                           the model call a run stalled at again - RUN_ERROR model_unavailable;
//                           with `continue: true`: go on from the last step a run that stopped
//                           part-way saved - its status `interrupted` - the call it was executing
//                           getting an error result instead of running again),
//                           POST /:tid/seen (the user saw the chat's failure: off the list's mark),
//                           GET /:tid/runs/:runId/events
//                           (follow a run, or replay it once ended), POST /:tid/runs/:runId/cancel,
//                           DELETE /:tid (the thread, its session and its run logs), and the
//                           thread's file uploads (uploads.ts); a message may name uploaded files,
//                           moved into the workspace as its run takes the thread
//                           (the caller may give the run a browser: x-zenera-browser-url, a ws(s)
//                           URL its commands get as ZEN_BROWSER_URL; and MCP tokens:
//                           x-zenera-mcp-token for the agent's mcp_* tools, and
//                           x-zenera-mcp-script-token its commands get as ZEN_MCP_SCRIPT_TOKEN
//                           for `zenera.mcp`, @zenera/engine mcpScript.ts; and a proxy tag:
//                           x-zenera-proxy-tag, put in its commands' proxy URLs as their
//                           user:password so the platform's proxy can count calls per chat)
//                           run.accept.v1 (accept.ts): a request with `runId` and `inputDigest`
//                           (and `attachments`, its files in order) claims the run id for that
//                           input, saves the claim (store.persist) before any side effect, places
//                           its files in uploads/<runId>/ and starts; sent again it is never run
//                           twice: its status (x-zenera-accept: async, 202) or its events
//                           (followed or replayed, x-zenera-replay: 1). Refusals carry a `code`:
//                           run_id_conflict, input_digest_mismatch, chat_busy, owner_busy,
//                           not_waiting, nothing_to_retry, nothing_to_continue, too_many_runs,
//                           draining, stopping, upload_gone, attachment_mismatch, claim_failed
//                           GET /:tid/runs/:runId/status (run.status.v1: a run's state by its
//                           record; 404 unknown_run),
//   runDebugRouter(store) - GET /:tid/runs, /:tid/runs/:runId, /:tid/runs/:runId/report: the
//                           recorded runs, for the Test tab's Debug panel; a run's report is
//                           built from its state when asked (runs write no report.html)
//   activeRuns   - how many runs are going; currentRun - the one on a thread, if any
//   ownerRuns, stopOwnerRuns - one user's runs, and ending them (moved away, over quota)
//   stopAllRuns  - end every run as interrupted, for a process shutting down
//   refuseRuns, runsEnded - no new runs while the server drains, and waiting for the last to end
// A store's optional hooks: admit (before a run: e.g. the storage quota), changed (after a run
// ended or a thread was deleted: e.g. save the user, userState.ts).
// A run's end is also written to its session's meta: `lastFailure` when it failed (not a cancel),
// cleared when it did not; GET /api/sessions marks the chat failed until POST /:tid/seen.
import type { AGUIEvent, ResumeEntry, RunAgentInput } from '@ag-ui/core';
import * as engineLib from '@zenera/engine';
import {
    attachmentsText,
    attachmentsTitle,
    commitUploads,
    materializeUploads,
    MAX_MESSAGE_UPLOADS,
    MCP_SCRIPT_TOKEN_HEADER,
    readSessionMeta,
    runEngine,
    sweepUploads,
    writeSessionMeta,
    type Engine,
    type RunIdentity,
    type UploadedFile,
} from '@zenera/engine';
import {
    parseContract,
    stoppedMidRun,
    turns,
    type AgentEvent,
    type AgentState,
    type OutputContract,
} from '@zenera/neo';
import { Router, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import {
    ACCEPT_HEADER,
    acceptsAsync,
    attachmentsOf,
    canonicalJson,
    inputDigest,
    REPLAY_HEADER,
    type Attachment,
} from './accept.ts';
import { AguiTranslator, errorCode, MODEL_UNAVAILABLE } from './agui.ts';
import { settings } from './config.ts';
import { HttpError } from './http.ts';
import { runUser } from './identity.ts';
import { readRunLog, RunLog, threadRunLogs } from './runLog.ts';
import {
    claimRecord,
    dropClaim,
    findRecord,
    listRunRecords,
    recordedReport,
    recordOutcome,
    runLogExists,
    runLogFiles,
    runStatus,
    saveRecord,
    startRecord,
    type RunRecord,
} from './runRecords.ts';
import {
    asHttpError,
    errorMessage,
    openEngineFor,
    RUN_TOKEN_REQUIRED,
    usesMemory,
    type ChatStore,
    type RunAccess,
    type ChatThread,
} from './store.ts';
import { contentOf, uploadHttpError, uploadIdOf, uploadsRouter } from './uploads.ts';
import { prepareInputs, snapshotResult } from './workerFiles.ts';

const MAX_INPUT_CHARS = 100_000;
const ID = /^[\w-]{1,80}$/;
// An agent's name as agents.yaml spells it (neo's config NAME), not checked against the project here.
const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// Why a run was stopped: a cancel ends it as cancelled, the others as a RUN_ERROR saying why.
class RunStop extends Error {
    readonly code: 'cancelled' | 'timeout' | 'interrupted';
    constructor(code: RunStop['code'], message: string) {
        super(message);
        this.code = code;
    }
}

interface ActiveRun {
    runId: string;
    owner: string;
    controller: AbortController;
    log: RunLog;
    done: Promise<void>;
    record: RunRecord;
}

// By thread id.
const runs = new Map<string, ActiveRun>();
// Set by stopAllRuns: a run started after it would be cut off mid-turn by the exit that follows.
let stopping = false;
// Set while the server drains (userState.ts): runs going finish, no new ones start here.
let refusing = false;

/** No new runs (a drain) or new runs again (it was called off, or a new server started). */
export function refuseRuns(on: boolean): void {
    refusing = on;
}

/** Resolves once no run is going, or after `timeoutMs`; true when none is left. */
export async function runsEnded(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (runs.size > 0) {
        const left = deadline - Date.now();
        if (left <= 0) return false;
        await Promise.race([
            Promise.all([...runs.values()].map((run) => run.done)),
            new Promise((resolve) => setTimeout(resolve, left).unref()),
        ]);
    }
    return true;
}

export function activeRuns(): number {
    return runs.size;
}

export function currentRun(t: ChatThread): { runId: string } | null {
    const run = runs.get(t.id);
    return run && run.owner === t.owner ? { runId: run.runId } : null;
}

/** One owner's runs going now, with the thread each is on and when it ends. */
export function ownerRuns(
    owner: string,
): { threadId: string; runId: string; done: Promise<void> }[] {
    return [...runs.entries()]
        .filter(([, run]) => run.owner === owner)
        .map(([threadId, run]) => ({ threadId, runId: run.runId, done: run.done }));
}

/** Ends one owner's runs as interrupted, saying why; resolves once they have saved. */
export async function stopOwnerRuns(owner: string, message: string): Promise<void> {
    const mine = [...runs.values()].filter((run) => run.owner === owner);
    for (const run of mine) run.controller.abort(new RunStop('interrupted', message));
    await Promise.all(mine.map((run) => run.done));
}

interface UserMessage {
    id: string;
    /** what the person wrote; empty when they only sent files */
    text: string;
    /** the staged files it carries (uploads.ts) */
    uploads: string[];
    /** those files, once the run moved them into the workspace */
    files?: UploadedFile[];
}

// The browser the caller gave the run (zenera-app's browser pool, with a token for this run), as
// its commands get it in ZEN_BROWSER_URL; anything but a plain ws(s) URL is not one.
function browserUrlOf(req: Request): string | null {
    const value = req.get('x-zenera-browser-url');
    if (!value) return null;
    if (/^wss?:\/\/[^\s]+$/i.test(value) && URL.canParse(value)) return value;
    console.warn(`run: x-zenera-browser-url is not a ws(s) URL; the run uses no remote browser`);
    return null;
}

// The newest user message of an AG-UI RunAgentInput; the thread's history is the runtime's own.
// Its parts are text, and media parts naming uploaded files (`withFiles`).
function inputOf(body: unknown, withFiles: boolean): UserMessage {
    const messages = (body as { messages?: unknown })?.messages;
    const last = Array.isArray(messages) ? messages.at(-1) : undefined;
    if (!last || last.role !== 'user') {
        throw new HttpError(400, 'the last message must be the user message to answer');
    }
    const parts: unknown[] =
        typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
    if (!Array.isArray(parts)) throw new HttpError(400, 'message content must be text');
    const texts: string[] = [];
    const uploads: string[] = [];
    for (const p of parts) {
        const part = p as { type?: unknown; text?: unknown };
        const upload = withFiles ? uploadIdOf(p) : undefined;
        if (upload) {
            if (!uploads.includes(upload)) uploads.push(upload);
        } else if (part?.type === 'text' && typeof part.text === 'string') {
            texts.push(part.text);
        } else {
            throw new HttpError(
                400,
                withFiles
                    ? 'only text and uploaded files are supported'
                    : 'only text messages are supported',
            );
        }
    }
    const text = texts.join('\n').trim();
    if (!text && !uploads.length) throw new HttpError(400, 'the message is empty');
    if (text.length > MAX_INPUT_CHARS) {
        throw new HttpError(413, `the message is longer than ${MAX_INPUT_CHARS} characters`);
    }
    if (uploads.length > MAX_MESSAGE_UPLOADS) {
        throw new HttpError(400, `a message carries at most ${MAX_MESSAGE_UPLOADS} files`);
    }
    return {
        id: typeof last.id === 'string' && ID.test(last.id) ? last.id : randomUUID(),
        text,
        uploads,
    };
}

// The answers zenera-app sends to resume a suspended run (AG-UI ResumeEntry), checked.
function resumeOf(body: unknown): ResumeEntry[] | null {
    const resume = (body as { resume?: unknown })?.resume;
    if (resume === undefined) return null;
    if (!Array.isArray(resume) || !resume.length) {
        throw new HttpError(400, 'resume must be a non-empty list of answers');
    }
    return resume.map((r) => {
        const e = r as Partial<ResumeEntry>;
        if (
            typeof e?.interruptId !== 'string' ||
            (e.status !== 'resolved' && e.status !== 'cancelled')
        ) {
            throw new HttpError(400, 'each resume entry needs an interruptId and a status');
        }
        return { interruptId: e.interruptId, status: e.status, payload: e.payload };
    });
}

type ResumeAnswer =
    | { status: 'resolved'; rerun: true }
    | { status: 'resolved'; payload: unknown }
    | { status: 'cancelled'; message?: string };

// Resume entries name interrupts; the engine answers calls. A suspension's data carries the
// interrupt id zenera-app gave it. resolved without a payload: what was needed is done, run the
// call again; with one: the payload is the call's result.
function answersFor(state: Engine['state'], entries: ResumeEntry[]): Record<string, ResumeAnswer> {
    const suspended =
        (
            state as
                { suspended?: { callId: string; data?: { interruptId?: unknown } }[] } | undefined
        )?.suspended ?? [];
    const answers: Record<string, ResumeAnswer> = {};
    for (const e of entries) {
        const s = suspended.find((x) => (x.data?.interruptId ?? x.callId) === e.interruptId);
        if (!s) continue;
        const payload = e.payload as { message?: unknown } | undefined;
        answers[s.callId] =
            e.status === 'cancelled'
                ? {
                      status: 'cancelled',
                      message: typeof payload?.message === 'string' ? payload.message : undefined,
                  }
                : e.payload === undefined
                  ? { status: 'resolved', rerun: true }
                  : { status: 'resolved', payload: e.payload };
    }
    return answers;
}

// The interrupt ids a thread's saved state waits on; none when it is not suspended.
function waitingOn(store: ChatStore, t: ChatThread): Set<string> {
    const session = store.existingSession(t);
    if (!session || !existsSync(session.state)) return new Set();
    try {
        const state = JSON.parse(readFileSync(session.state, 'utf8')) as {
            suspended?: { callId: string; data?: { interruptId?: unknown } }[];
        };
        return new Set(
            (state.suspended ?? []).map((s) =>
                typeof s.data?.interruptId === 'string' ? s.data.interruptId : s.callId,
            ),
        );
    } catch {
        return new Set();
    }
}

type Turn = (
    { message: UserMessage } | { resume: ResumeEntry[] } | { retry: true } | { continue: true }
) & { contract?: OutputContract; agent?: string };

function bindContract(store: ChatStore, t: ChatThread, turn: Turn): void {
    const session = store.existingSession(t);
    if (!session || !existsSync(session.state)) return;
    const state = JSON.parse(readFileSync(session.state, 'utf8')) as AgentState;
    if (!('message' in turn)) {
        turn.contract = state.spec?.contract && parseContract(state.spec.contract);
        return;
    }
    if (state.spec?.contract && !turn.contract) {
        throw coded(409, 'work-item sessions require a contract', 'contract_required');
    }
    if (turn.contract && state.phase !== 'done' && state.phase !== 'failed') {
        throw coded(409, 'the previous turn has not finished', 'unfinished_turn');
    }
}

// Whether a thread's saved state stalled at a model call (`retry` makes it again).
function stalled(store: ChatStore, t: ChatThread): boolean {
    const session = store.existingSession(t);
    if (!session || !existsSync(session.state)) return false;
    try {
        const state = JSON.parse(readFileSync(session.state, 'utf8')) as { stalled?: unknown };
        return Boolean(state.stalled);
    } catch (err) {
        console.warn(`retry ${t.id}: reading its session state failed; nothing to retry`, err);
        return false;
    }
}

// Whether a thread's saved state is a run that stopped part-way (`continue` goes on from it).
function midRun(store: ChatStore, t: ChatThread): boolean {
    const session = store.existingSession(t);
    if (!session || !existsSync(session.state)) return false;
    try {
        return stoppedMidRun(JSON.parse(readFileSync(session.state, 'utf8')) as AgentState);
    } catch (err) {
        console.warn(
            `continue ${t.id}: reading its session state failed; nothing to continue`,
            err,
        );
        return false;
    }
}

// The run's end in the session's meta, for the chat list: what failed, or nothing.
async function noteOutcome(
    store: ChatStore,
    t: ChatThread,
    record: RunRecord,
    retryable: boolean,
): Promise<void> {
    const session = store.existingSession(t);
    if (!session) return;
    const meta = await readSessionMeta(session);
    const failed = FAILED.has(record.status);
    if (failed) {
        meta.lastFailure = {
            runId: record.runId,
            at: record.finishedAt ?? new Date().toISOString(),
            code: retryable ? MODEL_UNAVAILABLE : record.status,
            message: (record.error ?? 'the run failed').slice(0, 500),
        };
    } else if (!meta.lastFailure) {
        return;
    } else {
        delete meta.lastFailure;
        delete meta.failureSeenAt;
    }
    writeSessionMeta(session, meta);
}

// The run statuses a chat list marks as failed; a cancel is the user's own doing.
const FAILED = new Set<RunRecord['status']>(['error', 'timeout', 'interrupted']);

type ResumeEngine = (
    engine: Engine,
    answers: Record<string, ResumeAnswer>,
    onEvent?: (event: AgentEvent) => void,
    signal?: AbortSignal,
) => ReturnType<typeof runEngine>;

// Read at call time: an older @zenera/engine without it still loads, and says so on resume.
function resumeEngineFn(): ResumeEngine {
    const fn = (engineLib as unknown as { resumeEngine?: ResumeEngine }).resumeEngine;
    if (!fn) throw new Error('this zen version cannot resume a suspended run; update zen');
    return fn;
}

type RetryEngine = (
    engine: Engine,
    onEvent?: (event: AgentEvent) => void,
    signal?: AbortSignal,
) => ReturnType<typeof runEngine>;

// The same for retry.
function retryEngineFn(): RetryEngine {
    const fn = (engineLib as unknown as { retryEngine?: RetryEngine }).retryEngine;
    if (!fn) throw new Error('this zen version cannot retry a failed run; update zen');
    return fn;
}

// The same for continue.
function continueEngineFn(): RetryEngine {
    const fn = (engineLib as unknown as { continueEngine?: RetryEngine }).continueEngine;
    if (!fn) throw new Error('this zen version cannot continue an interrupted run; update zen');
    return fn;
}

function startStream(res: Response): (events: AGUIEvent[]) => void {
    res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.socket?.setNoDelay(true);
    return (events) => {
        for (const e of events) {
            if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`);
        }
    };
}

// Follows a run to its end, or until the browser leaves; leaving does not stop the run.
function follow(res: Response, log: RunLog): void {
    const send = startStream(res);
    const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
    }, 15_000);
    const unfollow = log.follow({
        events: send,
        end: () => {
            clearInterval(heartbeat);
            res.end();
        },
    });
    res.on('close', () => {
        clearInterval(heartbeat);
        unfollow();
    });
}

// What the agent is given: the text, then where each file is. A chat begun with files alone is
// titled by their names, not by the block that lists them.
async function engineInput(engine: Engine, message: UserMessage): Promise<string> {
    const files = message.files ?? [];
    if (files.length && !message.text) {
        const meta = await readSessionMeta(engine.session);
        if (!meta.title)
            writeSessionMeta(engine.session, { ...meta, title: attachmentsTitle(files) });
    }
    return attachmentsText(message.text, files);
}

// Never throws: whatever ends the run is written to its log as the run's last event.
async function execute(
    store: ChatStore,
    t: ChatThread,
    run: ActiveRun,
    turn: Turn,
    memory: boolean,
    user: RunIdentity | null,
    access: RunAccess,
): Promise<void> {
    const { runId, log, controller } = run;
    let engine: Engine | undefined;
    const translator = new AguiTranslator({
        threadId: t.id,
        runId,
        resolve: async (p) => (engine ? engine.runner.services.payloads.get(p) : ''),
    });
    const input: RunAgentInput = {
        threadId: t.id,
        runId,
        messages:
            'message' in turn
                ? [
                      {
                          id: turn.message.id,
                          role: 'user',
                          content: contentOf(turn.message.text, turn.message.files ?? []),
                      },
                  ]
                : [],
        ...('resume' in turn ? { resume: turn.resume } : {}),
        tools: [],
        context: [],
        forwardedProps:
            'retry' in turn ? { retry: true } : 'continue' in turn ? { continue: true } : {},
    };
    log.append(translator.started(input));
    const maxMinutes = settings().maxRunMinutes;
    const timer = setTimeout(
        () =>
            controller.abort(
                new RunStop('timeout', `the run took longer than ${maxMinutes} minutes`),
            ),
        maxMinutes * 60_000,
    );
    const stopped = () =>
        controller.signal.reason instanceof RunStop ? controller.signal.reason : undefined;

    // runEngine calls back synchronously; translating may await payloads, so keep the order here.
    let chain = Promise.resolve();
    let pendingEnd: AgentEvent | undefined;
    const appendEvent = (ev: AgentEvent) => {
        chain = chain
            .then(async () => {
                const why = stopped();
                // Stopped for anything but a cancel: the run did not finish, say why instead.
                if (ev.type === 'run_finished' && !ev.branch && why && why.code !== 'cancelled') {
                    log.append(translator.fail(why, why.code));
                } else {
                    log.append(await translator.translate(ev));
                }
            })
            .catch((err) => console.error(`run ${runId}: translating ${ev.type}:`, err));
    };
    const onEvent = (ev: AgentEvent) => {
        // An engine result is not a successful turn until its files have been published.
        if (turn.contract?.files?.outputSchema && ev.type === 'run_finished' && !ev.branch)
            pendingEnd = ev;
        else appendEvent(ev);
    };

    try {
        engine = await openEngineFor(
            store.sessionFor(t),
            memory ? () => store.engineMemoryDir(t) : undefined,
            user,
            access,
        );
        const transfer = {
            workspace: engine.files,
            token: access.mcpToken,
            signal: controller.signal,
        };
        const files = turn.contract?.files;
        if ('message' in turn && files?.inputs) await prepareInputs(transfer, files.inputs);
        const before = {
            usage: engine.state?.usage,
            modelCalls: engine.state ? turns(engine.state) : 0,
            trajectoryLength: engine.state?.trajectory.length ?? 0,
        };
        const outcome =
            'message' in turn
                ? await runEngine(
                      engine,
                      await engineInput(engine, turn.message),
                      onEvent,
                      controller.signal,
                      turn.contract,
                      turn.agent,
                  )
                : 'resume' in turn
                  ? await resumeEngineFn()(
                        engine,
                        answersFor(engine.state, turn.resume),
                        onEvent,
                        controller.signal,
                    )
                  : 'retry' in turn
                    ? await retryEngineFn()(engine, onEvent, controller.signal)
                    : await continueEngineFn()(engine, onEvent, controller.signal);
        if (!stopped() && files && outcome.outcome?.kind === 'result') {
            outcome.outcome = files.outputSchema
                ? await snapshotResult(transfer, files.outputSchema, outcome.outcome)
                : { ...outcome.outcome, files: [] };
        }
        recordOutcome(run.record, outcome, before);
        const why = stopped();
        if (why) {
            run.record.status = why.code;
            run.record.error = why.message;
            delete run.record.outcome;
        }
        saveRecord(store.runsDir(t), run.record);
        if (pendingEnd) appendEvent(pendingEnd);
    } catch (err) {
        await chain;
        const why = stopped();
        if (!why) console.error(`run ${runId}:`, err);
        run.record.status = why?.code ?? 'error';
        delete run.record.outcome;
        run.record.error = why?.message ?? errorMessage(err);
        log.append(
            translator.fail(why ?? new Error(errorMessage(err)), why?.code ?? errorCode(err)),
        );
    } finally {
        clearTimeout(timer);
        await chain;
        log.append(translator.fail(new Error('the run ended without a result')));
        await engine?.close().catch((err) => console.error(`run ${runId}: closing:`, err));
        run.record.finishedAt = new Date().toISOString();
        run.record.durationMs ??= Date.now() - Date.parse(run.record.startedAt);
        try {
            saveRecord(store.runsDir(t), run.record);
        } catch (err) {
            console.error(`run ${runId}: saving diagnostics:`, err);
        }
        await noteOutcome(store, t, run.record, Boolean(engine?.state?.stalled)).catch((err) =>
            console.warn(
                `run ${runId}: noting its outcome for the chat list failed; not marked`,
                err,
            ),
        );
        await log.end().catch((err) => console.error(`run ${runId}: saving its log:`, err));
        runs.delete(t.id);
        store.changed?.(t, 'run-end');
    }
}

/** Runs may start again: a new server in a process whose previous one stopped. */
export function acceptRuns(): void {
    stopping = false;
    refusing = false;
}

export async function stopAllRuns(timeoutMs: number): Promise<void> {
    stopping = true;
    const all = [...runs.values()];
    for (const run of all) {
        run.controller.abort(
            new RunStop('interrupted', 'the run was interrupted: the server is stopping'),
        );
    }
    await Promise.race([
        Promise.all(all.map((run) => run.done)),
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
}

function coded(status: number, message: string, code: string): HttpError {
    return Object.assign(new HttpError(status, message), { code });
}

const runIdConflict = () =>
    coded(409, 'this run id has already been used for another input', 'run_id_conflict');

// The caller's tokens for this run's MCP tools (zenera-app's broker, mcp/broker.ts there):
// the agent's mcp_* tools', and its commands' (`zenera.mcp`, as ZEN_MCP_SCRIPT_TOKEN);
// whatever stands in front of the server decides who may send one.
function accessOf(req: Request): RunAccess {
    return {
        mcpToken: req.get('x-zenera-mcp-token') || null,
        mcpScriptToken: req.get(MCP_SCRIPT_TOKEN_HEADER) || null,
        browserUrl: browserUrlOf(req),
        // zenera-app's label for this chat in its commands' proxy URLs: the pod's proxy counts
        // their calls per chat. Not access: the proxy allows the same without it.
        proxyTag: req.get('x-zenera-proxy-tag') || null,
    };
}

/** A run.accept.v1 request: its digest, its files, and the claim found for it, if any. */
interface Claim {
    digest: string;
    /** a claim no run took up yet (the pod that made it went away); undefined: a new one */
    record?: RunRecord;
    attachments: Attachment[];
    asyncReply: boolean;
}

// A run sent again: its status (async), or its events - followed while it goes, else replayed.
async function replay(
    res: Response,
    dir: string,
    record: RunRecord,
    going: ActiveRun | undefined,
    asyncReply: boolean,
): Promise<void> {
    if (asyncReply) {
        res.status(202).json(runStatus(record, Boolean(going)));
        return;
    }
    res.set(REPLAY_HEADER, '1');
    if (going) {
        follow(res, going.log);
        return;
    }
    const ended = (await threadRunLogs(dir)).filter((r) => r.runId === record.runId).at(-1);
    if (!ended) {
        res.status(202).json(runStatus(record, false));
        return;
    }
    startStream(res)(await readRunLog(ended.file));
    res.end();
}

// Logs left by an attempt that never started (a claim's): a replay must find the one that runs.
function dropRunLogs(dir: string, runId: string): void {
    for (const log of runLogFiles(dir, runId)) rmSync(log, { force: true });
}

/**
 * Takes a claimed run (run.accept.v1): the claim is written and saved where it outlives this pod
 * before anything else, then the message's files are placed, then the run starts. Sent again, the
 * same request finds the claim (replay); one whose files went missing is answered 410 upload_gone
 * and keeps its claim, so the caller stages them again and sends the same run id.
 */
async function acceptClaim(
    store: ChatStore,
    t: ChatThread,
    req: Request,
    res: Response,
    turn: Turn,
    runId: string,
    claim: Claim,
    memory: boolean,
): Promise<void> {
    const dir = store.runsDir(t);
    if (claim.record) dropRunLogs(dir, runId);
    const record =
        claim.record ??
        claimRecord(dir, {
            runId,
            inputDigest: claim.digest,
            contract: turn.contract,
            expected: claim.attachments.length,
            generation: store.generation?.(req),
        });
    const run: ActiveRun = {
        runId,
        owner: t.owner,
        controller: new AbortController(),
        log: RunLog.open(dir, runId, settings().runLogMaxBytes),
        done: Promise.resolve(),
        record,
    };
    runs.set(t.id, run);
    // Not started after all: the slot is free again, and no log says it ran.
    const release = async (keepClaim: boolean) => {
        runs.delete(t.id);
        await run.log
            .end()
            .catch((err) => console.warn(`run ${runId}: closing an unused log failed`, err));
        rmSync(run.log.file, { force: true });
        if (!keepClaim) dropClaim(dir, runId);
    };
    try {
        await store.persist?.(t);
    } catch (err) {
        // A claim saved by an earlier attempt stays; a new one goes, so the caller may send again.
        await release(Boolean(claim.record));
        if (err instanceof HttpError) throw err;
        console.warn(`run ${runId}: saving its claim failed; not accepted`, err);
        res.set('Retry-After', '5');
        throw coded(503, `the run could not be accepted: ${errorMessage(err)}`, 'claim_failed');
    }

    const message = 'message' in turn ? turn.message : undefined;
    if (message?.uploads.length) {
        const places = store.uploads!(t);
        record.phase = 'preparing';
        saveRecord(dir, record);
        try {
            message.files = materializeUploads(
                places,
                claim.attachments.map((a) => ({
                    uploadId: a.uploadId,
                    name: a.name,
                    size: a.size,
                    sha256: a.sha256,
                    mimeType: a.mimeType,
                })),
                runId,
            );
        } catch (err) {
            const httpErr = uploadHttpError(err);
            record.phase = 'claimed';
            record.code = (httpErr as { code?: string }).code;
            saveRecord(dir, record);
            await release(true);
            throw httpErr;
        }
        record.attachments = {
            expected: claim.attachments.length,
            materialized: message.files.length,
        };
        sweepUploads(places.staging);
    }
    delete record.phase;
    delete record.code;
    saveRecord(dir, record);
    run.done = execute(store, t, run, turn, memory, runUser(req), accessOf(req));
    if (claim.asyncReply) {
        res.status(202).json(runStatus(record, true));
        return;
    }
    follow(res, run.log);
}

export function runsRouter(store: ChatStore): Router {
    const router = Router();

    router.use(
        uploadsRouter(store, () =>
            stopping
                ? 'the server is stopping, try again shortly'
                : refusing
                  ? 'this server is draining, try again shortly'
                  : null,
        ),
    );

    router.post('/:tid/runs', async (req, res) => {
        const t = store.thread(req);
        const resume = resumeOf(req.body);
        const turn: Turn = resume
            ? { resume }
            : req.body?.retry === true
              ? { retry: true }
              : req.body?.continue === true
                ? { continue: true }
                : { message: inputOf(req.body, Boolean(store.uploads)) };
        if (req.body?.contract !== undefined) {
            if (!('message' in turn))
                throw new HttpError(400, 'cannot replace a contract on continuation');
            try {
                turn.contract = parseContract(req.body.contract);
            } catch (err) {
                // Unsupported schemas are client input, not a server failure.
                if (err instanceof TypeError) throw new HttpError(400, err.message);
                throw err;
            }
        }
        // Who a new chat starts with; ignored once the chat has state (it keeps its agent).
        if (req.body?.agent !== undefined) {
            const agent = req.body.agent;
            if (!('message' in turn)) throw new HttpError(400, 'only a message can name an agent');
            if (typeof agent !== 'string' || !AGENT_NAME.test(agent)) {
                throw new HttpError(400, 'agent must be an agent name');
            }
            turn.agent = agent;
        }
        // run.accept.v1: a caller that names the run and says what it asks may send it again.
        const digest =
            typeof req.body?.inputDigest === 'string' ? String(req.body.inputDigest) : undefined;
        const asyncReply = acceptsAsync(req.get(ACCEPT_HEADER));
        if ((digest !== undefined || asyncReply) && !ID.test(req.body?.runId ?? '')) {
            throw new HttpError(400, 'a run sent with an inputDigest needs its runId');
        }
        if (asyncReply && digest === undefined) {
            throw new HttpError(400, `${ACCEPT_HEADER}: async needs an inputDigest`);
        }
        const runId = ID.test(req.body?.runId ?? '') ? String(req.body.runId) : randomUUID();
        // A server that reaches models with each run's own key has none for a run sent without one.
        if (settings().gatewayKey === 'run' && !req.get('x-zenera-mcp-token')) {
            throw new HttpError(401, RUN_TOKEN_REQUIRED);
        }
        // Over its storage quota, a user gets no new run (checked before the slot is taken).
        await store.admit?.(t);

        const dir = store.runsDir(t);
        let claim: Claim | undefined;
        if (digest !== undefined) {
            const attachments =
                'message' in turn ? attachmentsOf(req.body, turn.message.uploads) : [];
            const asked = inputDigest(
                'message' in turn
                    ? {
                          kind: 'message',
                          text: turn.message.text,
                          attachments,
                          contract: turn.contract,
                      }
                    : 'resume' in turn
                      ? { kind: 'resume', resume: turn.resume }
                      : 'retry' in turn
                        ? { kind: 'retry' }
                        : { kind: 'continue' },
            );
            if (asked !== digest) {
                throw Object.assign(
                    new HttpError(422, 'the inputDigest is not the digest of this input'),
                    { code: 'input_digest_mismatch' },
                );
            }
            const record = findRecord(dir, runId);
            if (record) {
                if (record.inputDigest !== digest) throw runIdConflict();
                const going = runs.get(t.id);
                const active =
                    going?.runId === runId && going.owner === t.owner ? going : undefined;
                // Sent again: never run twice. Only a claim no run took up yet goes on below.
                if (active || !record.phase) {
                    await replay(res, dir, record, active, asyncReply);
                    return;
                }
            } else if (runLogExists(dir, runId)) {
                throw runIdConflict();
            }
            claim = { digest, record, attachments, asyncReply };
        }

        if (stopping) {
            res.set('Retry-After', '5');
            throw coded(503, 'the server is stopping, try again shortly', 'stopping');
        }
        if (refusing) {
            res.set('Retry-After', '5');
            throw coded(503, 'this server is draining, try again shortly', 'draining');
        }
        const running = runs.get(t.id);
        // Answers to what the chat no longer waits on (a new message went first): nothing to run.
        if (!running && resume) {
            const waiting = waitingOn(store, t);
            if (!resume.some((e) => waiting.has(e.interruptId))) {
                res.status(409).json({
                    error: 'this chat is not waiting on those interrupts',
                    code: 'not_waiting',
                });
                return;
            }
        }
        if (running) {
            res.status(409).json({
                error: 'this chat is still answering',
                code: 'chat_busy',
                runId: running.runId,
            });
            return;
        }
        bindContract(store, t, turn);
        if (
            claim?.record &&
            !('message' in turn) &&
            canonicalJson(claim.record.contract ?? null) !== canonicalJson(turn.contract ?? null)
        ) {
            throw runIdConflict();
        }
        // A retry after a new message (or another retry) went first: nothing stalled to retry.
        if ('retry' in turn && !stalled(store, t)) {
            res.status(409).json({
                error: 'the last answer of this chat did not stop at a failed model call',
                code: 'nothing_to_retry',
            });
            return;
        }
        // Continue only a run that stopped part-way, not one that ended or waits on a person.
        if ('continue' in turn && !midRun(store, t)) {
            res.status(409).json({
                error: 'the last answer of this chat did not stop part-way',
                code: 'nothing_to_continue',
            });
            return;
        }
        if (runs.size >= settings().maxRuns) {
            res.set('Retry-After', '10');
            throw coded(
                429,
                'too many chats are answering in this project, try again shortly',
                'too_many_runs',
            );
        }
        // Whether the run gets the owner's memory; it no longer limits how many run at once.
        let memory: boolean;
        try {
            memory = usesMemory();
        } catch (err) {
            throw asHttpError(err);
        }
        const mine = [...runs.values()].filter((r) => r.owner === t.owner).length;
        if (mine >= store.maxOwnerRuns) throw coded(409, store.ownerBusy, 'owner_busy');

        if (claim) {
            await acceptClaim(store, t, req, res, turn, runId, claim, memory);
            return;
        }

        // The message's files move into the workspace now, all or none: a file gone (taken off,
        // or waiting longer than staging keeps it) refuses the message before it takes the slot.
        const message = 'message' in turn ? turn.message : undefined;
        if (message?.uploads.length) {
            const places = store.uploads!(t);
            try {
                message.files = commitUploads(places, message.uploads);
            } catch (err) {
                throw uploadHttpError(err);
            }
            sweepUploads(places.staging);
        }

        // Nothing awaited from the checks above to here: the thread's slot is taken at once.
        const record = startRecord(dir, runId, turn.contract);
        const run: ActiveRun = {
            runId,
            owner: t.owner,
            controller: new AbortController(),
            log: RunLog.open(dir, runId, settings().runLogMaxBytes),
            done: Promise.resolve(),
            record,
        };
        runs.set(t.id, run);
        run.done = execute(store, t, run, turn, memory, runUser(req), accessOf(req));
        follow(res, run.log);
    });

    // run.status.v1: where a run accepted earlier is now, without following it.
    router.get('/:tid/runs/:runId/status', (req, res) => {
        const t = store.thread(req);
        const runId = String(req.params.runId);
        if (!ID.test(runId)) throw new HttpError(400, 'invalid run id');
        const record = findRecord(store.runsDir(t), runId);
        if (!record) throw coded(404, 'no run by this id was accepted here', 'unknown_run');
        const going = runs.get(t.id);
        res.setHeader('Cache-Control', 'no-store');
        res.json(runStatus(record, going?.runId === runId && going.owner === t.owner));
    });

    router.get('/:tid/runs/:runId/events', async (req, res) => {
        const t = store.thread(req);
        const runId = String(req.params.runId);
        const run = runs.get(t.id);
        if (run && run.runId === runId && run.owner === t.owner) {
            follow(res, run.log);
            return;
        }
        const ended = (await threadRunLogs(store.runsDir(t))).find((r) => r.runId === runId);
        if (!ended) throw new HttpError(404, 'no such run');
        const events = await readRunLog(ended.file);
        startStream(res)(events);
        res.end();
    });

    router.post('/:tid/runs/:runId/cancel', (req, res) => {
        const t = store.thread(req);
        const run = runs.get(t.id);
        if (!run || run.runId !== req.params.runId || run.owner !== t.owner) {
            throw new HttpError(404, 'no such run');
        }
        run.controller.abort(new RunStop('cancelled', 'cancelled'));
        res.status(202).json({ ok: true });
    });

    // The user saw the chat's last failure: the list stops marking it.
    router.post('/:tid/seen', async (req, res) => {
        const t = store.thread(req);
        const session = store.existingSession(t);
        if (session) {
            const meta = await readSessionMeta(session);
            if (meta.lastFailure) {
                meta.failureSeenAt = new Date().toISOString();
                writeSessionMeta(session, meta);
            }
        }
        res.status(204).end();
    });

    router.delete('/:tid', async (req, res) => {
        const t = store.thread(req);
        const run = runs.get(t.id);
        if (run && run.owner === t.owner) {
            run.controller.abort(new RunStop('cancelled', 'the chat was deleted'));
            await run.done;
        }
        await store.removeThread(t);
        store.changed?.(t, 'changed');
        res.status(204).end();
    });

    return router;
}

export function runDebugRouter(store: ChatStore): Router {
    const router = Router();

    const records = (t: ChatThread) =>
        listRunRecords(store.runsDir(t), store.existingSession(t), currentRun(t)?.runId);

    router.get('/:tid/runs', async (req, res) => {
        const t = store.thread(req);
        res.setHeader('Cache-Control', 'no-store');
        res.json({ runs: await records(t) });
    });

    router.get('/:tid/runs/:runId', async (req, res) => {
        const t = store.thread(req);
        const run = (await records(t)).find((r) => r.runId === req.params.runId);
        if (!run) throw new HttpError(404, 'no such run');
        res.setHeader('Cache-Control', 'no-store');
        res.json({ run });
    });

    router.get('/:tid/runs/:runId/report', async (req, res) => {
        const t = store.thread(req);
        const html = await recordedReport(
            store.runsDir(t),
            store.existingSession(t),
            String(req.params.runId),
            settings().projectId,
        );
        res.setHeader('Cache-Control', 'no-store');
        res.json({ html });
    });

    return router;
}
