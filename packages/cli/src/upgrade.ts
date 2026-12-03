// packages/cli/src/upgrade.ts
//
// Bringing a project made by an older `zen` up to this one, with a way back: what `zen upgrade` reports and does.
// Main: `upgradeStatus(dir)` (what would change, `--check`), `applyUpgrade(dir)` (back up, then the same
// rewrites as `zen check --fix`), `undoUpgrade(dir, id)` (put the backed-up files back), `UPGRADES_DIR`.
// Used by: `commands/upgrade.ts`; Zenera Lite runs `zen upgrade --check --json` / `--json` / `--undo` in project pods.

import { SANDBOX_BASE_VERSION } from '@zenera/sandbox';
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join, posix, sep } from 'node:path';
import { editorFiles } from './editor.ts';
import { ownVersion, refreshShared, SHARED_RULES, TEMPLATES } from './scaffold.ts';
import {
    pendingSkills,
    refreshSkills,
    SKILLS_MANIFEST,
    skillsStatus,
    skillsVersion,
    type SkillsStatus,
} from './skills.ts';
import { dockerfilePins, repinDockerfile } from './validate.ts';

// ---------------------------------------------------------------------------
// Upgrading a project
//
// `zen init` writes files that describe the `zen` it was run by: the house
// rules every agent reads, the built-in skills, the editor's `.vscode/` and
// `.github/` trees, and the version the sandbox Dockerfile pins. `zen check
// --fix` already knows how to bring each of them to this `zen`. What it does
// not do is say, without touching anything, what it would change, or keep the
// bytes it replaced — and a person clicking "Upgrade" in a web UI wants both:
// a list before, and an undo after.
//
// So the status is a dry run of exactly the rewrites `--fix` makes, and the
// upgrade copies every file it is about to change into
// `.tmp/zen-upgrade/<id>/` first (`.tmp/` is ignored by the scaffolded
// `.gitignore`), with a record of which ones did not exist, so an undo can
// delete what it added and restore what it replaced.
// ---------------------------------------------------------------------------

/** Where upgrades keep what they replaced, one folder per upgrade. */
export const UPGRADES_DIR = join('.tmp', 'zen-upgrade');

/** The record inside each upgrade's folder; the copies sit under `files/`. */
const RECORD = 'upgrade.json';

const slash = (rel: string) => rel.split(sep).join(posix.sep);

export interface UpgradeStatus {
    /** this `zen` */
    zen: string;
    /**
     * The `zen` the project was last set up with, as near as the project says: the version that
     * last wrote its built-in skills, failing that the one its sandbox Dockerfile pins (when it
     * pins one). Null when neither says.
     */
    scaffoldedWith: string | null;
    /** nothing to write (the skills record's own version line aside) */
    upToDate: boolean;
    /** house rules (`SHARED_RULES`) missing or not this `zen`'s bytes */
    rules: string[];
    /** built-in skills, as `zen check` reports them; null for a project without `agents/skills/` */
    skills: SkillsStatus | null;
    /** files of the editor trees that would be written or retired */
    editor: string[];
    sandbox: {
        /** the project's Dockerfile, when it has one inside the project */
        dockerfile: string | null;
        /** the versions it pins zen at now */
        pinned: string[];
        /** whether it would be repinned to this `zen` */
        repin: boolean;
        /** the sandbox base tag a repin moves its `FROM` to (SANDBOX_BASE_VERSION) */
        base: string;
    };
    /** every file an upgrade would write or delete, project-relative with forward slashes */
    files: string[];
}

/** What an upgrade would change, without changing anything. */
export function upgradeStatus(dir: string): UpgradeStatus {
    const zen = ownVersion();
    const rules = SHARED_RULES.filter((rel) => {
        const path = join(dir, rel);
        return (
            !existsSync(path) ||
            !readFileSync(path).equals(readFileSync(join(TEMPLATES, 'project', rel)))
        );
    }).map(slash);
    const editor = editorFiles(dir, { dryRun: true }).map(slash);
    const skillFiles = pendingSkills(dir);
    const pins = dockerfilePins(dir);
    const repin = repinDockerfile(dir, { dryRun: true });
    const files = [...new Set([...rules, ...editor, ...skillFiles, ...repin])];
    return {
        zen,
        scaffoldedWith:
            skillsVersion(dir) ?? (pins.versions.length === 1 ? pins.versions[0]! : null),
        upToDate: files.length === 0,
        rules,
        skills: skillsStatus(dir),
        editor,
        sandbox: {
            dockerfile: pins.dockerfile,
            pinned: pins.versions,
            repin: repin.length > 0,
            base: SANDBOX_BASE_VERSION,
        },
        files,
    };
}

/** One file an upgrade changed, and what was there before it. */
interface Entry {
    path: string;
    /** `file`: a copy is under `files/`; `absent`: the upgrade added it */
    before: 'file' | 'absent';
}

interface UpgradeRecord {
    id: string;
    from: string | null;
    to: string;
    created: string;
    files: Entry[];
    /** set by an undo, which is done once */
    undone?: string;
}

export interface Applied {
    /** the backup's id, for `--undo`; null when nothing changed */
    id: string | null;
    from: string | null;
    to: string;
    /** files written or deleted, project-relative */
    written: string[];
    /** the backup folder, project-relative; null when nothing changed */
    backup: string | null;
}

/**
 * Backs up every file the upgrade will change, then makes the rewrites `zen check --fix` makes:
 * the built-in skills (edited files kept), the house rules and editor trees, the Dockerfile pin.
 */
export function applyUpgrade(dir: string, now = new Date()): Applied {
    const status = upgradeStatus(dir);
    const manifest = slash(SKILLS_MANIFEST);
    const before = new Map<string, Buffer | null>();
    for (const rel of [...status.files, manifest]) {
        before.set(rel, readIfFile(join(dir, rel)));
    }

    const skills = refreshSkills(dir, now);
    const written = [
        ...new Set([...refreshShared(dir), ...skills.written, ...repinDockerfile(dir)].map(slash)),
    ];
    // The record moves with every refresh (its version line at least): kept, so an undo leaves
    // the skills and their record agreeing.
    const changed = [...written];
    if (!sameContent(before.get(manifest) ?? null, readIfFile(join(dir, manifest)))) {
        changed.push(manifest);
    }
    if (changed.length === 0) {
        return { id: null, from: status.scaffoldedWith, to: status.zen, written, backup: null };
    }

    const id = freshId(dir, now);
    const folder = join(dir, UPGRADES_DIR, id);
    const files: Entry[] = [];
    for (const rel of changed) {
        if (!before.has(rel)) {
            // The dry run missed it, so there is no copy of what was there. Left out of the
            // record: an undo then leaves it alone rather than deleting a file the project had.
            continue;
        }
        const bytes = before.get(rel)!;
        if (bytes === null) {
            files.push({ path: rel, before: 'absent' });
            continue;
        }
        const copy = join(folder, 'files', rel);
        mkdirSync(dirname(copy), { recursive: true });
        writeFileSync(copy, bytes);
        files.push({ path: rel, before: 'file' });
    }
    const record: UpgradeRecord = {
        id,
        from: status.scaffoldedWith,
        to: status.zen,
        created: now.toISOString(),
        files,
    };
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, RECORD), `${JSON.stringify(record, null, 4)}\n`);
    return { id, from: record.from, to: record.to, written, backup: slash(join(UPGRADES_DIR, id)) };
}

export interface Undone {
    id: string;
    /** files put back as they were */
    restored: string[];
    /** files the upgrade added, deleted again */
    removed: string[];
}

/**
 * Puts back what upgrade `id` replaced and deletes what it added. `latest` names the newest
 * upgrade not yet undone. Files changed since the upgrade are overwritten all the same: the undo
 * is of the upgrade, not of later work, and says which files it touched.
 */
export function undoUpgrade(dir: string, id: string, now = new Date()): Undone {
    const chosen = id === 'latest' ? latestUpgrade(dir) : id;
    if (!chosen || !/^[A-Za-z0-9-]+$/.test(chosen)) {
        throw new Error(id === 'latest' ? 'there is no upgrade to undo' : `no upgrade "${id}"`);
    }
    const folder = join(dir, UPGRADES_DIR, chosen);
    const record = readRecord(folder);
    if (!record) {
        throw new Error(`no upgrade "${chosen}" in ${slash(UPGRADES_DIR)}`);
    }
    if (record.undone) {
        throw new Error(`upgrade ${chosen} was already undone at ${record.undone}`);
    }
    const restored: string[] = [];
    const removed: string[] = [];
    for (const entry of record.files) {
        const path = join(dir, entry.path);
        if (entry.before === 'absent') {
            if (existsSync(path)) {
                rmSync(path, { force: true });
                removed.push(entry.path);
            }
            continue;
        }
        mkdirSync(dirname(path), { recursive: true });
        copyFileSync(join(folder, 'files', entry.path), path);
        restored.push(entry.path);
    }
    writeFileSync(
        join(folder, RECORD),
        `${JSON.stringify({ ...record, undone: now.toISOString() }, null, 4)}\n`,
    );
    return { id: chosen, restored, removed };
}

/** The newest upgrade that has not been undone, by id (ids sort by time). */
function latestUpgrade(dir: string): string | null {
    const root = join(dir, UPGRADES_DIR);
    if (!existsSync(root)) return null;
    const ids = readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
        .reverse();
    return (
        ids.find((name) => {
            const record = readRecord(join(root, name));
            return record !== null && !record.undone;
        }) ?? null
    );
}

function readRecord(folder: string): UpgradeRecord | null {
    const path = join(folder, RECORD);
    if (!existsSync(path)) return null;
    try {
        return JSON.parse(readFileSync(path, 'utf8')) as UpgradeRecord;
    } catch {
        // A record nobody can read cannot be undone; treated as none.
        return null;
    }
}

/** An id from the time, unique among this project's upgrades. */
function freshId(dir: string, now: Date): string {
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    let id = stamp;
    for (let n = 2; existsSync(join(dir, UPGRADES_DIR, id)); n++) {
        id = `${stamp}-${n}`;
    }
    return id;
}

function readIfFile(path: string): Buffer | null {
    return existsSync(path) && statSync(path).isFile() ? readFileSync(path) : null;
}

function sameContent(a: Buffer | null, b: Buffer | null): boolean {
    return a === null || b === null ? a === b : a.equals(b);
}
