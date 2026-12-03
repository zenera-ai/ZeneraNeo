// packages/cli/src/commands/upgrade.ts
//
// `zen upgrade`: brings a project made by an older `zen` to this one (house rules, built-in skills, editor trees,
// the sandbox Dockerfile pin), backs up what it replaces, rebuilds the sandbox image, and undoes on request.
// Main: `upgrade: Command`. The work is `upgrade.ts`; the image build is `zen check`'s sandbox step.
// Used by: `commands/index.ts` (as `zen upgrade`); Zenera Lite's project editor (its Upgrade button).

import { Registry } from '@zenera/engine';
import { basename } from 'node:path';
import { one, parse } from '../args.ts';
import type { Command } from '../command.ts';
import { project as resolveProject } from '../resolve.ts';
import {
    bold,
    count,
    dim,
    green,
    invalidError,
    json,
    progress,
    red,
    usageError,
    write,
    writeAll,
    yellow,
} from '../term.ts';
import {
    applyUpgrade,
    undoUpgrade,
    upgradeStatus,
    UPGRADES_DIR,
    type UpgradeStatus,
} from '../upgrade.ts';
import { validateProject, type Finding } from '../validate.ts';
import { locate } from './check.ts';

const USAGE =
    'zen upgrade [name|dir] [--project <name|dir>] [--check] [--no-sandbox] [--undo <id|latest>]';

interface Flags {
    project?: string;
    check?: boolean;
    'no-sandbox'?: boolean;
    undo?: string;
}

export const upgrade: Command = {
    summary: 'Bring a project made by an older zen up to this one, with an undo.',
    usage: USAGE,
    banner: { head: 'Zenera', accent: 'Upgrade', subtitle: 'Project Upgrade', hue: 'coral' },
    details: [
        'A project keeps the files of the zen that made it: the house rules under',
        'agents/, the built-in skills under agents/skills/, the editor trees',
        '(.vscode/ and .github/), and the zen version its sandbox Dockerfile pins.',
        'This brings them to this zen, exactly as `zen check --fix` does — a',
        'built-in skill file you changed is kept — and first copies every file it',
        `changes to ${UPGRADES_DIR.split('\\').join('/')}/<id>/, so --undo can put them back.`,
        '',
        'Then it builds the sandbox image and starts one container from it, the',
        'way `zen check` does, so the next run does not wait for the build.',
        '--no-sandbox skips that.',
        '',
        '--check changes nothing: it lists what an upgrade would write.',
        '--undo <id> restores what upgrade <id> replaced and deletes what it',
        'added; --undo latest names the newest one not yet undone. The sandbox',
        'image is rebuilt by the next run.',
        '',
        'agents.yaml, the prompts, the specification and agents/instructions.md',
        'are yours and never touched.',
        '',
        'Exit codes: 0 done (or, with --check, whether or not there is anything',
        'to do), 3 the files were upgraded but the sandbox image does not build',
        'or start.',
    ],
    run: async (ctx) => {
        const { values, positionals } = parse<Flags>(
            ctx.args,
            {
                project: { type: 'string' },
                check: { type: 'boolean' },
                'no-sandbox': { type: 'boolean' },
                undo: { type: 'string' },
            },
            USAGE,
        );
        if (values.check && values.undo !== undefined) {
            throw usageError('--check and --undo do not go together', USAGE);
        }

        const here = one(positionals, 'project or directory', USAGE);
        const dir = here
            ? await locate(ctx.cwd, here)
            : await resolveProject({ cwd: ctx.cwd, project: values.project }).then((p) => p.dir);

        if (values.undo !== undefined) {
            let undone;
            try {
                undone = undoUpgrade(dir, values.undo);
            } catch (err) {
                throw usageError(
                    err instanceof Error ? err.message : String(err),
                    `the upgrades are under ${UPGRADES_DIR}/`,
                );
            }
            if (ctx.json) {
                json(undone);
            } else {
                write(`${bold('Undid')} upgrade ${undone.id}`);
                writeAll(undone.restored.map((f) => `  ${green('restored')} ${f}`));
                writeAll(undone.removed.map((f) => `  ${yellow('removed')} ${f}`));
            }
            return;
        }

        if (values.check) {
            const status = upgradeStatus(dir);
            if (ctx.json) {
                json(status);
            } else {
                writeAll(statusLines(status));
            }
            return;
        }

        const applied = applyUpgrade(dir);
        let sandbox: SandboxResult | undefined;
        if (!values['no-sandbox']) {
            sandbox = await buildSandbox(dir);
        }

        if (ctx.json) {
            json({ ...applied, ...(sandbox ? { sandbox } : {}) });
        } else {
            writeAll(appliedLines(applied.written, applied.from, applied.to, applied.id));
            if (sandbox) writeAll(sandboxLines(sandbox));
        }
        if (sandbox && sandbox.findings.some((f) => f.severity === 'error')) {
            throw invalidError(
                `${basename(dir)}: the files are upgraded, but the sandbox image does not build or start`,
                'the findings above say why; `zen check` repeats them',
            );
        }
    },
};

interface SandboxResult {
    /** whether the image was built and a container started from it */
    checked: boolean;
    image: string | null;
    /** `zen check`'s sandbox findings: why it was not checked, or what failed */
    findings: Finding[];
}

/**
 * `zen check`'s sandbox step alone: the image is built (or found built) and one container started.
 * Models are not asked and the other findings are not this command's to report.
 */
async function buildSandbox(dir: string): Promise<SandboxResult> {
    const entry = (await Registry.open()).findPath(dir);
    const bar = progress();
    const report = await validateProject({
        dir,
        name: entry?.name ?? basename(dir),
        registered: entry !== undefined,
        sandbox: { enabled: true, onProgress: (what) => bar.update(dim(what)) },
        models: { enabled: false },
    });
    bar.done();
    return {
        checked: report.sandbox.probed,
        image: report.sandbox.image,
        findings: report.findings.filter(
            (f) => f.code.startsWith('sandbox.') && !f.code.startsWith('sandbox.pin.'),
        ),
    };
}

function statusLines(s: UpgradeStatus): string[] {
    const head =
        `${bold('zen')} ${s.zen}` +
        dim(` · project set up with ${s.scaffoldedWith ?? 'an unknown version'}`);
    if (s.upToDate) {
        return [head, `${green('up to date')}: nothing to upgrade`];
    }
    const lines = [head, `${bold('Would change')} ${dim(count(s.files.length, 'file'))}`];
    const section = (title: string, files: readonly string[]) => {
        if (files.length) lines.push(`  ${title}`, ...files.map((f) => `    ${f}`));
    };
    section('house rules', s.rules);
    if (s.skills) {
        section('built-in skills missing', s.skills.missing);
        section('built-in skills outdated', s.skills.outdated);
        section(`built-in skill files you changed ${dim('(kept)')}`, s.skills.edited);
    }
    section('editor', s.editor);
    if (s.sandbox.repin && s.sandbox.dockerfile) {
        lines.push(
            `  sandbox ${s.sandbox.dockerfile}: base → ${s.sandbox.base}${s.sandbox.pinned.length ? `, zen ${s.sandbox.pinned.join(', ')} → ${s.zen}` : ''}`,
        );
    }
    lines.push(dim('run `zen upgrade` to apply'));
    return lines;
}

function appliedLines(
    written: readonly string[],
    from: string | null,
    to: string,
    id: string | null,
): string[] {
    if (!id) {
        return [`${green('up to date')}: zen ${to}, nothing to upgrade`];
    }
    return [
        `${bold('Upgraded')} ${from ?? 'an unknown version'} → ${to} ${dim(count(written.length, 'file'))}`,
        ...written.map((f) => `  ${green('wrote')} ${f}`),
        dim(`undo: zen upgrade --undo ${id}`),
    ];
}

function sandboxLines(s: SandboxResult): string[] {
    const lines = s.checked
        ? [`${green('sandbox')} ${s.image ?? 'the container'} builds and starts`]
        : [];
    for (const f of s.findings) {
        const tag = f.severity === 'error' ? red(f.severity) : yellow(f.severity);
        lines.push(`${tag} ${f.code} ${dim(f.where)}`, `  ${f.message}`);
        if (f.fix) lines.push(`  ${dim(`fix: ${f.fix}`)}`);
    }
    return lines;
}
