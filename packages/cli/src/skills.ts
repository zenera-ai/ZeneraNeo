// packages/cli/src/skills.ts
//
// The built-in skills a project carries in `agents/skills/` (html-page, browser, data-analysis,
// a2ui, ...), kept as this `zen` ships them. `zen init` copies them once; a project made by an
// older `zen` keeps the older copies, which describe tools and scripts that have since moved,
// and never gets a skill added since. `zen check` says so and `zen check --fix` brings them up to
// date, without overwriting a copy someone changed on purpose.
//
// What `zen` wrote is recorded in `agents/.zen-skills.json` (file -> sha256), so a file
// still holding those bytes is ours to replace, and one that does not was edited and is left
// alone. A project from before the record has none to go by: a differing file there is copied to
// `.tmp/zen-check/skills/<time>/` first, then replaced. A skill folder the record knows but the
// project no longer has was deleted on purpose and is not added back.
//
// Main: `skillsStatus` (what `zen check` reports), `refreshSkills` (what `--fix` does),
// `recordSkills` (after a scaffold), `pendingSkills` and `skillsVersion` (`zen upgrade --check`), `SKILLS_MANIFEST`.
// Used by: `commands/check.ts` (`--fix`), `scaffold.ts` (`scaffold`), `validate.ts`, `upgrade.ts`.

import { createHash } from 'node:crypto';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join, posix, sep } from 'node:path';
import { SHARED_RULES, TEMPLATES, ownVersion } from './scaffold.ts';

const SKILLS_DIR = join('agents', 'skills');
export const SKILLS_MANIFEST = join('agents', '.zen-skills.json');

interface Manifest {
    version: string;
    /** project-relative path, with forward slashes -> sha256 of the bytes `zen` wrote */
    files: Record<string, string>;
}

export interface SkillsStatus {
    /** built-in skills the project lacks (and did not delete), by folder name */
    missing: string[];
    /** built-in skills with a file `--fix` would write: older, or of unknown origin */
    outdated: string[];
    /** files of built-in skills someone changed since `zen` wrote them: `--fix` keeps them */
    edited: string[];
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const slash = (rel: string) => rel.split(sep).join(posix.sep);
// Lazily: scaffold.ts imports this module too.
let shared: Set<string> | undefined;
const isShared = (rel: string) => (shared ??= new Set(SHARED_RULES.map(slash))).has(rel);

/** Skills `zen` ships for every project, and the tool skills a project was given. */
function builtIns(dir: string): { name: string; from: string }[] {
    const all = readdirSync(join(TEMPLATES, 'project', SKILLS_DIR), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => ({ name: e.name, from: join(TEMPLATES, 'project', SKILLS_DIR, e.name) }));
    // A tool skill is copied with its grant; only one already there is kept current.
    for (const e of readdirSync(join(TEMPLATES, 'skills'), { withFileTypes: true })) {
        if (e.isDirectory() && existsSync(join(dir, SKILLS_DIR, e.name))) {
            all.push({ name: e.name, from: join(TEMPLATES, 'skills', e.name) });
        }
    }
    return all.sort((a, b) => a.name.localeCompare(b.name));
}

/** A template folder's files as they land: project-relative path -> bytes. The house rules
 * among them (SHARED_RULES) are `refreshShared`'s, not these. */
function shipped(from: string, rel: string): Map<string, Buffer> {
    const out = new Map<string, Buffer>();
    for (const e of readdirSync(from, { withFileTypes: true })) {
        const path = join(rel, e.name);
        if (e.isDirectory()) {
            for (const [k, v] of shipped(join(from, e.name), path)) out.set(k, v);
        } else if (!isShared(slash(path))) {
            out.set(slash(path), readFileSync(join(from, e.name)));
        }
    }
    return out;
}

function readManifest(dir: string): Manifest | null {
    const path = join(dir, SKILLS_MANIFEST);
    if (!existsSync(path)) return null;
    try {
        const m = JSON.parse(readFileSync(path, 'utf8')) as Partial<Manifest>;
        return m && typeof m.files === 'object' && m.files
            ? { version: String(m.version ?? ''), files: m.files }
            : null;
    } catch {
        // A record nobody can read is no record: treated as a project from before it.
        return null;
    }
}

type Action =
    | { kind: 'write'; rel: string; bytes: Buffer; backup: boolean }
    | { kind: 'delete'; rel: string }
    | { kind: 'edited'; rel: string }
    | { kind: 'same'; rel: string; bytes: Buffer };

interface Plan {
    actions: Action[];
    missing: string[];
    outdated: Set<string>;
}

/** What bringing the built-in skills up to date would do, without doing it. */
function plan(dir: string): Plan | null {
    // Not a scaffolded layout: whatever its skills are, they are not ours to add.
    if (!existsSync(join(dir, SKILLS_DIR))) return null;
    const manifest = readManifest(dir);
    const recorded = manifest?.files ?? {};
    const actions: Action[] = [];
    const missing: string[] = [];
    const outdated = new Set<string>();
    for (const skill of builtIns(dir)) {
        const rel = slash(join(SKILLS_DIR, skill.name));
        const files = shipped(skill.from, join(SKILLS_DIR, skill.name));
        const known = Object.keys(recorded).filter((f) => f.startsWith(`${rel}/`));
        if (!existsSync(join(dir, rel))) {
            // Deleted after zen wrote it: the project does without it.
            if (known.length) continue;
            missing.push(skill.name);
            for (const [f, bytes] of files)
                actions.push({ kind: 'write', rel: f, bytes, backup: false });
            continue;
        }
        for (const [f, bytes] of files) {
            const path = join(dir, f);
            if (!existsSync(path)) {
                actions.push({ kind: 'write', rel: f, bytes, backup: false });
                outdated.add(skill.name);
                continue;
            }
            const have = readFileSync(path);
            if (have.equals(bytes)) {
                actions.push({ kind: 'same', rel: f, bytes });
                continue;
            }
            const was = recorded[f];
            if (was === undefined) {
                actions.push({ kind: 'write', rel: f, bytes, backup: true });
                outdated.add(skill.name);
            } else if (sha(have) === was) {
                actions.push({ kind: 'write', rel: f, bytes, backup: false });
                outdated.add(skill.name);
            } else {
                actions.push({ kind: 'edited', rel: f });
            }
        }
        // Files an older zen shipped and this one does not: gone, unless someone changed them.
        for (const f of known) {
            if (files.has(f) || !existsSync(join(dir, f))) continue;
            if (sha(readFileSync(join(dir, f))) === recorded[f]) {
                actions.push({ kind: 'delete', rel: f });
                outdated.add(skill.name);
            }
        }
    }
    return { actions, missing, outdated };
}

/** What `zen check` reports about the built-in skills; null for a project without `agents/skills/`. */
export function skillsStatus(dir: string): SkillsStatus | null {
    const p = plan(dir);
    if (!p) return null;
    return {
        missing: p.missing,
        outdated: [...p.outdated].filter((s) => !p.missing.includes(s)),
        edited: p.actions.filter((a) => a.kind === 'edited').map((a) => a.rel),
    };
}

/** The files `refreshSkills` would write or delete, project-relative with forward slashes. */
export function pendingSkills(dir: string): string[] {
    const p = plan(dir);
    if (!p) return [];
    return p.actions.filter((a) => a.kind === 'write' || a.kind === 'delete').map((a) => a.rel);
}

/**
 * The `zen` version that last wrote the built-in skills (`zen init`, `check --fix`, `upgrade`): the
 * closest record of which `zen` the project was set up with. Null without a readable record.
 */
export function skillsVersion(dir: string): string | null {
    return readManifest(dir)?.version || null;
}

export interface Refreshed {
    /** files written or deleted, project-relative */
    written: string[];
    /** where the replaced copies of unknown origin were put, if any */
    backup?: string;
}

/**
 * Adds the built-in skills the project lacks and brings the others to this `zen`'s copy,
 * keeping files someone edited, then records what it wrote.
 */
export function refreshSkills(dir: string, now = new Date()): Refreshed {
    const p = plan(dir);
    if (!p) return { written: [] };
    const manifest = readManifest(dir);
    const files: Record<string, string> = {};
    const written: string[] = [];
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const backupDir = join('.tmp', 'zen-check', 'skills', stamp);
    let backedUp = false;
    for (const a of p.actions) {
        const path = join(dir, a.rel);
        if (a.kind === 'edited') {
            // Still the edited bytes' record: they stay flagged as changed.
            files[a.rel] = manifest!.files[a.rel]!;
            continue;
        }
        if (a.kind === 'delete') {
            rmSync(path, { force: true });
            written.push(a.rel);
            continue;
        }
        if (a.kind === 'write') {
            if (a.backup) {
                const copy = join(dir, backupDir, a.rel);
                mkdirSync(dirname(copy), { recursive: true });
                copyFileSync(path, copy);
                backedUp = true;
            }
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, a.bytes);
            // The bytes are copied, not the file, so a script arrives unrunnable.
            if (a.rel.endsWith('.sh') || a.rel.endsWith('.mjs')) chmodSync(path, 0o755);
            written.push(a.rel);
        }
        files[a.rel] = sha(a.bytes);
    }
    writeManifest(dir, files);
    return { written, ...(backedUp ? { backup: slash(backupDir) } : {}) };
}

/**
 * Records the built-in skill files that hold this `zen`'s bytes, for a project `zen init` just
 * wrote, so a later `--fix` can tell them from edited ones. Writes nothing else.
 */
export function recordSkills(dir: string): void {
    const p = plan(dir);
    if (!p) return;
    const files: Record<string, string> = {};
    for (const a of p.actions) if (a.kind === 'same') files[a.rel] = sha(a.bytes);
    writeManifest(dir, files);
}

function writeManifest(dir: string, files: Record<string, string>): void {
    const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
    const body = `${JSON.stringify({ version: ownVersion(), files: sorted } satisfies Manifest, null, 4)}\n`;
    const path = join(dir, SKILLS_MANIFEST);
    if (existsSync(path) && readFileSync(path, 'utf8') === body) return;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
}
