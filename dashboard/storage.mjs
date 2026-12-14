import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const suites = ['pagination', 'runtime', 'http'];
const statuses = ['passed', 'failed', 'stopped'];
const kinds = /^[a-zA-Z0-9_-]{1,32}$/;
const identifier = /^[a-zA-Z0-9_-]{1,100}$/;

function check(valid) {
    if (!valid) throw new TypeError('Invalid dashboard record');
}

function integer(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
    check(Number.isSafeInteger(value) && value >= min && value <= max);
    return value;
}

function transaction(db, fn) {
    db.exec('BEGIN EXCLUSIVE');
    try {
        const result = fn();
        db.exec('COMMIT');
        return result;
    } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
    }
}

const migrations = [
    `CREATE TABLE runs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, start INTEGER NOT NULL, ms INTEGER,
        status TEXT NOT NULL CHECK(status IN ('running','failed','passed','stopped')),
        content BLOB NOT NULL, suite TEXT, passed INTEGER, failed INTEGER, total INTEGER
    ) STRICT;
    CREATE INDEX by_start ON runs(start DESC);
    CREATE TABLE metrics (time INTEGER PRIMARY KEY, cpu REAL NOT NULL, rss REAL NOT NULL) STRICT;
    CREATE TABLE events (time INTEGER NOT NULL, action TEXT NOT NULL) STRICT;
    CREATE TABLE preferences (id INTEGER PRIMARY KEY CHECK(id=1), theme TEXT NOT NULL, pageSize INTEGER NOT NULL) STRICT;
    INSERT INTO preferences VALUES (1, 'auto', 20);`,
    `ALTER TABLE runs ADD COLUMN usage TEXT;`,
];

// A database copy alone must not disclose project labels or command output.
function codec(directory, populated) {
    const file = join(directory, 'history.key');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat && !populated) writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' });
    if (!lstatSync(file).isFile()) throw new Error('Expected a private history key file');
    const key = readFileSync(file);
    if (key.length !== 32) throw new Error('Invalid history key');
    return {
        seal({ id, label, log = '' }) {
            check(typeof label === 'string' && typeof log === 'string');
            const iv = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', key, iv);
            cipher.setAAD(Buffer.from(id));
            const payload = JSON.stringify({ label: label.slice(0, 512), log: log.slice(-16000) });
            return Buffer.concat([iv, cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
        },
        open({ id, content }) {
            const cipher = createDecipheriv('aes-256-gcm', key, content.subarray(0, 12));
            cipher.setAAD(Buffer.from(id));
            cipher.setAuthTag(content.subarray(-16));
            return JSON.parse(
                Buffer.concat([
                    cipher.update(content.subarray(12, -16)),
                    cipher.final(),
                ]).toString(),
            );
        },
        erase() {
            key.fill(0);
        },
    };
}

export function openStorage(dir) {
    const directory = join(dir, 'storage');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(directory);
    if (!info.isDirectory() || (process.platform !== 'win32' && info.mode & 0o077)) {
        throw new Error('Dashboard storage must be a private directory');
    }
    const filename = join(directory, 'history.sqlite');
    const file = lstatSync(filename, { throwIfNoEntry: false });
    if (file && !file.isFile()) throw new Error('Expected a regular SQLite file');
    const db = new DatabaseSync(filename);
    let crypto;
    try {
        // Retain the lock between transactions so only a new owner can recover stale runs.
        db.exec(
            'PRAGMA locking_mode=EXCLUSIVE; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON',
        );
        transaction(db, () => {
            let version = db.prepare('PRAGMA user_version').get().user_version;
            if (version < 0 || version > migrations.length)
                throw new Error('Unsupported dashboard schema');
            while (version < migrations.length) {
                db.exec(migrations[version]);
                db.exec('PRAGMA user_version=' + ++version);
            }
            const existing = db.prepare('SELECT id,content FROM runs LIMIT 1').get();
            crypto = codec(directory, Boolean(existing));
            if (existing) crypto.open(existing);
            db.exec("UPDATE runs SET status='stopped' WHERE status='running'");
        });
        return store(db, crypto);
    } catch (error) {
        crypto?.erase();
        db.close();
        throw error;
    }
}

function store(db, crypto) {
    const queries = new Map();
    function sql(statement) {
        if (!queries.has(statement)) queries.set(statement, db.prepare(statement));
        return queries.get(statement);
    }
    const settings = () => ({ ...sql('SELECT theme,pageSize FROM preferences WHERE id=1').get() });
    function audit(action) {
        check(typeof action === 'string' && /^[a-zA-Z0-9 .:_/-]{1,80}$/.test(action));
        sql('INSERT INTO events VALUES(?,?)').run(Date.now(), action);
        sql(
            'DELETE FROM events WHERE rowid <= (SELECT rowid FROM events ORDER BY rowid DESC LIMIT 1 OFFSET 1000)',
        ).run();
    }
    function trim() {
        sql(
            "DELETE FROM runs WHERE rowid IN (SELECT rowid FROM runs WHERE status!='running' ORDER BY start DESC,rowid DESC LIMIT -1 OFFSET 500)",
        ).run();
    }
    trim();
    let closed = false;
    return {
        begin(row) {
            check(
                typeof row.id === 'string' &&
                    identifier.test(row.id) &&
                    typeof row.kind === 'string' &&
                    kinds.test(row.kind),
            );
            sql("INSERT INTO runs(id,kind,start,status,content) VALUES(?,?,?,'running',?)").run(
                row.id,
                row.kind,
                integer(row.start),
                crypto.seal(row),
            );
        },
        finish(row) {
            const status = row.stopRequested ? 'stopped' : row.status;
            check(statuses.includes(status));
            const suite = suites.find((s) => row.kind === 'tests' && row.label === 'Gym / ' + s);
            const tests = row.tests;
            if (tests) check(integer(tests.passed) + integer(tests.failed) <= integer(tests.total));
            transaction(db, () => {
                const usage = (row.usage ?? []).map(({ provider, inputTokens, outputTokens }) => {
                    check(
                        [
                            'openai',
                            'anthropic',
                            'google',
                            'vertex',
                            'openrouter',
                            'project',
                        ].includes(provider),
                    );
                    return {
                        provider,
                        inputTokens: integer(inputTokens),
                        outputTokens: integer(outputTokens),
                    };
                });
                const { changes } = sql(
                    "UPDATE runs SET status=?,ms=?,content=?,suite=?,passed=?,failed=?,total=?,usage=? WHERE id=? AND status='running'",
                ).run(
                    status,
                    integer(row.ms),
                    crypto.seal(row),
                    suite ?? null,
                    tests?.passed ?? null,
                    tests?.failed ?? null,
                    tests?.total ?? null,
                    usage.length ? JSON.stringify(usage) : null,
                    row.id,
                );
                check(changes === 1);
                trim();
            });
        },
        history({ id, q = '', status = '', kind = '', page = 1, limit = 20, brief = false } = {}) {
            integer(page, 1, 100000);
            integer(limit, 1, 100);
            check(typeof q === 'string' && q.length <= 128 && typeof brief === 'boolean');
            const conditions = [],
                params = [];
            if (id !== undefined) {
                check(typeof id === 'string' && identifier.test(id));
                conditions.push('id=?');
                params.push(id);
            }
            if (status !== '') {
                check(status === 'running' || statuses.includes(status));
                conditions.push('status=?');
                params.push(status);
            }
            if (kind !== '') {
                check(typeof kind === 'string' && kinds.test(kind));
                conditions.push('kind=?');
                params.push(kind);
            }
            const filter = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
            const select = 'SELECT * FROM runs' + filter + ' ORDER BY start DESC,rowid DESC';
            const offset = (page - 1) * limit;
            const search = q.trim().toLowerCase();
            const rows = [];
            let total = 0;
            // Normal reads use SQL pagination. Free-text search scans only the bounded,
            // prefiltered ciphertext and retains no plaintext index.
            const records = search
                ? sql(select).iterate(...params)
                : sql(select + ' LIMIT ? OFFSET ?').all(...params, limit, offset);
            for (const record of records) {
                const { label, log } = crypto.open(record);
                if (search) {
                    if (!(label + ' ' + log).toLowerCase().includes(search)) continue;
                    total++;
                    if (total <= offset || rows.length === limit) continue;
                }
                const row = {
                    id: record.id,
                    label,
                    kind: record.kind,
                    status: record.status,
                    start: record.start,
                };
                if (!brief) row.log = log;
                if (record.usage) row.usage = JSON.parse(record.usage);
                if (record.ms !== null) row.ms = record.ms;
                if (record.total !== null)
                    row.tests = {
                        passed: record.passed,
                        failed: record.failed,
                        total: record.total,
                    };
                rows.push(row);
            }
            if (!search)
                total = sql('SELECT COUNT(*) AS total FROM runs' + filter).get(...params).total;
            return { rows, total };
        },
        summary() {
            const counts =
                sql(`SELECT COUNT(*) AS total, COUNT(*) FILTER(WHERE status='running') AS running,
                COUNT(*) FILTER(WHERE status='passed') AS passed, COUNT(*) FILTER(WHERE status='failed') AS failed,
                COUNT(*) FILTER(WHERE status='stopped') AS stopped, AVG(ms) AS avgMs, AVG(ms) FILTER(WHERE kind='api') AS apiMs FROM runs`).get();
            const tests = {};
            for (const suite of suites) {
                tests[suite] = {
                    ...sql(
                        'SELECT COUNT(*) AS runs, COALESCE(SUM(passed),0) AS passed, COALESCE(SUM(failed),0) AS failed, COALESCE(SUM(total),0) AS total FROM runs WHERE suite=? AND total IS NOT NULL',
                    ).get(suite),
                };
            }
            const usage = sql(
                `SELECT json_extract(value,'$.provider') AS provider, SUM(json_extract(value,'$.inputTokens')) AS inputTokens, SUM(json_extract(value,'$.outputTokens')) AS outputTokens FROM runs,json_each(runs.usage) WHERE usage IS NOT NULL GROUP BY provider`,
            ).all();
            return { ...counts, tests, usage };
        },
        sample({ time, cpu, rss }) {
            check([cpu, rss].every((n) => Number.isFinite(n) && n >= 0));
            transaction(db, () => {
                sql('INSERT OR REPLACE INTO metrics VALUES(?,?,?)').run(integer(time), cpu, rss);
                sql(
                    'DELETE FROM metrics WHERE time <= (SELECT time FROM metrics ORDER BY time DESC LIMIT 1 OFFSET 3600)',
                ).run();
            });
        },
        samples(limit = 60) {
            return sql('SELECT * FROM metrics ORDER BY time DESC LIMIT ?')
                .all(integer(limit, 1, 3600))
                .reverse()
                .map((row) => ({ ...row }));
        },
        settings,
        saveSettings(data) {
            check(
                data &&
                    typeof data === 'object' &&
                    !Array.isArray(data) &&
                    Object.keys(data).every((k) => k === 'theme' || k === 'pageSize'),
            );
            const { theme, pageSize } = { ...settings(), ...data };
            check(['light', 'dark', 'auto'].includes(theme));
            sql('UPDATE preferences SET theme=?,pageSize=? WHERE id=1').run(
                theme,
                integer(pageSize, 1, 100),
            );
            return settings();
        },
        audit,
        audits(limit = 50) {
            return sql('SELECT * FROM events ORDER BY rowid DESC LIMIT ?')
                .all(integer(limit, 1, 1000))
                .map((row) => ({ ...row }));
        },
        cleanup(days) {
            const before = Date.now() - integer(days, 1, 36500) * 86400000;
            return transaction(db, () => {
                const executions = sql("DELETE FROM runs WHERE status!='running' AND start<?").run(
                    before,
                ).changes;
                const samples = sql('DELETE FROM metrics WHERE time<?').run(before).changes;
                const audits = sql('DELETE FROM events WHERE time<?').run(before).changes;
                audit('cleanup');
                return { executions, samples, audits };
            });
        },
        close() {
            if (closed) return;
            queries.clear();
            crypto.erase();
            db.close();
            closed = true;
        },
    };
}
