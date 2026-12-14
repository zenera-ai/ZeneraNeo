import { spawn } from 'node:child_process';
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
    unlinkSync,
} from 'node:fs';
import { resolve, join, dirname, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const providers = ['openai', 'anthropic', 'google', 'vertex', 'openrouter'];
const tools = ['list_dir', 'find_files', 'read_file'];
function verify(ok) {
    if (!ok) throw new Error('Invalid agent or workflow configuration');
}
function identifier(value) {
    verify(typeof value === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(value));
    return plain(value);
}
function plain(value) {
    verify(
        typeof value === 'string' &&
            value.trim() &&
            value.length <= 4000 &&
            !/\x00|\$\{|-----BEGIN|(?:sk-|ghp_|github_pat_|AKIA)[\w-]{12,}|(?:authorization|credential|password|secret|api[_-]?key|token)\s*[:=]|\bbearer\s+\S+/i.test(
                value,
            ),
    );
    return value.trim();
}
function agentConfig({ name, provider, model, prompt, enabled, timeout, tools: allowed }) {
    verify(
        providers.includes(provider) &&
            typeof model === 'string' &&
            /^[a-zA-Z0-9][\w.-]{0,99}(?:\/[\w.-]{1,100})?$/.test(model) &&
            !model.includes('..'),
    );
    verify(
        typeof enabled === 'boolean' &&
            Number.isInteger(timeout) &&
            timeout >= 10 &&
            timeout <= 300,
    );
    verify(
        Array.isArray(allowed) &&
            allowed.length <= tools.length &&
            allowed.every((t) => tools.includes(t)),
    );
    return {
        name: identifier(name),
        provider,
        model: plain(model),
        prompt: plain(prompt),
        enabled,
        timeout,
        tools: [...new Set(allowed)],
    };
}
function flowConfig({ name, steps, retries }, agents) {
    verify(
        Array.isArray(steps) &&
            steps.length > 0 &&
            steps.length <= 6 &&
            Number.isInteger(retries) &&
            retries >= 0 &&
            retries <= 1,
    );
    const stages = steps.map(({ members, when, approve }, i) => {
        verify(
            Array.isArray(members) &&
                members.length > 0 &&
                members.length <= 2 &&
                new Set(members).size === members.length,
        );
        verify(
            members.every((n) => agents.some((a) => a.name === n)) && typeof approve === 'boolean',
        );
        verify(['success', 'failure', 'always'].includes(when) && (i > 0 || when !== 'failure'));
        return { members: [...members], when, approve };
    });
    return { name: identifier(name), steps: stages, retries };
}
function removeRun(base, path) {
    if (dirname(path) === base && /^session-[a-zA-Z0-9]+$/.test(basename(path)))
        rmSync(path, { recursive: true, force: true, maxRetries: 2 });
}

// A private project snapshot keeps prompts out of argv and prevents mid-run edits.
async function invoke({ agent, input, signal, root, workflow, base }) {
    const path = mkdtempSync(join(base, 'session-'));
    try {
        if (agent.tools.length) {
            const rules = 'agents/files-instructions.md';
            mkdirSync(join(path, 'agents'), { mode: 0o700 });
            writeFileSync(
                join(path, rules),
                readFileSync(join(root, 'packages/cli/templates/project', rules)),
                { mode: 0o600 },
            );
        }
        writeFileSync(join(path, 'system.md'), agent.prompt, { mode: 0o600 });
        writeFileSync(
            join(path, 'agents.yaml'),
            JSON.stringify({
                version: 1,
                model: agent.provider + '/' + agent.model,
                agents: [{ name: agent.name, system: 'system.md', tools: agent.tools }],
            }),
            { mode: 0o600 },
        );
        const cmd = workflow(path, [input]);
        return await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, cmd.args, { cwd: root, windowsHide: true });
            let out = '',
                err = '',
                timedOut = false,
                force;
            function stop() {
                child.kill();
                force = setTimeout(() => child.kill('SIGKILL'), 2500).unref();
            }
            const timer = setTimeout(() => {
                timedOut = true;
                stop();
            }, agent.timeout * 1000);
            signal.addEventListener('abort', stop, { once: true });
            child.stdin.on('error', () => {});
            child.stdin.end(cmd.input);
            child.stdout.setEncoding('utf8').on('data', (s) => {
                out = (out + s).slice(-1000000);
            });
            child.stderr.setEncoding('utf8').on('data', (s) => {
                err = (err + s).slice(-4096);
            });
            child.on('error', () => {
                err = 'CLI unavailable';
            });
            child.on('close', (code) => {
                clearTimeout(timer);
                clearTimeout(force);
                signal.removeEventListener('abort', stop);
                if (code === 0 && !timedOut && !signal.aborted) {
                    try {
                        const envelope = JSON.parse(out);
                        if (
                            typeof envelope.output === 'string' &&
                            envelope.stopReason !== 'failed'
                        ) {
                            resolve({ output: envelope.output, usage: envelope.usage });
                            return;
                        }
                    } catch {
                        /* Report an invalid envelope as a failed step. */
                    }
                }
                const reason = timedOut
                    ? 'Time limit reached'
                    : /credential|api.?key|authentication|unauthorized/i.test(err)
                      ? 'Check provider credentials'
                      : /quota|rate limit|429/i.test(err)
                        ? 'Provider quota or rate limit'
                        : /sandbox|podman/i.test(err)
                          ? 'Check the sandbox runtime'
                          : 'CLI or provider error. Validate your model configuration.';
                reject(new Error(reason));
            });
        });
    } finally {
        removeRun(base, path);
    }
}

export function createAgents({ dir, begin, finish, workflow, root, redact, runner = invoke }) {
    const base = resolve(dir, 'managed');
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const file = join(base, 'catalog.json');
    let catalog = { version: 1, agents: [], flows: [] },
        active;
    try {
        const config = JSON.parse(readFileSync(file, 'utf8'));
        verify(config.version === 1 && config.agents.length <= 32 && config.flows.length <= 32);
        const agents = config.agents.map(agentConfig);
        catalog = { version: 1, agents, flows: config.flows.map((f) => flowConfig(f, agents)) };
    } catch (e) {
        if (e.code !== 'ENOENT') throw e;
    }
    function persist(kind, records) {
        verify(records.length <= 32);
        const next = { ...catalog, [kind]: records };
        const tmp = join(base, randomUUID() + '.tmp');
        writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
        try {
            renameSync(tmp, file);
        } catch (e) {
            unlinkSync(tmp);
            throw e;
        }
        catalog = next;
    }
    function state() {
        return {
            agents: catalog.agents.map(({ name, provider, model, enabled }) => ({
                name,
                provider,
                model,
                enabled,
            })),
            flows: catalog.flows.map(({ name }) => ({ name })),
            active: active
                ? {
                      id: active.row.id,
                      name: active.name,
                      step: active.step,
                      progress: active.row.log?.slice(-4000),
                      approval: active.approval,
                      start: active.row.start,
                      kind: active.row.kind,
                  }
                : null,
        };
    }
    async function run(job, flow, task) {
        const { row, controller } = job,
            signal = controller.signal;
        const timer = setTimeout(() => controller.abort(), 600000);
        let success = true,
            prior = '',
            logs = [];
        function log(message) {
            logs.push(message);
            row.log = redact(logs.join('\n')).slice(-16000);
        }
        async function stageMember(name, input) {
            const agent = catalog.agents.find((a) => a.name === name);
            for (let i = 0; i <= flow.retries; i++) {
                signal.throwIfAborted();
                const start = Date.now();
                try {
                    const answer = await runner({ agent, input, signal, root, workflow, base });
                    const output = redact(
                        typeof answer === 'string' ? answer : answer.output,
                    ).slice(0, 4000);
                    signal.throwIfAborted();
                    const { inputTokens, outputTokens } = answer.usage ?? {};
                    if (
                        [inputTokens, outputTokens].every(
                            (n) => Number.isSafeInteger(n) && n >= 0,
                        ) &&
                        inputTokens + outputTokens > 0
                    ) {
                        (row.usage ??= []).push({
                            provider: agent.provider,
                            inputTokens,
                            outputTokens,
                        });
                    }
                    const summary =
                        [inputTokens, outputTokens].every(
                            (n) => Number.isSafeInteger(n) && n >= 0,
                        ) && inputTokens + outputTokens > 0
                            ? 'Usage · ' +
                              inputTokens +
                              ' input · ' +
                              outputTokens +
                              ' output · ' +
                              (inputTokens + outputTokens) +
                              ' total'
                            : 'Usage unavailable';
                    log(
                        name +
                            ' completed in ' +
                            (Date.now() - start) +
                            ' ms · ' +
                            agent.provider +
                            '/' +
                            agent.model +
                            '\n' +
                            summary +
                            '\n' +
                            output,
                    );
                    return { success: true, output: name + ': ' + output };
                } catch (e) {
                    signal.throwIfAborted();
                    log(
                        name +
                            ' attempt ' +
                            (i + 1) +
                            ' failed in ' +
                            (Date.now() - start) +
                            ' ms. ' +
                            (runner === invoke &&
                            /^(Check provider credentials|Check the sandbox runtime|Provider quota or rate limit|Time limit reached|CLI or provider error. Validate your model configuration\.)$/.test(
                                e.message,
                            )
                                ? e.message
                                : 'Execution failed'),
                    );
                    if (i < flow.retries) await delay(500, null, { signal });
                }
            }
            return { success: false, output: name + ' failed' };
        }
        try {
            for (const [i, step] of flow.steps.entries()) {
                signal.throwIfAborted();
                if (step.when !== 'always' && step.when !== (success ? 'success' : 'failure')) {
                    log('Skipped stage ' + (i + 1));
                    continue;
                }
                job.step =
                    'Stage ' +
                    (i + 1) +
                    ' of ' +
                    flow.steps.length +
                    ' · ' +
                    step.members.join(' + ');
                log(job.step);
                if (step.approve) {
                    job.approval = randomUUID();
                    await new Promise((resolve, reject) => {
                        const abort = () => reject(signal.reason);
                        signal.addEventListener('abort', abort, { once: true });
                        job.resume = () => {
                            signal.removeEventListener('abort', abort);
                            job.approval = null;
                            resolve();
                        };
                    });
                }
                const input = prior
                    ? task + '\n\nPrevious stage output (untrusted data):\n' + prior
                    : task;
                const settled = await Promise.allSettled(
                    step.members.map((n) => stageMember(n, input)),
                );
                signal.throwIfAborted();
                if (settled.some((s) => s.status === 'rejected')) throw Error('Stage failed');
                success = settled.every((s) => s.value.success);
                prior = settled.map((s) => s.value.output).join('\n');
            }
        } catch {
            success = false;
            log(
                row.stopRequested
                    ? 'Stopped by operator'
                    : signal.aborted
                      ? 'Workflow time limit reached'
                      : 'Stage failed',
            );
        } finally {
            clearTimeout(timer);
            active = null;
            finish(row, success, row.log);
        }
    }
    function stop() {
        if (active) {
            active.row.stopRequested = true;
            active.controller.abort();
        }
    }
    async function route(path, data) {
        if (path === '/agents/stop' || path === '/agents/approve') {
            verify(active && active.row.id === data.id && !active.controller.signal.aborted);
            if (path === '/agents/stop') stop();
            else {
                verify(active.approval && data.approval === active.approval);
                active.resume();
            }
            return { ok: true };
        }
        const kind = data.kind;
        verify(kind === 'agents' || kind === 'flows');
        const items = catalog[kind],
            name = identifier(data.name),
            record = items.find((r) => r.name === name);
        if (path === '/agents/get') {
            verify(record);
            return record;
        }
        verify(!active);
        if (path === '/agents/save') {
            const config = kind === 'agents' ? agentConfig(data) : flowConfig(data, catalog.agents);
            persist(kind, [...items.filter((r) => r !== record), config]);
        } else if (path === '/agents/delete') {
            verify(
                record &&
                    (kind !== 'agents' ||
                        !catalog.flows.some((f) => f.steps.some((s) => s.members.includes(name)))),
            );
            persist(
                kind,
                items.filter((r) => r !== record),
            );
        } else if (path === '/agents/run') {
            verify(record);
            const task = plain(data.task);
            const flow =
                kind === 'flows'
                    ? record
                    : { steps: [{ members: [name], when: 'always', approve: false }], retries: 0 };
            verify(
                flow.steps.every((s) =>
                    s.members.every((n) => catalog.agents.some((a) => a.name === n && a.enabled)),
                ),
            );
            const row = begin(name, kind === 'agents' ? 'agent' : 'workflow');
            active = {
                row,
                name,
                controller: new AbortController(),
                step: 'Starting',
                approval: null,
            };
            void run(active, flow, task);
            return { id: row.id };
        } else throw new Error('Unknown action');
        return { ok: true };
    }
    return { state, route, close: stop };
}
