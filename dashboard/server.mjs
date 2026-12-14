import { openStorage } from './storage.mjs';
import { createAgents } from './agents.mjs';
import { createSimulator } from './simulator.mjs';
import { homedir } from 'node:os';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, delimiter, basename } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { configuredPage } from '../packages/gym/dist/runtime.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const { parse } = createRequire(new URL('../packages/neo/package.json', import.meta.url))('yaml');
const files = new Map([
    ['/agents-ui.js', ['agents-ui.js', 'text/javascript']],
    ['/simulator-ui.js', ['simulator-ui.js', 'text/javascript']],
    ['/', ['index.html', 'text/html']],
    ['/app.js', ['app.js', 'text/javascript']],
    ['/style.css', ['style.css', 'text/css']],
    ['/logo.svg', ['../docs/imgs/zenera-logo-with-media-queries.svg', 'image/svg+xml']],
]);
function requireValid(ok) {
    if (!ok) throw new Error('Invalid request');
}
export function portNumber(value) {
    const port = Number(value);
    requireValid(Number.isInteger(port) && port > 0 && port <= 65535);
    return port;
}
export function redact(text) {
    return text
        .replace(
            /(bearer|authorization|cookie|api[_-]?key|password|secret|token)["'\s:=]+[^\r\n]+/gi,
            '$1 [redacted]',
        )
        .replace(
            /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
            '[redacted]',
        )
        .replace(/(?:sk-|ghp_|github_pat_|AKIA|xox[baprs]-|AIza)[\w-]{12,}/g, '[redacted]');
}
async function bounded(stream, max) {
    const chunks = [];
    let count = 0;
    if (stream)
        for await (const chunk of stream) {
            count += chunk.length;
            requireValid(count <= max);
            chunks.push(chunk);
        }
    return Buffer.concat(chunks).toString();
}
export function workflow(path, tasks) {
    const args = ['packages/cli/dist/main.js'];
    const batch = tasks.length > 1;
    args.push(
        'run',
        ...(batch ? ['batch', '--project', path, '--concurrency', '2'] : ['--disposable']),
        '--input',
        '-',
        '--read-only',
        '--no-keys',
        '--memory-read-only',
        '--json',
    );
    const input = JSON.stringify(
        batch
            ? { batch: tasks.map((input, i) => ({ id: 'task-' + (i + 1), input })) }
            : { project: path, input: tasks[0] },
    );
    return { args, input };
}
function projects(configured) {
    const paths = configured?.split(delimiter) ?? ['dashboard/api-review'];
    return paths.map((p, id) => {
        const path = resolve(root, p);
        const config = parse(readFileSync(resolve(path, 'agents.yaml'), 'utf8'), {
            maxAliasCount: 20,
        });
        const agents = config.agents.map(({ name, handoffs = [], description = '' }) => ({
            name,
            handoffs: handoffs.filter((v) => typeof v === 'string'),
            description: String(description),
        }));
        return { id, path, name: basename(path), agents, entry: config.default ?? agents[0]?.name };
    });
}
export function dashboard({
    key = randomUUID(),
    gymPort,
    projectPaths,
    dir = resolve(homedir(), '.zeneraneo-dashboard'),
} = {}) {
    const catalog = projects(projectPaths);
    const gym = gymPort ? 'http://127.0.0.1:' + portNumber(gymPort) : null;
    const db = openStorage(dir);
    const active = new Map(),
        children = new Map();
    let closing = false,
        requests = 0,
        windowStart = Date.now();
    const suites = {
        pagination: ['paging', 'pagination-regression'],
        runtime: ['runtime'],
        http: ['server'],
    };
    let cpu = process.cpuUsage(),
        last = performance.now();
    const timer = setInterval(() => {
        const now = performance.now(),
            used = process.cpuUsage(cpu);
        db.sample({
            time: Date.now(),
            cpu: +((used.user + used.system) / (10 * (now - last))).toFixed(2),
            rss: Math.round(process.memoryUsage().rss / 1048576),
        });

        last = now;
        cpu = process.cpuUsage();
    }, 1000).unref();
    function begin(label, kind) {
        const row = {
            id: randomUUID(),
            label,
            kind,
            start: Date.now(),
            status: 'running',
            log: '',
        };
        requireValid(!closing && active.size < 3);
        db.begin(row);
        active.set(row.id, row);
        return row;
    }
    function finish(row, success, log) {
        row.status = row.stopRequested ? 'stopped' : success ? 'passed' : 'failed';
        row.ms = Math.max(0, Date.now() - row.start);
        row.log = redact(String(log)).slice(-16000);
        active.delete(row.id);
        if (!closing) {
            db.finish(row);
            db.audit(row.kind + ' ' + row.status);
        }
    }
    function execute(data) {
        let args,
            input = '',
            label;
        const { kind, suite, project, tasks } = data;
        if (kind === 'tests') {
            requireValid(typeof suite === 'string' && Object.hasOwn(suites, suite));
            args = [
                'node_modules/vitest/vitest.mjs',
                'run',
                ...suites[suite].map((s) => 'packages/gym/test/' + s + '.test.ts'),
                '--reporter=json',
            ];
            label = 'Gym / ' + suite;
        } else {
            requireValid(
                Number.isInteger(project) && catalog[project] && ['check', 'run'].includes(kind),
            );
            const { path, name } = catalog[project];
            label = name + ' / ' + kind;
            args = ['packages/cli/dist/main.js'];
            if (kind === 'check') args.push('check', path, '--no-models', '--no-sandbox');
            else {
                requireValid(
                    Array.isArray(tasks) &&
                        tasks.length >= 1 &&
                        tasks.length <= 4 &&
                        tasks.every((t) => typeof t === 'string' && t.trim() && t.length <= 4000),
                );
                ({ args, input } = workflow(path, tasks));
                label += ' × ' + tasks.length;
            }
        }
        const row = begin(label, kind);
        const child = spawn(process.execPath, args, {
            cwd: root,
            windowsHide: true,
            timeout: kind === 'run' ? 600000 : 120000,
        });
        children.set(row.id, child);
        let out = '',
            err = '';
        child.stdin.on('error', () => {});
        child.stdin.end(input);
        child.stdout.setEncoding('utf8').on('data', (s) => {
            out = (out + s).slice(-2000000);
        });
        child.stderr.setEncoding('utf8').on('data', (s) => {
            err = (err + s).slice(-12000);
            row.log = redact(err);
        });
        child.on('error', (e) => {
            err += e.message;
        });
        child.on('close', (code, signal) => {
            children.delete(row.id);
            if (kind === 'run' && code === 0) {
                try {
                    const envelope = JSON.parse(out);
                    const { inputTokens, outputTokens } = envelope.usage ?? {};
                    if (
                        [inputTokens, outputTokens].every(
                            (n) => Number.isSafeInteger(n) && n >= 0,
                        ) &&
                        inputTokens + outputTokens > 0
                    )
                        row.usage = [{ provider: 'project', inputTokens, outputTokens }];
                    if (envelope.stopReason === 'failed') code = 1;
                    if (typeof envelope.output === 'string') out = envelope.output;
                } catch {
                    code = 1;
                    out = 'Unable to read CLI output';
                }
            }
            if (kind === 'tests') {
                try {
                    const report = JSON.parse(out);
                    row.tests = {
                        passed: report.numPassedTests,
                        failed: report.numFailedTests,
                        total: report.numTotalTests,
                    };
                    out =
                        report.testResults
                            .flatMap((r) =>
                                r.assertionResults
                                    .filter((t) => t.status === 'failed')
                                    .map((t) => t.fullName + '\n' + t.failureMessages.join('\n')),
                            )
                            .join('\n') || JSON.stringify(row.tests);
                } catch {
                    code = 1;
                }
            }
            finish(row, code === 0, [signal, err, out].filter(Boolean).join('\n'));
        });
        return { id: row.id };
    }
    const managed = createAgents({ dir, begin, finish, workflow, root, redact });
    const simulator = createSimulator({ gym, begin, finish, redact, root });
    const server = createServer(async (req, res) => {
        const host = '127.0.0.1:' + server.address().port;
        res.setHeader(
            'Content-Security-Policy',
            "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
        );
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        const send = (status, data) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(data));
        };
        try {
            if (
                req.headers.host !== host ||
                (req.headers.origin && req.headers.origin !== 'http://' + host)
            )
                return send(403, { error: 'Forbidden' });
            if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true });
            if (req.method === 'GET' && files.has(req.url)) {
                const [file, type] = files.get(req.url);
                const content = readFileSync(new URL(file, import.meta.url));
                res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
                return res.end(content);
            }
            if (req.headers['x-zen-dashboard'] !== key) return send(403, { error: 'Forbidden' });
            if (Date.now() - windowStart >= 60000) {
                windowStart = Date.now();
                requests = 0;
            }
            if (++requests > 240)
                return send(429, { error: 'Rate limit reached. Try again in a minute.' });
            if (req.method === 'GET' && req.url === '/state') {
                const history = db.history({ page: 1, limit: 12, brief: true }).rows;
                return send(200, {
                    projects: catalog.map(({ path, ...rest }) => rest),
                    history,
                    samples: db.samples(60),
                    summary: db.summary(),
                    settings: db.settings(),
                    managed: managed.state(),
                    uptime: Math.floor(process.uptime()),
                    gym,
                });
            }
            if (
                req.method !== 'POST' ||
                req.headers.origin !== 'http://' + host ||
                req.headers['content-type'] !== 'application/json'
            )
                return send(403, { error: 'Forbidden' });
            const data = JSON.parse(await bounded(req, 32768));
            requireValid(data && typeof data === 'object' && !Array.isArray(data));
            if (req.url === '/history') return send(200, db.history({ ...data, brief: true }));
            if (req.url === '/detail') {
                requireValid(typeof data.id === 'string' && data.id.length === 36);
                const item = active.get(data.id) ?? db.history({ id: data.id }).rows[0];
                requireValid(item);
                return send(200, {
                    ...item,
                    log: redact(item.log ?? ''),
                    canStop: children.has(data.id),
                });
            }
            if (req.url === '/audit') return send(200, db.audits(50));
            if (req.url === '/performance') return send(200, db.samples(3600));
            if (
                /^\/(?:agents|sim)\/[a-z-]{1,32}$|^\/(?:execute|simulate|settings|stop|cleanup|page)$/.test(
                    req.url,
                )
            )
                db.audit('request ' + req.url);
            if (req.url === '/settings') {
                db.saveSettings(data);
                return send(200, db.settings());
            }
            if (req.url === '/cleanup') {
                requireValid(
                    data.confirm === true && Number.isInteger(data.days) && data.days >= 1,
                );
                return send(200, db.cleanup(data.days));
            }
            if (req.url === '/stop') {
                const child = children.get(data.id);
                const record = active.get(data.id);
                requireValid(child && record && !record.stopRequested && child.kill());
                record.stopRequested = true;
                return send(202, { id: data.id });
            }
            if (req.url.startsWith('/agents/'))
                return send(200, await managed.route(req.url, data));
            if (req.url === '/sim/cancel') return send(200, await simulator.route(req.url, data));
            if (active.size >= 3) return send(429, { error: 'Three operations already active' });
            if (req.url === '/execute') return send(202, execute(data));
            if (req.url === '/simulate' || req.url.startsWith('/sim/'))
                return send(200, await simulator.route(req.url, data));
            if (req.url === '/page') {
                requireValid(
                    Array.isArray(data.items) &&
                        data.items.length &&
                        Number.isInteger(data.size) &&
                        data.size >= 1 &&
                        data.size <= 50 &&
                        Number.isInteger(data.pages) &&
                        data.pages > 0 &&
                        data.pages <= 10000,
                );
                requireValid(JSON.stringify(data.items).length * data.size <= 262144);
                return send(
                    200,
                    configuredPage(data.items, { size: data.size, token: data.token }, data.pages),
                );
            }
            send(404, { error: 'Unknown action' });
        } catch {
            send(400, { error: 'Check input, JSON and size limits' });
        }
    });
    server.maxConnections = 48;
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    server.on('close', () => {
        closing = true;
        managed.close();
        simulator.close();
        db.close();
        clearInterval(timer);
        for (const child of children.values()) child.kill();
    });
    return server;
}
if (import.meta.main) {
    const port = portNumber(process.env.ZEN_DASH_PORT ?? 8790);
    const key = randomUUID();
    const server = dashboard({
        key,
        dir: process.env.ZEN_DASH_DIR || undefined,
        gymPort: process.env.ZEN_DASH_GYM_PORT,
        projectPaths: process.env.ZEN_DASH_PROJECTS,
    });
    server.listen(port, '127.0.0.1', () => {
        const url = 'http://127.0.0.1:' + port + '/#' + key;
        if (process.env.ZEN_DASH_LINK)
            writeFileSync(process.env.ZEN_DASH_LINK, url + '\n', { mode: 0o600 });
        else console.log('ZeneraNeo ' + url);
    });
    for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => server.close());
}
