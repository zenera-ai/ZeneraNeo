/** @zenera/engine session execution for CLI and server. openEngine configures services;
 * runEngine starts chat or work turns, resumeEngine/retryEngine/continueEngine restore
 * checkpoints and envelope presents recorded outcomes. */
import {
    AgentRunner,
    FilePayloadStore,
    MemoryError,
    SKILLS_MOUNT,
    Workspace,
    type WorkspaceOptions,
    assertState,
    buildRunReport,
    compactIdentity,
    exaTools,
    fileTools,
    identityFromEnv,
    identityTools,
    isCheckpoint,
    isMemory,
    lastText,
    loadProject,
    memoryDir,
    readProjectConfig,
    entrypoint,
    type ProjectConfig,
    RemoteMemoryStore,
    renderReportHtml,
    sandboxTools,
    seedMemory,
    stoppedMidRun,
    turns,
    type AgentEvent,
    type AgentProject,
    type AgentState,
    type ModelRetryPolicy,
    type OutputContract,
    type WorkOutcome,
    type Input,
    type ResumeAnswer,
    type MemoryIndex,
    type RunIdentity,
    type RunResult,
    type RunStream,
    type SandboxFactory,
} from '@zenera/neo';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { auditModels, describeIssue, type ModelIssue } from './audit.ts';
import { loadProjectEnv } from './env.ts';
import {
    EXIT,
    EngineError,
    invalidError,
    stderrLogger,
    usageError,
    type Logger,
} from './errors.ts';
import { readJson, writeJson } from './home.ts';
import { KeyStore, assertUsable } from './keys.ts';
import {
    envPlugins,
    loadPlugins,
    mergePlugins,
    resolveMemoryTransport,
    resolveSandboxProvider,
    type LoadedPlugins,
    type PluginAgent,
    type ZenPlugin,
} from './plugins.ts';
import { projectMounts, type Project } from './projects.ts';
import { dropRunReports } from './report.ts';
import {
    buildSandbox,
    prepareHome,
    teardown,
    usesSandbox,
    type Preflight,
    type SandboxSetup,
} from './sandbox.ts';
import {
    acquire,
    createRun,
    readSessionMeta,
    runSnapshot,
    writeRunMeta,
    writeSessionMeta,
    type Held,
    type RunPaths,
    type SessionPaths,
} from './session.ts';

// ---------------------------------------------------------------------------
// The engine
//
// Everything `zen run` does that is not presentation. The TUI, the one-shot
// path and a server call exactly this, in the same order, which is what makes
// each of them a view rather than a mode: nothing is recorded only when someone
// is watching. What differs between hosts - where warnings go, how a container
// engine gets installed, how a run is drawn - comes in through the options.
// ---------------------------------------------------------------------------

/** Who a run acts for — re-exported so a host needs only this package. */
export type { RunIdentity } from '@zenera/neo';

/** A run drawn for a model to read, written beside it as `graph.mmd`. */
export type GraphRenderer = (
    state: AgentState,
    run: { runId: string; dir: string; workspace: string; memory?: string },
) => string;

export interface EngineOptions {
    project: Project;
    session: SessionPaths;
    readOnly?: boolean;
    /** default model override — `--model` */
    model?: string;
    /** sandbox image override — `--image` */
    image?: string;
    /** another directory to remember into — `--memory` */
    memoryDir?: string;
    /** recall only: nothing is written and several runs may share one graph */
    memoryReadOnly?: boolean;
    /**
     * An already-open graph to remember into instead of opening `memoryDir`.
     * Sessions may each open the same directory; handing them one index saves
     * every session loading the graph again.
     */
    memory?: MemoryIndex;
    /**
     * Whether a plugin may keep the memory (`ZenPlugin.memory`) instead of a directory on
     * this machine. Off unless the host says so: where its users' memory lives is the host's
     * choice. Ignored when `memory` is given or the project has no memory.
     */
    memoryPlugins?: boolean;
    /** a memory graph that starts an empty plugin-kept memory (`seedMemory`) */
    memorySeed?: string;
    /**
     * `memoryDir`, worked out only when no plugin keeps the memory — making it may cost the
     * host something (copying a seed), which a run whose memory is kept elsewhere should not.
     */
    localMemoryDir?: () => Promise<string | undefined>;
    /** whether credentials reach the sandbox — `--no-keys` sets this false */
    keys?: boolean;
    /**
     * The gateway key this run's models and embedders are reached with, in
     * place of `BIFROST_API_KEY` (`ModelRegistryOptions.gatewayKey`): a server
     * running many users' runs in one process gives each its own. When set, the
     * gateway's url and key are also kept out of every sandbox command.
     */
    gatewayKey?: string;
    /** answer the sandbox's install question without asking — `--yes` */
    yes?: boolean;
    /**
     * Hold back the warnings about the project rather than the run. A batch
     * opens one project a hundred times, and a hundred copies of the same
     * complaint is a worse report than one.
     */
    quiet?: boolean;
    /**
     * The session will never be resumed, so its containers are removed on close
     * whatever `persist:` says. A stopped one would only hold an engine lock.
     */
    disposable?: boolean;
    /** where warnings go; stderr when unset */
    logger?: Logger;
    /** a model the run cannot reach; `logger.warn` with a plain sentence when unset */
    onIssue?: (issue: ModelIssue) => void;
    /** readies the container engine when the project can shell out; nothing when unset */
    preflight?: Preflight;
    /**
     * Opens the session's sandbox — where its commands run and its files
     * live. Podman on this machine when unset, which is what `zen run` is; a
     * host with a sandbox service passes its own, and the file tools then read
     * the files where that sandbox keeps them.
     */
    newSandbox?: SandboxFactory;
    /** draws each finished run as `graph.mmd`; no graph when unset */
    graph?: GraphRenderer;
    /**
     * false: no `report.html` is written beside each run. A report embeds the
     * session's whole trajectory, so a long chat leaves one copy of it per turn;
     * a server that keeps chats against a quota builds one when asked instead
     * (`renderRunReport`). Written when unset, as `zen run` does.
     */
    report?: boolean;
    /**
     * Who the run is acting for — the person the host authenticated, not the
     * project's author and not the owner of the keys. `current_user` answers with it and
     * every sandbox command sees it as `ZEN_USER_*`.
     *
     * Unset, the engine takes `ZEN_USER_*` from its own environment, marked
     * `local`: that is how a `zen run` inside a sandbox keeps acting for the
     * same person, and how `zen run --as` works. `null` means nobody, and reads
     * nothing — a server that knows its runs have no user says so, rather than
     * letting whatever its own environment holds speak for one.
     */
    user?: RunIdentity | null;
    /**
     * Variables the host sets on every sandbox command for this run, beside `ZEN_USER_*`
     * (which win on a clash): what the run was given rather than what the machine is, such
     * as the browser it may use (`ZEN_BROWSER_URL`, `zen page`). Plain values on the
     * command's environment, so only what the run's own commands may read goes here.
     */
    commandEnv?: Record<string, string>;
    /**
     * A label for this run's calls through the platform's proxy (`ZEN_SANDBOX_ENV`'s
     * `HTTP(S)_PROXY`): set as the proxy URLs' `user:password` on every command, so the proxy
     * can count calls per run. Not a credential: the proxy decides access the same without it.
     */
    proxyUser?: string;
    /**
     * Tools the host brings — see `ZenPlugin`. Each plugin is asked once, here,
     * so its tools can hold what this run needs (who it is for, a credential
     * the host minted for it). Config selects them like any other tool, and a
     * name or group that clashes with a built-in is refused. The plugins
     * `ZEN_PLUGINS` names are added too, unless one of these has the same name.
     */
    plugins?: ZenPlugin[];
    /** false: ignore `ZEN_PLUGINS` and use only `plugins` */
    envPlugins?: boolean;
    /** how long a failing model call is made again (`RunnerOptions.modelRetry`); unset: the runner's */
    modelRetry?: ModelRetryPolicy;
    /**
     * false: a plugin that provides the sandbox is not asked, and podman on
     * this machine is used — `zen run --podman`. Its tools still load.
     */
    sandboxPlugins?: boolean;
}

export interface Engine {
    project: AgentProject;
    runner: AgentRunner;
    name: string;
    workspace: string;
    /** where the workspace appears inside the container */
    workspaceMount: string;
    /** every tree the file tools reach, and the names they reach them by */
    files: Workspace;
    /** whether the agent was denied every writing tool */
    readOnly: boolean;
    session: SessionPaths;
    /** the graph this session remembers into, when any agent has one */
    memory?: string;
    /** the session's accumulated state, when it has one */
    state?: AgentState;
    /** the containers this session may start; present whether or not it does */
    sandbox: SandboxSetup;
    lock: Held;
    graph?: GraphRenderer;
    /** whether each finished run writes `report.html` (`EngineOptions.report`) */
    report: boolean;
    /** who the run is acting for, when anyone */
    user?: RunIdentity;
    close(): Promise<void>;
}

/**
 * Wires the library to a session directory. Every store is file-backed and
 * rooted inside `.data/`, so a session is self-contained: copy the directory
 * and the whole conversation, its memory and its blobs travel with it.
 */
export async function openEngine(opts: EngineOptions): Promise<Engine> {
    const logger = opts.logger ?? stderrLogger;
    const onIssue = opts.onIssue ?? ((issue: ModelIssue) => logger.warn(describeIssue(issue)));
    const user = resolveUser(opts.user);

    // The machine's plugins are imported before the project's env file is read: a plugin may
    // configure itself from the environment when imported, and that must be the host's.
    const machinePlugins = opts.envPlugins === false ? [] : await envPlugins(logger);

    // Before the keyring, so the project's own file wins over the machine's
    // keys, and before the load, so `${VAR}` in agents.yaml can name anything
    // in it. The real environment still beats both.
    const env = loadProjectEnv(opts.project.dir);
    if (env?.refused.length && !opts.quiet) {
        logger.warn(
            `${env.path} sets ${env.refused.join(', ')} — ignored: who a run acts for, and ` +
                'which plugins load, are the host’s to say (zen run --as <user> to try one)',
        );
    }
    // Closed at most once each: a provider is asked before the tools are, and
    // an open that fails in between must not close it twice.
    const hostPlugins = mergePlugins(opts.plugins ?? [], machinePlugins).map(closingOnce);

    const keys = await KeyStore.open();
    keys.materialize();
    assertUsable(keys);

    // Said before the load, because the load stops at the first model it cannot
    // build: one SDK's words about one model, when the useful answer is which
    // of the project's models are reachable and which are not.
    for (const issue of auditModels(opts.project.dir, keys, opts.gatewayKey)) {
        if (!opts.quiet) {
            onIssue(issue);
        }
    }

    const meta = await readSessionMeta(opts.session);
    const workspace = resolve(meta.workspace);
    // Made when the session was; a state store that keeps files only, or a cleanup, can lose it
    // while empty, and sandboxes mount it as is (bwrap refuses a missing source).
    mkdirSync(workspace, { recursive: true });

    const payloads = new FilePayloadStore({ dir: opts.session.blobs, id: 'file' });

    // The config is read before the project is loaded because the sandbox is
    // configured by it and the tools have to exist before selectors can be
    // resolved against them. They are always registered, whether or not anyone
    // selects them: a project that names `sandbox:*` against an empty tool list
    // fails to load with "unknown tool", which would be a lie.
    let setup: SandboxSetup;
    let project: AgentProject;
    let files: Workspace;
    let memory: string | undefined;
    let memoryStore: RemoteMemoryStore | undefined;
    let plugins: LoadedPlugins | undefined;
    let providedBy: ZenPlugin | undefined;
    try {
        const { root, config } = readProjectConfig(opts.project.dir);
        // Where the sandbox runs is settled before anything is built on it:
        // the host's own factory, else a plugin's, else podman here.
        const chosen =
            opts.newSandbox || opts.sandboxPlugins === false
                ? undefined
                : await resolveSandboxProvider(hostPlugins, {
                      project: opts.project,
                      session: opts.session,
                      user,
                      config: config.sandbox,
                      logger,
                  });
        providedBy = chosen?.plugin;
        // Naming a directory declares the graph, but it cannot bind anyone to
        // it — so say when the run is pointed at a memory no agent will touch.
        if (opts.memoryDir && !opts.quiet && !config.agents.some((a) => a.memory)) {
            logger.warn('--memory names a directory no agent uses — none has `memory: true`');
        }
        const hasMemory = memoryDir(root, config, opts.memoryDir) !== undefined;
        if (hasMemory && !opts.memory && opts.memoryPlugins) {
            memoryStore = await keptMemory(hostPlugins, opts, user, logger);
        }
        const localDir = memoryStore
            ? undefined
            : (opts.memoryDir ?? (hasMemory ? await opts.localMemoryDir?.() : undefined));
        memory = memoryStore ? undefined : memoryDir(root, config, localDir);
        // Assets and the skill catalog are mounted for both, under one name.
        const mounts = projectMounts(root, config);
        setup = buildSandbox({
            config,
            root,
            session: opts.session,
            workspace,
            readOnly: opts.readOnly,
            image: opts.image,
            keys: opts.keys,
            ...(opts.gatewayKey !== undefined ? { withholdGateway: true } : {}),
            env: env?.names,
            mounts,
            identity: user,
            ...(opts.commandEnv ? { commandEnv: opts.commandEnv } : {}),
            ...(opts.proxyUser ? { proxyUser: opts.proxyUser } : {}),
            newSandbox: opts.newSandbox ?? chosen?.provider.newSandbox,
            provider: opts.newSandbox ? 'the host' : chosen?.provider.describe,
            ...(opts.disposable ? { persist: false } : {}),
        });
        // The sandbox's own files, by the names its commands use: what
        // `run_command` prints a path as, `read_file` accepts.
        const workspaceOptions: WorkspaceOptions = {
            fs: setup.sandbox.fs,
            root: setup.workdir,
            mount: setup.workdir,
            mounts: mounts.map(({ at, readOnly, source }) => ({ at, readOnly, source })),
            readOnly: opts.readOnly,
        };
        // The same view the file tools have, so a path the agent just wrote
        // resolves the same way when it asks memory to keep a copy.
        files = new Workspace(workspaceOptions);
        const builtins = [
            // Both groups are pointed at one directory, so both are told the
            // one name for it: whatever `run_command` prints a path as,
            // `read_file` accepts.
            ...fileTools(workspaceOptions),
            ...sandboxTools(setup.sandbox),
            // Registered whether or not a key exists: the credential is
            // read when a tool is called, so a project that names `exa:*`
            // loads on a machine that cannot yet search, and says so on the
            // turn that tried.
            ...exaTools(),
        ];
        // Every agent can ask who it is acting for without the project
        // having to know the tool exists; `-current_user` still takes it away.
        const always = identityTools(user);
        plugins = await loadPlugins(
            hostPlugins,
            {
                user,
                project: opts.project,
                session: opts.session,
                agents: pluginAgents(config),
                logger,
            },
            [...builtins, ...always],
        );
        project = await loadProject(opts.project.dir, {
            tools: [...builtins, ...plugins.tools],
            alwaysTools: always,
            skillsAt: SKILLS_MOUNT,
            memory: opts.memory,
            ...(memoryStore ? { memoryStore } : {}),
            memoryDir: localDir,
            memoryReadOnly: opts.memoryReadOnly,
            payloads,
            files,
            ...(opts.gatewayKey !== undefined ? { gatewayKey: opts.gatewayKey } : {}),
        });
    } catch (err) {
        memoryStore?.release();
        await (plugins ? plugins.close() : closeQuietly(providedBy, logger));
        throw invalidError(
            err instanceof Error ? err.message : String(err),
            err instanceof MemoryError && err.hint ? err.hint : `while loading ${opts.project.dir}`,
        );
    }
    const loaded = plugins;

    let state: AgentState | undefined;
    let lock: Held;
    let runner: AgentRunner;
    try {
        // Asked here rather than at the first `run_command`, so a host with no
        // container engine costs an error instead of a round trip. Nothing is
        // started: the container itself waits until something actually runs.
        if (usesSandbox(project)) {
            prepareHome(setup);
            await opts.preflight?.(setup, opts.yes);
        }

        // `recordRequests` is what makes the report show the exact bytes sent
        // rather than a reconstruction. It costs state size, and a CLI run is
        // written to disk once and inspected by a human — exactly the case the
        // library leaves it off for by default.
        //
        // `--model` becomes the runner's fallback rather than an alias, so it
        // overrides the config's `model:` without touching agents that pinned one.
        runner = project.runner({
            recordRequests: true,
            model: opts.model ? project.models.model(opts.model) : undefined,
            onModelError: loaded.onModelError,
            // With the editor's guardrails files for the agent making the call.
            onToolCall: loaded.onToolCall
                ? (ctx) =>
                      loaded.onToolCall!({
                          ...ctx,
                          guardrails: project.guardrails(ctx.state.agentName),
                      })
                : undefined,
            onToolResult: loaded.onToolResult,
            ...(loaded.instructions.length ? { hostInstructions: loaded.instructions } : {}),
            ...(opts.modelRetry ? { modelRetry: opts.modelRetry } : {}),
        });

        state = await loadState(opts.session);
        lock = acquire(opts.session);
    } catch (err) {
        await loaded.close();
        throw err;
    }

    return {
        project,
        runner,
        name: opts.project.name,
        workspace,
        workspaceMount: setup.workdir,
        files,
        readOnly: Boolean(opts.readOnly),
        session: opts.session,
        memory,
        state,
        sandbox: setup,
        lock,
        graph: opts.graph,
        report: opts.report !== false,
        user,
        close: async () => {
            await teardown(setup, logger);
            // A host-supplied graph is the host's to release.
            if (!opts.memory) {
                project.close();
            }
            await loaded.close();
            lock.release();
        },
    };
}

/**
 * The memory a plugin keeps for this run, seeded when it is new. A host that cannot be
 * reached now is read on first use instead, so a run still starts: its memory tools fail
 * until the host answers, and nothing is ever written to a directory here instead.
 */
async function keptMemory(
    plugins: readonly ZenPlugin[],
    opts: EngineOptions,
    user: RunIdentity | undefined,
    logger: Logger,
): Promise<RemoteMemoryStore | undefined> {
    const kept = await resolveMemoryTransport(plugins, {
        user,
        project: opts.project,
        session: opts.session,
        logger,
    });
    if (!kept) {
        return undefined;
    }
    let store: RemoteMemoryStore;
    try {
        store = await RemoteMemoryStore.open(kept.transport);
    } catch (err) {
        logger.warn(
            `memory kept by ${kept.transport.location} is unreachable; reading it on first use: ${err instanceof Error ? err.message : String(err)}`,
        );
        return RemoteMemoryStore.later(kept.transport);
    }
    if (opts.memorySeed && isMemory(opts.memorySeed)) {
        try {
            await seedMemory(store, opts.memorySeed);
        } catch (err) {
            logger.warn(
                `memory kept by ${kept.transport.location}: seeding from ${opts.memorySeed} failed; it starts empty: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }
    return store;
}

/** A plugin whose `close` runs once, however many paths reach it. */
function closingOnce(plugin: ZenPlugin): ZenPlugin {
    let closing: Promise<void> | undefined;
    return {
        name: plugin.name,
        ...(plugin.tools ? { tools: (ctx) => plugin.tools!(ctx) } : {}),
        ...(plugin.sandbox ? { sandbox: (ctx) => plugin.sandbox!(ctx) } : {}),
        // Dropped here, runs would remember into a directory instead of the host's memory.
        ...(plugin.memory ? { memory: (ctx) => plugin.memory!(ctx) } : {}),
        // Dropped here, a refused model call would fail the run instead of suspending it.
        ...(plugin.modelError ? { modelError: (err, ctx) => plugin.modelError!(err, ctx) } : {}),
        // Dropped here, guardrails would never be asked (zenera-plugins' guard.ts).
        ...(plugin.toolCall ? { toolCall: (ctx) => plugin.toolCall!(ctx) } : {}),
        ...(plugin.toolResult
            ? { toolResult: (result, ctx) => plugin.toolResult!(result, ctx) }
            : {}),
        // Dropped here, the host's prompt text would never reach the agents.
        ...(plugin.instructions ? { instructions: (ctx) => plugin.instructions!(ctx) } : {}),
        close: () => (closing ??= Promise.resolve(plugin.close?.())),
    };
}

async function closeQuietly(plugin: ZenPlugin | undefined, logger: Logger): Promise<void> {
    try {
        await plugin?.close?.();
    } catch (err) {
        logger.warn(
            `plugin ${plugin?.name}: close failed: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
}

/**
 * The identity a run acts for: what the host said, or — when it said nothing —
 * what the environment carries, which is never more than `local`. Validated
 * here because it is about to become variables and a container's argv: a
 * newline in an id is not an id.
 */
export function resolveUser(given: RunIdentity | null | undefined): RunIdentity | undefined {
    if (given === null) {
        return undefined;
    }
    const user = given ? compactIdentity(given) : identityFromEnv(process.env);
    if (!user) {
        return undefined;
    }
    if (!user.id.trim()) {
        throw usageError('the run’s user has an empty id');
    }
    for (const [key, value] of Object.entries(user)) {
        if (typeof value === 'string' && /[\0\r\n]/.test(value)) {
            throw usageError(`the run’s user ${key} has a control character in it`);
        }
    }
    return user;
}

async function loadState(session: SessionPaths): Promise<AgentState | undefined> {
    if (!existsSync(session.state)) {
        return undefined;
    }
    const json = await readJson<unknown>(session.state, undefined);
    try {
        return assertState(json);
    } catch {
        throw invalidError(
            `${session.state} is not a usable run state`,
            'start a fresh session with --new',
        );
    }
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export interface Mount {
    /** the directory on this machine */
    host: string;
    /** where it appears to the agent */
    at: string;
    readOnly: boolean;
}

/** Every tree the agent can see, the workspace first. */
export function mounts(engine: Engine): Mount[] {
    return [
        { host: engine.workspace, at: engine.workspaceMount, readOnly: engine.readOnly },
        ...engine.sandbox.mounts.map((m) => ({
            host: m.host,
            at: m.at,
            readOnly: Boolean(m.readOnly),
        })),
    ];
}

export interface RunOutcome {
    contract?: OutputContract;
    outcome?: WorkOutcome;
    run: RunPaths;
    result: RunResult<string>;
    text: string;
    durationMs: number;
    /** where the report landed, when one could be rendered */
    report?: string;
    /** where the Mermaid graph landed, when one could be emitted */
    graph?: string;
}

/**
 * What one finished run looks like to a program: `zen run --json` prints it,
 * and a batch writes one beside every item. The same function on purpose — a
 * batch whose items were shaped differently would make every consumer of a
 * single run a special case.
 */
export function envelope(engine: Engine, outcome: RunOutcome): Record<string, unknown> {
    return {
        session: { id: engine.session.id, dir: engine.session.dir },
        run: {
            id: outcome.run.id,
            dir: outcome.run.dir,
            input: outcome.run.input,
            output: outcome.run.output,
            meta: outcome.run.meta,
            ...(outcome.report ? { report: outcome.report } : {}),
            ...(outcome.graph ? { graph: outcome.graph } : {}),
        },
        mounts: mounts(engine),
        ...(engine.user ? { user: engine.user } : {}),
        agent: outcome.result.agent,
        stopReason: outcome.result.stopReason,
        durationMs: outcome.durationMs,
        usage: outcome.result.usage,
        output: outcome.text,
        ...(outcome.contract ? { contract: outcome.contract, outcome: outcome.outcome } : {}),
    };
}

/**
 * One turn. The session's state decides whether this starts a run or continues
 * one — which is the whole of what `resume` used to be, and why it is not a
 * command. A run that stopped part-way (a crash) is not taken up again: its
 * calls still pending get an error result, and the message is answered after.
 */
export async function runEngine(
    engine: Engine,
    input: Input,
    onEvent?: (event: AgentEvent) => void,
    signal?: AbortSignal,
    contract?: OutputContract,
    agent?: string,
): Promise<RunOutcome> {
    const startedAt = new Date();
    const state = engine.state;
    // `agent` only chooses who a new chat starts with; a chat keeps its agent in its state.
    if (!state && agent !== undefined && !engine.project.agents.some((a) => a.name === agent)) {
        throw new EngineError(`unknown agent "${agent}"`, EXIT.invalid);
    }
    const stream = state
        ? engine.runner.send<string>(state, input, {
              signal,
              contract,
              interrupted: stoppedMidRun(state) ? state.pendingToolCalls : [],
          })
        : engine.runner.run<string>(agent ?? engine.project.entry, input, { signal, contract });
    const result = await drive(engine, stream, onEvent);
    const durationMs = Date.now() - startedAt.getTime();

    engine.state = result.state;
    const outcome = await record(engine, input, result, startedAt, durationMs);
    if (result.stopReason === 'failed') {
        throw new EngineError(
            result.state.error ?? 'the run failed',
            EXIT.failed,
            `report: ${outcome.run.report}`,
        );
    }
    return outcome;
}

/**
 * Continues a session whose last run stopped `suspended`: `answers` answer its
 * suspended calls (re-run, a result, or cancelled - see `ResumeAnswer`). The
 * run is recorded like any other turn; its input reads as the answers given.
 * Calls left unanswered keep it suspended.
 */
export async function resumeEngine(
    engine: Engine,
    answers: Record<string, ResumeAnswer>,
    onEvent?: (event: AgentEvent) => void,
    signal?: AbortSignal,
): Promise<RunOutcome> {
    if (!engine.state?.suspended?.length) {
        throw usageError('this session is not waiting on anything to resume');
    }
    const input = `(resumed: ${Object.entries(answers)
        .map(([id, a]) => `${id} ${a.status}`)
        .join(', ')})`;
    return goOn(
        engine,
        engine.state,
        input,
        { answers, interrupted: inflightCalls(engine.session), signal },
        onEvent,
    );
}

/**
 * Continues a session whose last run stalled at a model call its provider kept
 * refusing (`state.stalled`): the call is made again, and the run goes on from
 * there as if it had not stopped. Recorded like any other turn.
 */
export async function retryEngine(
    engine: Engine,
    onEvent?: (event: AgentEvent) => void,
    signal?: AbortSignal,
): Promise<RunOutcome> {
    const stall = engine.state?.stalled;
    if (!engine.state || !stall) {
        throw usageError('the last run of this session did not stop at a failed model call');
    }
    return goOn(engine, engine.state, `(retried: ${stall.callId})`, { signal }, onEvent);
}

/**
 * Continues a session whose last run stopped part-way (`stoppedMidRun`: the
 * process went away, or it was stopped or cancelled between steps) from the
 * last step it saved. The tool call it was executing then is not made again: it
 * gets an error result saying it may or may not have taken effect. Calls of the
 * same answer it had not reached yet run as usual. Recorded like any other turn.
 */
export async function continueEngine(
    engine: Engine,
    onEvent?: (event: AgentEvent) => void,
    signal?: AbortSignal,
): Promise<RunOutcome> {
    if (!engine.state || !stoppedMidRun(engine.state)) {
        throw usageError('the last run of this session did not stop part-way');
    }
    return goOn(
        engine,
        engine.state,
        '(continued)',
        { interrupted: inflightCalls(engine.session), signal },
        onEvent,
    );
}

async function goOn(
    engine: Engine,
    state: AgentState,
    input: string,
    opts: {
        answers?: Record<string, ResumeAnswer>;
        interrupted?: readonly string[];
        signal?: AbortSignal;
    },
    onEvent?: (event: AgentEvent) => void,
): Promise<RunOutcome> {
    const startedAt = new Date();
    const result = await drive(engine, engine.runner.resume<string>(state, opts), onEvent);
    const durationMs = Date.now() - startedAt.getTime();
    engine.state = result.state;
    const outcome = await record(engine, input, result, startedAt, durationMs);
    if (result.stopReason === 'failed') {
        throw new EngineError(
            result.state.error ?? 'the run failed',
            EXIT.failed,
            `report: ${outcome.run.report}`,
        );
    }
    return outcome;
}

/** The tool call a run was executing when it last saved (`SessionPaths.inflight`). */
export interface InflightCall {
    callId: string;
    name: string;
    startedAt: string;
}

/** The call a run that went away was executing, if it was executing one. */
export function readInflight(session: SessionPaths): InflightCall | undefined {
    let text: string;
    try {
        text = readFileSync(session.inflight, 'utf8');
    } catch (err) {
        // No marker: the run was between calls, or ended and removed it.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw err;
    }
    try {
        const call = JSON.parse(text) as Partial<InflightCall>;
        return typeof call.callId === 'string' ? (call as InflightCall) : undefined;
    } catch (err) {
        console.warn(`session ${session.id}: ${session.inflight} is unreadable; ignored`, err);
        return undefined;
    }
}

function inflightCalls(session: SessionPaths): string[] {
    const call = readInflight(session);
    return call ? [call.callId] : [];
}

/**
 * Takes a run to its end, saving it as it goes: the state after every step of
 * the trunk (a branch's work reaches the trunk at its join), and the tool call
 * being executed, so a process that goes away mid-run loses at most that step.
 */
async function drive(
    engine: Engine,
    stream: RunStream<string>,
    onEvent?: (event: AgentEvent) => void,
): Promise<RunResult<string>> {
    const { session } = engine;
    let saved: AgentState | undefined;
    const save = (event: AgentEvent): void => {
        if (!isCheckpoint(event) || event.branch) return;
        if (
            event.type === 'run_finished' ||
            event.type === 'branch_started' ||
            event.type === 'branch_finished'
        ) {
            return;
        }
        // Every step makes a new state object: the same one is already on disk.
        if (event.state !== saved) {
            writeJson(session.state, event.state, 0o644);
            saved = event.state;
        }
        if (event.type === 'before_tool_call') {
            const call: InflightCall = {
                callId: event.call.callId,
                name: event.call.name,
                startedAt: new Date().toISOString(),
            };
            writeJson(session.inflight, call, 0o644);
        } else if (event.type === 'after_tool_call') {
            rmSync(session.inflight, { force: true });
        }
    };
    for await (const event of stream) {
        try {
            save(event);
        } catch (err) {
            if (isCheckpoint(event) && event.state.work) {
                throw new Error(`checkpoint work item ${session.id} ${event.type}`, { cause: err });
            }
            console.warn(
                `run ${session.id}: saving its ${event.type} step failed; the run goes on`,
                err,
            );
        }
        onEvent?.(event);
    }
    return stream.final();
}

/**
 * Everything a finished turn leaves behind. The session state is written first:
 * if the report fails to render, the conversation is still resumable, which is
 * the ordering that loses least.
 */
async function record(
    engine: Engine,
    input: Input,
    result: RunResult<string>,
    startedAt: Date,
    durationMs: number,
): Promise<RunOutcome> {
    const { session } = engine;
    writeJson(session.state, result.state, 0o644);
    rmSync(session.inflight, { force: true });

    const meta = await readSessionMeta(session);
    meta.lastRunAt = new Date().toISOString();
    meta.title ??= title(input);
    writeSessionMeta(session, meta);

    const run = createRun(session);
    const text = result.state.work
        ? result.output
        : await lastText(result.state, engine.runner.services.payloads);

    await writeFile(run.input, `${asText(input)}\n`, 'utf8');
    await writeFile(run.output, `${text}\n`, 'utf8');

    let report: string | undefined;
    if (engine.report) {
        try {
            const built = await buildRunReport(result.state, engine.runner.services.payloads, {
                title: `${engine.name} · ${run.id}`,
                architecture: await engine.runner.describe(),
                memory: engine.runner.services.memory?.store,
                // Links to the trees on this machine — the ones the tools reach.
                mounts: mounts(engine)
                    .filter(
                        (m) =>
                            m.at === engine.workspaceMount ||
                            engine.files.mounts.some((f) => f.at === m.at),
                    )
                    .map((m) => ({ at: m.at, href: pathToFileURL(m.host).href })),
            });
            await writeFile(run.report, renderReportHtml(built), 'utf8');
            report = run.report;
        } catch {
            // A report is a convenience. Losing it must not lose the run.
        }
    } else {
        // Sessions from before the host turned reports off still hold one per turn.
        await dropRunReports(session).catch((err) =>
            console.warn(`record ${session.id}: removing old run reports failed; they stay`, err),
        );
    }

    // The same trajectory for the other reader. `report.html` is for a person;
    // this is what `zen inspect graph` prints, written down while the state is
    // already in hand — a batch of a hundred items is otherwise a hundred more
    // commands to run before anything can be read.
    let graph: string | undefined;
    try {
        if (engine.graph) {
            await writeFile(
                run.graph,
                engine.graph(result.state, {
                    runId: run.id,
                    dir: run.dir,
                    workspace: engine.workspace,
                    memory: engine.memory,
                }),
                'utf8',
            );
            graph = run.graph;
        }
    } catch {
        // Same rule as the report: a view of the run is not the run.
    }

    writeRunMeta(run, {
        version: 1,
        id: run.id,
        session: session.id,
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs,
        agent: result.agent,
        stopReason: result.stopReason,
        turns: turns(result.state),
        usage: result.usage,
        workspace: engine.workspace,
        memory: engine.memory,
        ...(engine.user ? { user: engine.user } : {}),
        error: result.state.error,
        snapshot: runSnapshot(result.state),
    });

    const contract = result.state.spec.contract;
    const outcome = result.stopReason === 'final' ? result.state.work?.outcome : undefined;
    return {
        run,
        result,
        text,
        durationMs,
        report,
        graph,
        ...(contract ? { contract, outcome } : {}),
    };
}

function asText(input: Input): string {
    if (typeof input === 'string') {
        return input;
    }
    return input
        .map((part) => {
            if (typeof part === 'string') {
                return part;
            }
            if ('text' in part && typeof part.text === 'string') {
                return part.text;
            }
            // A media shorthand is a single key; naming it is more useful in a
            // transcript than printing the url or the base64 behind it.
            return `[${Object.keys(part)[0] ?? 'part'}]`;
        })
        .join('\n');
}

/** A session's label in a picker: the first thing that was ever asked of it. */
function title(input: Input): string {
    const text = asText(input).replace(/\s+/g, ' ').trim();
    return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

/** The agents a plugin may offer, the one a new chat starts with first. */
function pluginAgents(config: ProjectConfig): PluginAgent[] {
    const first = entrypoint(config);
    return [...config.agents]
        .sort((a, b) => Number(b.name === first) - Number(a.name === first))
        .map((a) => ({
            name: a.name,
            ...(a.description ? { description: a.description } : {}),
            default: a.name === first,
        }));
}
