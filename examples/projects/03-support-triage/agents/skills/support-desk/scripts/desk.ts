// The agents' one tool: a thin client for the support-desk gateway.
// Runs inside the sandbox as `node /skills/support-desk/scripts/desk.ts <command>`.
// It has no credentials and no write access of its own; every rule is
// enforced by the gateway on the host.
//
//   sync                                  pull the inbox; print messages awaiting triage
//   triage <file.json> --model <id>       submit the triage agent's classifications
//   triage-rules                          classify what is pending with the keyword baseline
//   schedule <operationId> <file.json> [--slot <start>/<end>] [--no-confirmation]
//   status <operationId>                  one operation's state, proposal and evidence
//   execute <operationId>                 book an operator-approved proposal
//   reconcile <operationId>               re-check a booking whose outcome is unknown
//   confirm <operationId>                 send the approved confirmation for a verified booking
//   report                                everything this run decided, did and verified

import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

const BASE = (process.env.DESK_GATEWAY_URL ?? 'http://host.containers.internal:8790').replace(
    /\/+$/,
    '',
);
const OP = /^op_[0-9a-f]{16}$/;

function usage(message: string): never {
    console.error(`desk: ${message}`);
    process.exit(2);
}

function opArg(v: string | undefined): string {
    if (!v || !OP.test(v)) usage('expected an operation id like op_0123456789abcdef');
    return v;
}

function readJsonFile(file: string | undefined): unknown {
    if (!file) usage('expected a JSON file path');
    // Relative to the working directory, and inside it: no absolute paths, no "..".
    const root = resolve('.');
    const full = resolve(root, file);
    if (
        !/^[\w./-]+\.json$/.test(file) ||
        isAbsolute(file) ||
        file.split('/').includes('..') ||
        !full.startsWith(root + sep)
    )
        usage('the file must be a relative .json path inside the workspace');
    try {
        // A symlink inside the workspace must not lead out of it either.
        if (!realpathSync(full).startsWith(realpathSync(root) + sep))
            usage('the file must be a relative .json path inside the workspace');
        return JSON.parse(readFileSync(full, 'utf8'));
    } catch (err) {
        usage(`cannot read ${file}: ${(err as Error).message}`);
    }
}

function flag(args: string[], name: string): string | undefined {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
}

async function call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<void> {
    let res: Response;
    try {
        res = await fetch(BASE + path, {
            method,
            headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
            body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
            signal: AbortSignal.timeout(120_000),
        });
    } catch (err) {
        console.log(
            JSON.stringify({
                ok: false,
                error: `gateway unreachable at ${BASE}: ${(err as Error).message}`,
            }),
        );
        process.exit(1);
    }
    const text = await res.text();
    let json: unknown = text;
    try {
        json = JSON.parse(text);
    } catch {
        // print the text as is
    }
    console.log(JSON.stringify({ ok: res.ok, status: res.status, result: json }, null, 2));
    process.exit(res.ok ? 0 : 1);
}

const [command, ...args] = process.argv.slice(2);
switch (command) {
    case 'sync':
        await call('POST', '/v1/inbox/sync', {});
        break;
    case 'triage': {
        const model = flag(args, '--model');
        if (!model || !/^[\w./-]{1,60}$/.test(model))
            usage('--model <id> names the model that classified');
        await call('POST', '/v1/triage', {
            source: `llm:${model}`,
            classifications: readJsonFile(args[0]),
        });
        break;
    }
    case 'triage-rules':
        await call('POST', '/v1/triage', { source: 'rules' });
        break;
    case 'schedule': {
        const operationId = opArg(args[0]);
        const slot = flag(args, '--slot');
        const [start, end] = slot ? slot.split('/') : [];
        await call('POST', '/v1/schedule', {
            operationId,
            request: readJsonFile(args[1]),
            ...(slot ? { slot: { start, end } } : {}),
            ...(args.includes('--no-confirmation') ? { sendConfirmation: false } : {}),
        });
        break;
    }
    case 'status':
        await call('POST', '/v1/operation', { operationId: opArg(args[0]) });
        break;
    case 'execute':
    case 'reconcile':
    case 'confirm':
        await call('POST', `/v1/${command}`, { operationId: opArg(args[0]) });
        break;
    case 'report':
        await call('GET', '/v1/report');
        break;
    default:
        usage(
            'commands: sync, triage, triage-rules, schedule, status, execute, reconcile, confirm, report',
        );
}
