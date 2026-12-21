/**
 * Engine sandbox setup and credential forwarding used by zen run and server turns.
 * forwarded collects credential mounts, secret names and MODEL_CONTEXT_ENV settings;
 * the setup helpers build the sandbox specification and map per-run environment.
 * File credentials reach commands only when the project's keys policy allows them.
 * withholdGateway keeps the gateway's url and key out of commands when runs carry their own key.
 * zenRuntimeImage names this zen's runtime image, which a podman sandbox mounts for its `zen`.
 * platformSandboxEnv reads ZEN_SANDBOX_ENV: values a hosting platform sets in every sandbox, with
 * `{host}` naming the address at which a command reaches this machine; proxyUserEnv puts a run's
 * label in its proxy URLs, so the platform's proxy can count calls per run.
 */
import {
    DEFAULT_SANDBOX_IMAGE,
    GATEWAY_KEY_ENV,
    GATEWAY_URL_ENV,
    SANDBOX_GROUP,
    WORKSPACE_MOUNT,
    identityEnv,
    podmanSandbox,
    isHostOnlyEnv,
    type AgentProject,
    type ProjectConfig,
    type RunIdentity,
    type Sandbox,
    type SandboxFactory,
    type SandboxConfig,
    type Mount,
    type SandboxSpec,
} from '@zenera/neo';
import { createHash } from 'node:crypto';
import {
    cpSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineError, EXIT, stderrLogger, type Logger } from './errors.ts';
import { home as zenHome } from './home.ts';
import { resolveBuild, type ResolvedBuild } from './image.ts';
import { credentials, MODEL_CONTEXT_ENV } from './keys.ts';
import type { SessionPaths } from './session.ts';

// ---------------------------------------------------------------------------
// The sandbox, as zen wires it
//
// The library takes resolved values; the config states names and numbers. This
// is the layer between the two, and it owns the two decisions the library has
// no business making: which host variables are worth forwarding, and where the
// container's home directory lives.
//
// It lives in the session directory, which is the whole point. A session is
// already a self-contained thing — copy the directory and its conversation,
// memory and blobs travel with it — and a user's own `uv pip install` (`~/.local`) that vanished
// on close would be the only part of a session that did not. So `$HOME` is a
// bind mount into `.data/sandbox/home`, and what the agent installs for itself
// is still there when the session is opened again. Everything *outside* the
// mounts is throwaway, which is what keeps a stale container from becoming a
// second, invisible configuration.
// ---------------------------------------------------------------------------

/** Where the persistent home lives, inside the container. */
const HOME = '/home/agent';

/** Where a credential *file* is mounted, inside the container. */
const KEY_MOUNT = '/run/zenera/keys';

/**
 * The credentials the run is using, in the form a container takes.
 *
 * Two shapes, two mechanisms. A secret is forwarded by *name* — podman reads
 * the value from its own environment, so nothing is written into an argv that
 * `ps` will show. A service-account file has to be present as a file, so the
 * one file is bind-mounted read-only and the variable is rewritten to where it
 * landed; mounting the directory it came from would drag in whatever else the
 * user keeps beside it.
 *
 * This is the part of the design that gives something away, and it should be
 * said plainly: the sandbox runs code the model wrote, and a key it can read
 * is a key it can send. `keys: false`, or `network: none`, is the answer for a
 * project where that is not an acceptable trade.
 */
function forwarded(withholdGateway = false): {
    secrets: string[];
    env: Record<string, string>;
    mounts: Mount[];
} {
    const secrets: string[] = [];
    const env: Record<string, string> = {};
    const mounts: Mount[] = [];
    for (const cred of credentials()) {
        if (withholdGateway && isGatewayEnv(cred.env)) {
            continue;
        }
        if (cred.holds === 'file') {
            const at = `${KEY_MOUNT}/${basename(cred.value)}`;
            mounts.push({
                host: cred.value,
                at,
                readOnly: true,
                source: { kind: 'credential', name: cred.env },
            });
            env[cred.env] = at;
            continue;
        }
        secrets.push(cred.env);
    }
    // Not secrets, and useless without one: a service account says which
    // project it belongs to but never which region to call, and a gateway key
    // says nothing of where the gateway is.
    for (const name of MODEL_CONTEXT_ENV) {
        const value = process.env[name];
        if (value && !(withholdGateway && isGatewayEnv(name))) {
            env[name] = value;
        }
    }
    return { secrets, env, mounts };
}

/** The gateway's url and key: what `withholdGateway` keeps out of every command. */
function isGatewayEnv(name: string): boolean {
    return name === GATEWAY_URL_ENV || name === GATEWAY_KEY_ENV;
}

export interface SandboxSetup {
    /** where the session's commands run, and the files they see; podman for `zen run` */
    sandbox: Sandbox;
    /** the resolved base spec, for `zn sandbox status` and the image pre-warm */
    spec: SandboxSpec;
    /** where the workspace is in the sandbox, and so the name the file tools answer with */
    workdir: string;
    image: string;
    /** the Dockerfile behind `image`, when it came from one */
    build?: ResolvedBuild;
    /** host side of the container's `$HOME`, created only if it is ever needed */
    home: string;
    /** every tree bound into the container besides the workspace itself */
    mounts: readonly Mount[];
    /** where it runs, for people: `podman (this machine)`, or what a plugin calls itself */
    provider: string;
}

export interface SandboxInputs {
    config: ProjectConfig;
    session: SessionPaths;
    workspace: string;
    /** the project directory, which `build:` paths are relative to */
    root: string;
    readOnly?: boolean;
    /**
     * Trees to mount besides the workspace and the home — the project's assets
     * and its skill catalog. The same array goes to the file tools, so a path
     * a command prints is a path `read_file` accepts.
     */
    mounts?: readonly Mount[];
    /** `--image` */
    image?: string;
    /** `--no-keys`: refuse to forward credentials, whatever the config says */
    keys?: boolean;
    /**
     * Models are reached with each run's own gateway key (`ZEN_GATEWAY_KEY=run`
     * on a server), which is the host's and never a command's: the gateway's url
     * and key are kept out of the sandbox, whatever the config or `.env` names,
     * so code a command runs cannot spend on the run's account.
     */
    withholdGateway?: boolean;
    /**
     * Names from the project's `.env`, forwarded into the container the same
     * way a credential is — by name, so the value stays out of the argv.
     *
     * They travel with the keys rather than beside them: a `.env` is where an
     * api token lives, so `--no-keys` has to withhold it too or the flag is a
     * promise it does not keep.
     */
    env?: readonly string[];
    /** `false` overrides the config's `persist:` */
    persist?: boolean;
    /**
     * Who the run is acting for. Set on every command as `ZEN_USER_*`, never
     * on the container — see `execEnv` in the library for why.
     */
    identity?: RunIdentity;
    /** the host's per-run variables for every command (`EngineOptions.commandEnv`) */
    commandEnv?: Record<string, string>;
    /** the run's label in the platform's proxy URLs (`EngineOptions.proxyUser`) */
    proxyUser?: string;
    /** opens the sandbox; podman on this machine when unset */
    newSandbox?: SandboxFactory;
    /** what to call whatever `newSandbox` opens */
    provider?: string;
    /**
     * The runtime image whose `zen` commands get (mounted read-only, in front of PATH); null for
     * none. Unset: this zen's own, zenRuntimeImage().
     */
    zenRuntime?: string | null;
}

export function buildSandbox(opts: SandboxInputs): SandboxSetup {
    // An explicit --image is an answer, so there is nothing left to build.
    const build = opts.image ? undefined : resolveBuild(opts.root, opts.config.sandbox);
    const base = {
        ...(opts.config.sandbox ?? {}),
        ...(opts.image ? { image: opts.image } : {}),
        ...(opts.keys === false ? { keys: false } : {}),
        ...(opts.persist === false ? { persist: false } : {}),
    };
    const home = join(opts.session.data, 'sandbox', 'home');

    const mounts: Mount[] = [
        { host: home, at: HOME, source: { kind: 'home' } },
        { host: runtimeDir(), at: RUNTIME_DIR, readOnly: true, source: { kind: 'runtime' } },
        ...(opts.mounts ?? []),
    ];
    const keys = base.keys === false ? undefined : forwarded(opts.withholdGateway);
    if (keys) {
        mounts.push(...keys.mounts);
    }
    // Skills and assets are mounted read-only, and a python script run from a
    // read-only directory fails on writing its own `__pycache__` — a confusing
    // error about a file nobody asked for.
    // `ZENERA_AGENT` tells a `zen` run by `run_command` that no person is there.
    const extra = { HOME, PYTHONDONTWRITEBYTECODE: '1', ZENERA_AGENT: '1', ...(keys?.env ?? {}) };
    const names = opts.withholdGateway ? opts.env?.filter((n) => !isGatewayEnv(n)) : opts.env;
    const sandboxConfig = opts.withholdGateway
        ? { ...base, env: base.env?.filter((n) => !isGatewayEnv(n)) }
        : base;
    const spec = toSpec(sandboxConfig, extra, secretsOf(keys?.secrets, names));
    // After the config's names: the platform's value is the one that works from inside.
    const platform = platformSandboxEnv(spec, !opts.newSandbox);
    if (Object.keys(platform).length) {
        Object.assign((spec.env ??= {}), platform);
        spec.secrets = spec.secrets?.filter((name) => !(name in platform));
    }
    if (build) {
        spec.build = { dockerfile: build.dockerfile, context: build.context };
    }
    // Optional: offline, a sandbox without `zen` still runs every other command.
    const zen = opts.zenRuntime === undefined ? zenRuntimeImage() : opts.zenRuntime;
    const imageMounts = zen ? [{ image: zen, at: ZEN_RUNTIME_MOUNT, optional: true }] : [];

    const sandbox = (opts.newSandbox ?? podmanSandbox)({
        ...spec,
        root: opts.workspace,
        key: opts.session.id,
        readOnly: opts.readOnly,
        mounts,
        imageMounts,
        execEnv: {
            ...opts.commandEnv,
            ...proxyUserEnv(platform, opts.proxyUser),
            ...identityEnv(opts.identity),
        },
        execPaths: zen
            ? { ...RUNTIME_PATHS, PATH: [`${ZEN_RUNTIME_MOUNT}${ZEN_PATH_DIR}`] }
            : RUNTIME_PATHS,
    });

    return {
        sandbox,
        spec,
        workdir: spec.workdir ?? WORKSPACE_MOUNT,
        image: build?.tag ?? spec.image ?? DEFAULT_SANDBOX_IMAGE,
        build,
        home,
        mounts,
        provider: opts.newSandbox ? (opts.provider ?? 'the host') : PODMAN_PROVIDER,
    };
}

/** How the default sandbox is described. */
export const PODMAN_PROVIDER = 'podman (this machine)';

// ---------------------------------------------------------------------------
// Variables the host platform sets
//
// A platform that runs zen (a pod with a local proxy, say) has values every
// command needs and no project should have to name: `HTTPS_PROXY` pointing at
// that proxy. ZEN_SANDBOX_ENV carries them as JSON. They are not secrets - they
// go on the container as `NAME=value` - and `keys: false` does not withhold
// them, since they are how the platform reaches out rather than credentials.
//
// "This machine" is a different address depending on where a command runs:
// loopback with host networking or a sandbox that shares the host's (bwrap,
// a plugin), but the podman gateway name from a bridge container, whose own
// loopback is its own. `{host}` in a value is replaced with the right one; a
// sandbox without a network gets none of them.
// ---------------------------------------------------------------------------

export const SANDBOX_ENV = 'ZEN_SANDBOX_ENV';

/** How a podman bridge container reaches the machine it runs on. */
export const PODMAN_HOST = 'host.containers.internal';

/**
 * ZEN_SANDBOX_ENV for this sandbox, with `{host}` resolved. `podman`: the default podman
 * factory, where `bridge` is a network of its own; other factories share the host's.
 */
export function platformSandboxEnv(
    spec: Pick<SandboxSpec, 'network' | 'hardening'>,
    podman: boolean,
    env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
    const raw = env[SANDBOX_ENV]?.trim();
    if (!raw) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        throw new EngineError(
            `${SANDBOX_ENV} is not JSON: ${(err as Error).message}`,
            EXIT.usage,
            `set it to an object of names and string values, e.g. {"HTTPS_PROXY":"http://{host}:3128"}`,
        );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new EngineError(`${SANDBOX_ENV} must be a JSON object`, EXIT.usage);
    }
    const network = spec.network ?? (spec.hardening === 'strict' ? 'none' : 'bridge');
    if (network === 'none') return {};
    const host = podman && network === 'bridge' ? PODMAN_HOST : '127.0.0.1';
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string') {
            throw new EngineError(
                `${SANDBOX_ENV}: ${name} must be a variable name with a string value`,
                EXIT.usage,
            );
        }
        if (isHostOnlyEnv(name)) continue;
        out[name] = value.replaceAll('{host}', host);
    }
    return out;
}

const PROXY_NAMES = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY'];
const PROXY_USER = /^[A-Za-z0-9._~-]{1,128}:[A-Za-z0-9_-]{1,64}$/;

/**
 * The platform's proxy URLs with the run's `user:password` in them, for its commands: a run's
 * own value over the container's. Nothing for a malformed user or a URL that isn't plain
 * `http://host:port` (one with a user already is left as it is).
 */
export function proxyUserEnv(
    platform: Record<string, string>,
    user: string | undefined,
): Record<string, string> {
    if (!user || !PROXY_USER.test(user)) return {};
    const out: Record<string, string> = {};
    for (const name of PROXY_NAMES) {
        const value = platform[name];
        if (value && /^http:\/\/[^@/]+\/?$/.test(value)) {
            out[name] = `http://${user}@${value.slice('http://'.length)}`;
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// zen, inside the sandbox
//
// Commands run `zen` too (`zen page` checks a page an agent built), and it has
// to be this zen - for a checkout of zen, the code in the checkout. The sandbox base no longer carries one (@zenera/sandbox
// base.ts): it would tie the base, and every project layer on it, to a zen
// release. A podman sandbox mounts this release's runtime image instead —
// read-only, nothing copied, the same image an agent image copies /opt/zenera
// from (cli container.ts) — and puts its `zen` in front of PATH.
// ---------------------------------------------------------------------------

/** zen's prebuilt runtimes, one per release: `<repo>:<version>` (RELEASE.md). */
export const AGENT_RUNTIME_REPO = 'ghcr.io/zenera-ai/zenera-agent-runtime';

/**
 * Where a runtime keeps `zen` for commands: a directory holding nothing else, so a sandbox can
 * put it in front of PATH without hiding the image's own node.
 */
export const ZEN_PATH_DIR = '/opt/zenera/path';

/** Where a podman sandbox mounts the runtime image; its /opt/zenera is under this. */
export const ZEN_RUNTIME_MOUNT = '/opt/zenera/zen';

/** Where a runtime built from a checkout of zen is tagged: `<repo>:dev-<fingerprint>`. */
export const LOCAL_RUNTIME_REPO = 'localhost/zenera-agent-runtime';

/** The @zenera packages a runtime holds, in an order npm can install from files. */
export const RUNTIME_PACKAGES = [
    'sandbox',
    'neo',
    'view',
    'engine',
    'browser',
    'server',
    'cli',
] as const;

/**
 * The runtime image for this zen, or null when there is none to mount. A released zen mounts its
 * release's. A dev checkout (`npm run cli:link`) runs code no published image has, so it mounts one
 * built from the checkout itself, tagged by a fingerprint of the files it packs: the CLI's
 * preflight builds it (`ensureLocalRuntime`), again only after the code changes.
 * ZEN_AGENT_RUNTIME=local builds from the installed packages the same way; ZEN_AGENT_RUNTIME_IMAGE
 * names an image outright (a mirror).
 */
export function zenRuntimeImage(
    env: NodeJS.ProcessEnv = process.env,
    self: { version: string; installed: boolean } = ownRelease(),
    checkout: () => string | null = checkoutFingerprint,
): string | null {
    const override = env.ZEN_AGENT_RUNTIME_IMAGE?.trim();
    if (override) return override;
    if (self.installed && env.ZEN_AGENT_RUNTIME?.trim() !== 'local') {
        return `${AGENT_RUNTIME_REPO}:${self.version}`;
    }
    const print = checkout();
    return print ? `${LOCAL_RUNTIME_REPO}:dev-${print}` : null;
}

/** This package's version, and whether it came from npm; a release pins every @zenera package to one. */
function ownRelease(): { version: string; installed: boolean } {
    const manifest = fileURLToPath(new URL('../package.json', import.meta.url));
    const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string };
    return { version, installed: manifest.split(/[\\/]/).includes('node_modules') };
}

const require = createRequire(import.meta.url);

/**
 * Where an @zenera package is: the first node_modules on Node's search path that has it, real.
 * By directory rather than by entry, since not every package exports one (`@zenera/cli` does not).
 */
export function zenPackageDir(name: (typeof RUNTIME_PACKAGES)[number]): string {
    for (const dir of require.resolve.paths(`@zenera/${name}`) ?? []) {
        const at = join(dir, '@zenera', name);
        if (existsSync(join(at, 'package.json'))) return realpathSync(at);
    }
    throw new Error(`@zenera/${name} is not installed beside @zenera/engine`);
}

let fingerprint: string | null | undefined;

/**
 * What a runtime built from these packages would hold, cheaply: every file `npm pack` ships
 * (package.json's `files`), by path, size and mtime. A rebuild moves it; reading is a stat per
 * file, once per process. Null when a package cannot be found.
 */
function checkoutFingerprint(): string | null {
    if (fingerprint !== undefined) return fingerprint;
    const hash = createHash('sha256');
    try {
        for (const name of RUNTIME_PACKAGES) {
            const dir = zenPackageDir(name);
            const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
                files?: string[];
            };
            const shipped = ['package.json', ...(manifest.files ?? ['dist'])].filter(
                (f) => !f.startsWith('!'),
            );
            const visit = (rel: string): void => {
                const path = join(dir, rel);
                if (!existsSync(path) || /(^|[\\/])(node_modules|__pycache__)$/.test(rel)) return;
                const st = statSync(path);
                if (st.isDirectory()) {
                    for (const entry of readdirSync(path).sort()) visit(join(rel, entry));
                } else if (!rel.endsWith('.map')) {
                    hash.update(`${name}\0${rel}\0${st.size}\0${st.mtimeMs}\0`);
                }
            };
            shipped.forEach(visit);
        }
        fingerprint = hash.digest('hex').slice(0, 12);
    } catch (err) {
        // A layout this cannot read (a bundled zen, say): no runtime to build, the sandbox runs without zen.
        stderrLogger.warn(
            `cannot fingerprint the @zenera packages (${err instanceof Error ? err.message : String(err)}); sandboxes get no zen`,
        );
        fingerprint = null;
    }
    return fingerprint;
}

/**
 * The two sources of forwarded names, as one list: the credentials the keyring
 * selected, and whatever the project's `.env` declares. Deduped, because the
 * same variable named twice is the same `--env` twice.
 *
 * `undefined` in means keys are withheld, and the file goes with them.
 */
function secretsOf(
    secrets: readonly string[] | undefined,
    env: readonly string[] | undefined,
): string[] | undefined {
    if (!secrets) {
        return undefined;
    }
    return [...new Set([...secrets, ...(env ?? [])])].filter((name) => !isHostOnlyEnv(name));
}

/**
 * Config names a variable; this reads it. A name that is not set on this host
 * is simply not forwarded — an empty string in the container is a different
 * thing from an absent one, and tools test for absence.
 *
 * A name that has already been answered with a value drops off the forwarded
 * list: `--env NAME=value` and `--env NAME` are the same variable twice, and
 * the one that carries a value is the one that was resolved on purpose. That
 * matters for `GOOGLE_APPLICATION_CREDENTIALS`, which is rewritten here to
 * where the key file was mounted — a `.env` naming it must not put the host's
 * path back, since that path does not exist inside the container.
 */
function toSpec(
    config: SandboxConfig,
    extra: Record<string, string>,
    secrets?: readonly string[],
): SandboxSpec {
    const env: Record<string, string> = { ...extra };
    for (const name of config.env ?? []) {
        const value = process.env[name];
        if (value !== undefined && value !== '' && !isHostOnlyEnv(name)) {
            env[name] = value;
        }
    }
    return {
        image: config.image,
        cpus: config.cpus,
        memory: config.memory,
        network: config.network,
        workdir: config.workdir,
        timeout: config.timeout,
        hardening: config.hardening,
        user: config.user,
        persist: config.persist,
        env,
        secrets: secrets?.filter((name) => !(name in env)),
    };
}

/**
 * Whether anything in this project can reach a shell.
 *
 * Read off the *resolved* tool lists rather than off the config's selectors,
 * because `sandbox:*`, `*` and a bare name all mean the same thing by the time
 * the loader is done, and only one of those three is greppable.
 */
export function usesSandbox(project: AgentProject): boolean {
    return project.agents.some((a) => a.tools.some((t) => t.group === SANDBOX_GROUP));
}

/**
 * Gets the container engine ready before the first turn rather than at the
 * first tool call, so a missing engine costs an error instead of a round trip
 * and half a plan. Installing or starting one is a host decision with a user
 * attached to it, so the host supplies this; the engine only calls it.
 */
export type Preflight = (setup: SandboxSetup, yes?: boolean) => Promise<void>;

/** Where the container's `$HOME` lives must exist before podman mounts it. */
export function prepareHome(setup: SandboxSetup): void {
    mkdirSync(setup.home, { recursive: true });
}

// ---------------------------------------------------------------------------
// The `zenera` libraries
//
// What generated code calls to ask who it is running for. Python and Node,
// because those are what agents write; anything else reads `ZEN_USER_*`.
//
// One read-only copy for every session, at the same path in every sandbox:
// /opt/zenera/runtime/{python,node}/zenera. podman binds this machine's copy
// there (written once per content, in the zen home); the agent image has it
// there already. Every command gets both directories in front of PYTHONPATH and
// NODE_PATH, ahead of whatever the image set, so `import zenera` and
// `require('zenera')` work as they are (an ES `import` ignores NODE_PATH).
// ---------------------------------------------------------------------------

/**
 * The packaged sources, beside `src/` and `dist/` alike — also `@zenera/engine/runtime/*`,
 * for an image build that puts them in the image.
 */
export const RUNTIME_SOURCE = fileURLToPath(new URL('../runtime/', import.meta.url));

/** Where the libraries are, inside every sandbox. */
export const RUNTIME_DIR = '/opt/zenera/runtime';
export const RUNTIME_PYTHON = `${RUNTIME_DIR}/python`;
export const RUNTIME_NODE = `${RUNTIME_DIR}/node`;

const RUNTIME_PATHS = { PYTHONPATH: [RUNTIME_PYTHON], NODE_PATH: [RUNTIME_NODE] };

/** Lays the libraries out as a sandbox sees them: `python/zenera/`, `node/zenera/`. */
export function writeRuntime(dir: string): void {
    mkdirSync(join(dir, 'node'), { recursive: true });
    cpSync(join(RUNTIME_SOURCE, 'python'), join(dir, 'python'), { recursive: true });
    cpSync(join(RUNTIME_SOURCE, 'node'), join(dir, 'node', 'zenera'), { recursive: true });
}

/**
 * This machine's copy of the libraries: the agent image's own when it is one, else one in the
 * zen home per content — written once, by whichever process gets there first.
 */
export function runtimeDir(): string {
    if (existsSync(join(RUNTIME_PYTHON, 'zenera', '__init__.py'))) {
        return RUNTIME_DIR;
    }
    const dir = join(zenHome(), 'runtime', runtimeHash());
    if (!existsSync(dir)) {
        const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
        writeRuntime(tmp);
        try {
            renameSync(tmp, dir);
        } catch {
            // Another process wrote the same content first.
            rmSync(tmp, { recursive: true, force: true });
        }
    }
    return dir;
}

let hashed: string | undefined;

function runtimeHash(): string {
    if (hashed) return hashed;
    const hash = createHash('sha256');
    const walk = (rel: string): void => {
        for (const entry of readdirSync(join(RUNTIME_SOURCE, rel), { withFileTypes: true }).sort(
            (a, b) => a.name.localeCompare(b.name),
        )) {
            const path = join(rel, entry.name);
            if (entry.isDirectory()) {
                walk(path);
            } else {
                hash.update(`\0${path}\0`).update(readFileSync(join(RUNTIME_SOURCE, path)));
            }
        }
    };
    walk('');
    hashed = hash.digest('hex').slice(0, 12);
    return hashed;
}

/**
 * Best-effort teardown: losing a container must never lose a run. Closing is
 * also where a sandbox that keeps its files elsewhere persists them.
 */
export async function teardown(setup: SandboxSetup, logger: Logger = stderrLogger): Promise<void> {
    try {
        await setup.sandbox.close();
    } catch (err) {
        logger.warn(
            `could not clean up the sandbox: ${err instanceof Error ? err.message : String(err)}`,
        );
    }
}
