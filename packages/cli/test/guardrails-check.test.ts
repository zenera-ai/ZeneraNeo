// Tests for `zen check` on editors' guardrails files (agents/*-guardrails.md, validate.ts): an
// unknown capability or level is an error, an empty file a warning, a file no agent meets a note,
// and a good file passes quietly.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { scaffold } from '../src/scaffold.ts';
import { validateProject } from '../src/validate.ts';

describe('zen check on guardrails files', () => {
    const dirs: string[] = [];
    afterAll(() => {
        for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    });

    async function check(files: Record<string, string>) {
        const dir = mkdtempSync(join(tmpdir(), 'zen-guardrails-'));
        dirs.push(dir);
        scaffold({
            dir,
            model: 'openai:gpt-5',
            embedding: 'openai:text-embedding-3-small',
            mcp: true,
        });
        for (const [rel, text] of Object.entries(files)) writeFileSync(join(dir, rel), text);
        const report = await validateProject({ dir });
        return report.findings
            .filter((f) => f.code.startsWith('guardrails.'))
            .map((f) => [f.code, f.where]);
    }

    it('reports unknown capabilities and levels, empty files and unreached ones', async () => {
        expect(
            await check({
                'agents/a-guardrails.md':
                    '---\nrequires: [telepathy]\nlevels: [off, auto]\n---\nRule.',
                'agents/b-guardrails.md': '---\nlevels: [balanced]\n---\n',
                'agents/c-guardrails.md': '---\nrequires: [tools:nothing]\n---\nRule.',
            }),
        ).toEqual([
            ['guardrails.requires.unknown', 'agents/a-guardrails.md'],
            ['guardrails.levels.unknown', 'agents/a-guardrails.md'],
            ['guardrails.empty', 'agents/b-guardrails.md'],
            ['guardrails.unreached', 'agents/c-guardrails.md'],
        ]);
    });

    it('says nothing about a good file', async () => {
        expect(
            await check({
                'agents/email-guardrails.md':
                    '---\nrequires: [tools:mcp]\ntools: [composio:gmail:*]\nlevels: [auto, balanced]\n---\nEmails to acme.com may go without asking.',
            }),
        ).toEqual([]);
    });
});
