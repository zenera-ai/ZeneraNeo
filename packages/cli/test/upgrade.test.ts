import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SANDBOX_BASE_VERSION } from '@zenera/sandbox';
import { ownVersion, scaffold } from '../src/scaffold.ts';
import { SKILLS_MANIFEST } from '../src/skills.ts';
import { applyUpgrade, undoUpgrade, upgradeStatus, UPGRADES_DIR } from '../src/upgrade.ts';

// ---------------------------------------------------------------------------
// zen upgrade: a project made by an older zen brought to this one, and back
//
// The status is a dry run of the upgrade, so the files it lists are exactly
// the ones the upgrade writes; the upgrade keeps a copy of each, and an undo
// restores the old bytes and deletes what the upgrade added.
// ---------------------------------------------------------------------------

const dirs: string[] = [];
afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
    const dir = mkdtempSync(join(tmpdir(), 'zen-upgrade-'));
    dirs.push(dir);
    scaffold({ dir, model: 'openai:gpt-5', embedding: 'openai:text-embedding-3-small' });
    return dir;
}

const RULE = 'agents/memory-instructions.md';
const EDITOR = '.github/copilot-instructions.md';
const RETIRED = '.github/prompts/analyze.prompt.md';
const SKILL = 'agents/skills/browser/SKILL.md';
const DOCKERFILE = 'sandbox/Dockerfile';

/** Turns a fresh scaffold into one an older zen made. */
function age(dir: string): void {
    writeFileSync(join(dir, RULE), 'old memory rules\n');
    writeFileSync(join(dir, EDITOR), 'old brief\n');
    mkdirSync(join(dir, '.github/prompts'), { recursive: true });
    writeFileSync(join(dir, RETIRED), 'old prompt\n');
    rmSync(join(dir, 'agents/skills/browser'), { recursive: true });
    const manifest = JSON.parse(readFileSync(join(dir, SKILLS_MANIFEST), 'utf8'));
    for (const f of Object.keys(manifest.files)) {
        if (f.startsWith('agents/skills/browser/')) delete manifest.files[f];
    }
    writeFileSync(join(dir, SKILLS_MANIFEST), JSON.stringify({ ...manifest, version: '1.0.0' }));
    const docker = readFileSync(join(dir, DOCKERFILE), 'utf8');
    writeFileSync(join(dir, DOCKERFILE), docker.replace(/(zenera-sandbox):\S+/, '$1:1.0.0'));
}

const read = (dir: string, rel: string) =>
    existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), 'utf8') : null;

describe('zen upgrade', () => {
    it('finds nothing to do in a fresh project', () => {
        const dir = project();
        const status = upgradeStatus(dir);
        expect(status).toMatchObject({
            zen: ownVersion(),
            scaffoldedWith: ownVersion(),
            upToDate: true,
        });
        expect(status.files).toEqual([]);
        expect(applyUpgrade(dir)).toMatchObject({ id: null, written: [], backup: null });
        expect(existsSync(join(dir, UPGRADES_DIR))).toBe(false);
    });

    it('lists what an older project would change, and writes exactly that', () => {
        const dir = project();
        age(dir);
        const status = upgradeStatus(dir);
        expect(status.upToDate).toBe(false);
        expect(status.scaffoldedWith).toBe('1.0.0');
        expect(status.rules).toEqual([RULE]);
        expect(status.editor).toEqual(expect.arrayContaining([EDITOR, RETIRED]));
        expect(status.skills?.missing).toEqual(['browser']);
        expect(status.sandbox).toEqual({
            dockerfile: DOCKERFILE,
            pinned: ['1.0.0'],
            repin: true,
            base: SANDBOX_BASE_VERSION,
        });
        // Checking changed nothing.
        expect(read(dir, RULE)).toBe('old memory rules\n');

        const applied = applyUpgrade(dir, new Date('2026-01-02T03:04:05.678Z'));
        expect(applied.id).toBe('2026-01-02T03-04-05-678Z');
        expect(applied).toMatchObject({ from: '1.0.0', to: ownVersion() });
        expect([...applied.written].sort()).toEqual([...status.files].sort());
        expect(read(dir, DOCKERFILE)).toContain(`zenera-sandbox:${SANDBOX_BASE_VERSION}`);
        expect(read(dir, RETIRED)).toBeNull();
        expect(existsSync(join(dir, SKILL))).toBe(true);
        expect(upgradeStatus(dir)).toMatchObject({ upToDate: true, scaffoldedWith: ownVersion() });
    });

    it('undoes an upgrade: old bytes back, added files gone, once', () => {
        const dir = project();
        age(dir);
        const manifest = read(dir, SKILLS_MANIFEST);
        const docker = read(dir, DOCKERFILE);
        const { id } = applyUpgrade(dir);

        const undone = undoUpgrade(dir, 'latest');
        expect(undone.id).toBe(id);
        expect(undone.restored).toEqual(
            expect.arrayContaining([RULE, EDITOR, RETIRED, DOCKERFILE, SKILLS_MANIFEST]),
        );
        expect(undone.removed).toContain(SKILL);
        expect(read(dir, RULE)).toBe('old memory rules\n');
        expect(read(dir, RETIRED)).toBe('old prompt\n');
        expect(read(dir, DOCKERFILE)).toBe(docker);
        expect(read(dir, SKILLS_MANIFEST)).toBe(manifest);
        expect(existsSync(join(dir, SKILL))).toBe(false);

        expect(() => undoUpgrade(dir, id!)).toThrow(/already undone/);
        expect(() => undoUpgrade(dir, 'latest')).toThrow(/no upgrade to undo/);
        expect(() => undoUpgrade(dir, '../../etc')).toThrow(/no upgrade/);
    });

    it('keeps a built-in skill file someone changed', () => {
        const dir = project();
        const edited = 'agents/skills/html-page/SKILL.md';
        writeFileSync(join(dir, edited), 'our own html-page skill\n');
        writeFileSync(join(dir, RULE), 'old memory rules\n');
        const status = upgradeStatus(dir);
        expect(status.skills?.edited).toEqual([edited]);
        expect(status.files).not.toContain(edited);
        applyUpgrade(dir);
        expect(read(dir, edited)).toBe('our own html-page skill\n');
    });
});
