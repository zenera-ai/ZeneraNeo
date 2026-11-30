import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { scaffold } from '../src/scaffold.ts';
import { refreshSkills, SKILLS_MANIFEST, skillsStatus } from '../src/skills.ts';
import { validateProject } from '../src/validate.ts';

// ---------------------------------------------------------------------------
// The built-in skills of a project made by an older zen
//
// `zen init` copies them once, so a project keeps the skills of the zen it was
// made with. `zen check` reports the ones missing or older, and `--fix` brings
// them up to date - except a file someone changed, which only zen's record of
// what it wrote can tell from an old copy.
// ---------------------------------------------------------------------------

const dirs: string[] = [];
afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
    const dir = mkdtempSync(join(tmpdir(), 'zen-skills-'));
    dirs.push(dir);
    scaffold({ dir, model: 'openai:gpt-5', embedding: 'openai:text-embedding-3-small' });
    return dir;
}

const SKILL = 'agents/skills/html-page/SKILL.md';
const codes = async (dir: string) =>
    (await validateProject({ dir })).findings
        .filter((f) => f.code.startsWith('skills.builtin'))
        .map((f) => f.code);

describe('built-in skills', () => {
    it('are recorded by a scaffold and current', async () => {
        const dir = project();
        expect(existsSync(join(dir, SKILLS_MANIFEST))).toBe(true);
        expect(skillsStatus(dir)).toEqual({ missing: [], outdated: [], edited: [] });
        expect(await codes(dir)).toEqual([]);
        expect(refreshSkills(dir).written).toEqual([]);
    });

    it('a skill missing from an old project is reported and added', async () => {
        const dir = project();
        rmSync(join(dir, 'agents/skills/browser'), { recursive: true });
        rmSync(join(dir, SKILLS_MANIFEST));
        expect(skillsStatus(dir)?.missing).toEqual(['browser']);
        expect(await codes(dir)).toEqual(['skills.builtin-missing']);
        expect(refreshSkills(dir).written).toContain('agents/skills/browser/SKILL.md');
        expect(skillsStatus(dir)?.missing).toEqual([]);
    });

    it('a skill deleted after zen wrote it stays deleted', () => {
        const dir = project();
        rmSync(join(dir, 'agents/skills/browser'), { recursive: true });
        expect(skillsStatus(dir)?.missing).toEqual([]);
        expect(refreshSkills(dir).written).toEqual([]);
    });

    it('an old copy zen wrote is replaced', async () => {
        const dir = project();
        const ours = readFileSync(join(dir, SKILL), 'utf8');
        // As an older zen would have left it, and recorded it.
        writeFileSync(join(dir, SKILL), 'old text\n');
        const manifest = JSON.parse(readFileSync(join(dir, SKILLS_MANIFEST), 'utf8'));
        const { createHash } = await import('node:crypto');
        manifest.files[SKILL] = createHash('sha256').update('old text\n').digest('hex');
        writeFileSync(join(dir, SKILLS_MANIFEST), JSON.stringify(manifest));
        expect(await codes(dir)).toEqual(['skills.builtin-stale']);
        const r = refreshSkills(dir);
        expect(r.written).toEqual([SKILL]);
        expect(r.backup).toBeUndefined();
        expect(readFileSync(join(dir, SKILL), 'utf8')).toBe(ours);
    });

    it('a copy someone changed is kept, and noted', async () => {
        const dir = project();
        writeFileSync(join(dir, SKILL), 'our own way\n');
        expect(skillsStatus(dir)?.edited).toEqual([SKILL]);
        expect(await codes(dir)).toEqual(['skills.builtin-edited']);
        expect(refreshSkills(dir).written).toEqual([]);
        expect(readFileSync(join(dir, SKILL), 'utf8')).toBe('our own way\n');
        // Still known as changed on the next check.
        expect(skillsStatus(dir)?.edited).toEqual([SKILL]);
    });

    it('a differing copy in a project from before the record is saved, then replaced', () => {
        const dir = project();
        rmSync(join(dir, SKILLS_MANIFEST));
        writeFileSync(join(dir, SKILL), 'from long ago\n');
        expect(skillsStatus(dir)?.outdated).toEqual(['html-page']);
        const r = refreshSkills(dir, new Date('2026-01-02T03:04:05Z'));
        expect(r.written).toEqual([SKILL]);
        expect(r.backup).toBe('.tmp/zen-check/skills/2026-01-02T03-04-05-000Z');
        expect(readFileSync(join(dir, r.backup!, SKILL), 'utf8')).toBe('from long ago\n');
        expect(skillsStatus(dir)).toEqual({ missing: [], outdated: [], edited: [] });
    });
});
