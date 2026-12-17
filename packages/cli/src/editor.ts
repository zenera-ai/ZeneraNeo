// packages/cli/src/editor.ts
//
// The editor brief a project carries: the `.github/` tree (instructions and skills) and the `.vscode/` settings.
// Main: `editorFiles(dir, { dryRun })`, which rewrites them from `templates/editor` and retires prompt files and
// skills `zen` used to ship (or, dry, lists what it would change).
// Used by: `scaffold.ts` (`zen init`), `commands/open.ts` (`zen open`), `upgrade.ts` (`zen upgrade`), and
// through `lib.ts` by `@zenera/meta`, which refreshes them before `zen meta run` and before a fine-tuning loop.

import { existsSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { copyTree, TEMPLATES } from './scaffold.ts';

// ---------------------------------------------------------------------------
// Telling the editor which instructions are not for it
//
// The project's house rules are `agents/instructions.md`, deliberately not
// `AGENTS.md`: every coding assistant now reads that name out of an open
// folder and feeds it to itself as always-on instructions, and `zen open`
// opens exactly this directory. A name nobody else claims means the two are
// never confused, and `chat.useAgentsMdFile` no longer has to be switched off
// to keep them apart.
//
// They sit under `agents/` because there is rarely only one of them. Anything
// named `agents/<topic>-instructions.md` is read too, in filename order, so a
// subject that is true for every agent but is about one capability — memory,
// say — gets its own document instead of another section in a file that keeps
// growing.
//
// `chat.useNestedAgentsMdFiles` is still written. It is already false by
// default, but it is opt-in globally, and this is a directory the agent itself
// writes into — someone who turned it on would otherwise have the editor pick
// up whatever `AGENTS.md` a run happened to leave behind. It is a *restricted*
// setting, so it applies only in a trusted workspace; that is the right way
// round, since an untrusted folder is not one to run agents in either.
//
// `agents/instructions.md` addresses the *project's* agents. The editor's
// assistant still needs a brief of its own, and what it needs to know is how
// this kind of project is put together — the file formats, how a prompt is
// written, when to add a skill rather than an agent. That is what the
// `.github/` tree is: the standing brief, plus the skills the editor picks up
// from the same place - `zen-*` for the model to load, the rest as `/commands`.
// ---------------------------------------------------------------------------

/**
 * Writes the editor's files under `dir`, replacing what is there. They are
 * ours: they say how the editor is to treat a directory the agents write into,
 * and they describe the file formats of the version of `zen` in hand, so the
 * current answer is the only one worth having and a stale one is worse than
 * none. Returns the relative paths that actually changed.
 */
export function editorFiles(dir: string, opts: { dryRun?: boolean } = {}): string[] {
    return [
        ...copyTree(join(TEMPLATES, 'editor'), dir, '', { dryRun: opts.dryRun }),
        ...retirePrompts(dir, opts.dryRun),
        ...retireSkills(dir, opts.dryRun),
    ];
}

// Skills `zen` shipped and no longer does. `zen-guardrails` was about
// ZeneraLite's guardrails and moved there (its `zm-guardrails`); left behind,
// the old copy would describe settings this `zen` knows nothing about.
const RETIRED_SKILLS = ['zen-guardrails'];

function retireSkills(dir: string, dryRun = false): string[] {
    const removed: string[] = [];
    for (const name of RETIRED_SKILLS) {
        const folder = join(dir, '.github', 'skills', name);
        if (existsSync(folder)) {
            if (!dryRun) rmSync(folder, { recursive: true, force: true });
            removed.push(join('.github', 'skills', name));
        }
    }
    return removed;
}

// Every `.github/prompts/*.prompt.md` `zen` has ever shipped. Copilot dropped
// prompt files for skills, and these are now `.github/skills/<name>/` - so the
// old copy would only offer a second, stale `/name`. A prompt file the project
// wrote itself is not on this list, and stays.
const RETIRED_PROMPTS = [
    'analyze',
    'dataset',
    'finetune',
    'finetune-apply',
    'finetune-consolidate',
    'inspect',
    'new-agent',
    'new-skill',
    'project-review',
    'review-project',
    'spec-apply-feedback',
    'spec-edit',
    'spec-sync-project',
    'sync-with-spec',
    'update-spec-from-feedback',
];

function retirePrompts(dir: string, dryRun = false): string[] {
    const folder = join(dir, '.github', 'prompts');
    if (!existsSync(folder)) {
        return [];
    }
    const removed: string[] = [];
    for (const name of RETIRED_PROMPTS) {
        const file = join(folder, `${name}.prompt.md`);
        if (existsSync(file)) {
            if (!dryRun) rmSync(file);
            removed.push(join('.github', 'prompts', `${name}.prompt.md`));
        }
    }
    if (!dryRun && readdirSync(folder).length === 0) {
        rmdirSync(folder);
    }
    return removed;
}
