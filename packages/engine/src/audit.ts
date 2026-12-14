import {
    projectRegistry,
    readProjectConfig,
    type EmbeddingRef,
    type ModelRef,
    type ModelRequirement,
    type ProjectConfig,
} from '@zenera/neo';
import {
    envNames,
    form,
    gcloudAdc,
    isOwner,
    isProvider,
    SHAPES,
    type KeyOwner,
    type KeyStore,
} from './keys.ts';

/** How a host emphasises a name and dims a fix; plain text by default. */
export interface IssueStyle {
    bold: (s: string) => string;
    dim: (s: string) => string;
}

const PLAIN: IssueStyle = { bold: (s) => s, dim: (s) => s };

// ---------------------------------------------------------------------------
// The credential audit
//
// A project names models; the keyring holds credentials; nothing checks that
// the two meet until a client is built — and by then the only thing that can be
// said is that *one* model failed, in the words of whichever SDK was asked.
//
// This walks the other way: read the config, resolve every model it declares,
// and say which of them nothing can reach. Run before the project is loaded, so
// the answer arrives whether the load then succeeds or not.
// ---------------------------------------------------------------------------

/** Which key of the config named a reference: `model:`/`models:` or `embedding:`/`embeddings:`. */
export type DeclaredRole = 'model' | 'embedding';

export interface ModelIssue {
    /** the model as the config names it: an alias, or the ref itself */
    name: string;
    /** what the config declared it for */
    role: DeclaredRole;
    /** the provider it resolves to */
    provider: string;
    /** the variable that would carry the credential */
    env: string;
    /** `missing` — nothing to authenticate with. `dead` — rejected when checked.
     *  `blocked` — accepted, and then refused by the account behind it. */
    reason: 'missing' | 'dead' | 'blocked';
    /** the provider's own words, when it was the one to say no */
    detail?: string;
    /** what to do about a refusal that a new key would not fix */
    fix?: string;
    /** the keyring provider the fix names, when the kind is one of them */
    add?: KeyOwner;
}

/**
 * Every model the project names, keyed by how one would refer to it.
 *
 * The `models:` table comes first so a declared alias keeps its own name in the
 * report; a `model:` that names one collapses onto it rather than appearing
 * twice, and a `model:` that names no alias is a shorthand standing for itself.
 *
 * Embeddings are walked the same way and kept in their own list: an alias may
 * legitimately appear under both keys meaning two different things, and they
 * are two credentials to check either way.
 */
function declared(config: ProjectConfig): Map<DeclaredRole, Map<string, ModelRef | EmbeddingRef>> {
    // The schema widens `reasoningEffort` to `string` on purpose, which is the
    // one thing keeping a config's model spec from being a `ModelSpec`. The
    // loader hands the same cast to `models.model()` for the same reason.
    const models = new Map<string, ModelRef>(
        Object.entries(config.models ?? {}) as [string, ModelRef][],
    );
    const add = (into: Map<string, ModelRef | EmbeddingRef>, ref: string | undefined): void => {
        if (ref && !into.has(ref)) {
            into.set(ref, ref);
        }
    };
    add(models, config.model);
    for (const agent of config.agents) {
        add(models, agent.model);
    }

    const embeddings = new Map<string, EmbeddingRef>(
        Object.entries(config.embeddings ?? {}) as [string, EmbeddingRef][],
    );
    add(embeddings, config.embedding);

    return new Map([
        ['model', models],
        ['embedding', embeddings],
    ]);
}

/**
 * Whether a requirement is actually met, and under which variable.
 *
 * `satisfied` is the library's answer and it is about api keys, which is the
 * wrong question for Vertex: that kind is `keyOptional` because it can
 * authenticate from a service-account file instead. So both of its variables
 * are looked for, along with the file `gcloud` leaves behind.
 *
 * The variable named back is the one that is actually set, because a report
 * that named `VERTEX_API_KEY` while the audit silently checked
 * `GOOGLE_APPLICATION_CREDENTIALS` would be two answers to one question, and
 * the wrong one is the one people would act on. With nothing set there is no
 * such answer, so it names the form the provider is usually reached by.
 */
export function credentialFor(need: ModelRequirement): { env: string; present: boolean } {
    if (need.gateway) {
        return { env: need.apiKeyEnv, present: need.satisfied };
    }
    const provider = isProvider(need.kind) ? need.kind : undefined;
    // A provider with a file form can authenticate without an api key, which is
    // the only thing `satisfied` knows how to look for.
    if (provider && SHAPES[provider].forms.some((f) => f.holds === 'file')) {
        const set = envNames(provider).find((name) => process.env[name]);
        return { env: set ?? form(provider).env, present: Boolean(set) || Boolean(gcloudAdc()) };
    }
    return { env: need.apiKeyEnv, present: need.satisfied };
}

/**
 * Reports the models a run could not reach. Best effort by design: a config
 * that will not parse, or that names a provider that does not exist, is the
 * loader's to report — precisely, and with the offending key named. Guessing
 * at it here would only produce a worse version of the same message.
 *
 * Call *after* `KeyStore.materialize()`, so the keyring's keys are as visible
 * here as they will be to the library. `gatewayKey`: the run's own gateway key,
 * which then stands for `BIFROST_API_KEY` (`EngineOptions.gatewayKey`).
 */
export function auditModels(
    projectDir: string,
    store: KeyStore,
    gatewayKey?: string,
): ModelIssue[] {
    let config: ProjectConfig;
    try {
        config = readProjectConfig(projectDir).config;
    } catch {
        return [];
    }

    const registry = projectRegistry(config, gatewayKey === undefined ? {} : { gatewayKey });
    const issues: ModelIssue[] = [];

    for (const [role, refs] of declared(config)) {
        for (const [name, ref] of refs) {
            let need: ModelRequirement;
            try {
                need = registry.requirement(ref);
            } catch {
                continue;
            }

            const { env, present } = credentialFor(need);
            const provider: KeyOwner | undefined =
                need.gateway && isOwner(need.gateway)
                    ? need.gateway
                    : isProvider(need.kind)
                      ? need.kind
                      : undefined;

            if (!present) {
                issues.push({
                    name,
                    role,
                    provider: need.provider,
                    env,
                    reason: 'missing',
                    add: provider,
                });
                continue;
            }

            // A key that the provider itself rejected last time it was asked.
            // Said as a warning rather than an error because a key can be
            // reinstated between the check and the run, and a stale verdict must
            // not be the thing that stops a run from being attempted.
            const check = provider ? store.active(provider)?.check : undefined;
            if (check?.state === 'dead' || check?.state === 'blocked') {
                issues.push({
                    name,
                    role,
                    provider: need.provider,
                    env,
                    reason: check.state,
                    detail: check.detail,
                    fix: check.fix,
                    add: provider,
                });
            }
        }
    }

    return issues;
}

/**
 * One line, and the command that fixes it. A warning nobody can act on is
 * noise, so the fix is part of the sentence rather than something to go and
 * look up.
 */
export function describeIssue(issue: ModelIssue, { bold, dim }: IssueStyle = PLAIN): string {
    const what = `${bold(issue.name)} (${issue.provider}${issue.role === 'embedding' ? ', embedding' : ''})`;
    if (issue.reason === 'missing') {
        const fix = issue.add ? `zen key add ${issue.add}` : `set ${issue.env}`;
        return `${what} has no credential — ${issue.env} is not set; ${dim(fix)}`;
    }
    const why = issue.detail ? `: ${issue.detail}` : '';
    if (issue.reason === 'blocked') {
        const list = `zen models ls --${issue.role === 'embedding' ? 'embeddings' : 'chat'}`;
        return `${what} authenticated and was then refused${why} — ${dim(issue.fix ?? list)}`;
    }
    const fix = `zen key check ${issue.add ?? ''}`.trim();
    return `${what} was rejected when last checked${why} — ${dim(fix)}`;
}
