import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { APP_API_SUFFIX, RUNTIME_PYTHON } from '@zenera/engine';
import type { Problem } from './session.ts';
import { pythonPath } from './target.ts';

// ---------------------------------------------------------------------------
// What a page's functions let the page do: `python3 -m zenera.api --audit`
//
// A page's `*.api.py` functions are an API: whoever can open the page - every visitor of an app
// shared with others too - can call any of them with any arguments. The audit (zenera.api's
// own, which reads the files and never runs them) flags public functions that let the page
// choose a command, the text of SQL or a file, or that return the environment.
//
// Main: auditApis - the findings for the `*.api.py` files under a page's folder, as Problems.
// Used by: @zenera/cli `zen page check` (commands/page.ts), beside checkPage's own report.
// ---------------------------------------------------------------------------

/** Folders never looked in: a page's data, its build's packages. */
const SKIP = /^(\.|node_modules$)/;

function apiFiles(dir: string, depth = 0): string[] {
    if (depth > 4) return [];
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.test(entry.name)) continue;
        const at = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...apiFiles(at, depth + 1));
        else if (entry.isFile() && entry.name.endsWith(APP_API_SUFFIX)) out.push(at);
    }
    return out.sort();
}

interface Finding {
    file: string;
    line: number;
    function: string;
    level: 'error' | 'warning';
    text: string;
}

/** The audit of every `*.api.py` under `folder`; nothing when it has none. */
export function auditApis(folder: string): Problem[] {
    const files = apiFiles(folder);
    if (!files.length) return [];
    const paths = [...pythonPath(), ...(process.env.PYTHONPATH ? [process.env.PYTHONPATH] : [])];
    const run = spawnSync('python3', ['-m', 'zenera.api', '--audit', ...files], {
        encoding: 'utf8',
        env: { ...process.env, PYTHONPATH: paths.join(':') || RUNTIME_PYTHON },
        timeout: 30_000,
    });
    let findings: Finding[];
    try {
        if (run.error) throw run.error;
        findings = JSON.parse(run.stdout) as Finding[];
    } catch (err) {
        const why = (run.stderr || (err instanceof Error ? err.message : String(err))).trim();
        return [
            {
                level: 'warning',
                text: `could not check the page's functions (python3 -m zenera.api --audit): ${why.slice(-300)}`,
            },
        ];
    }
    return findings.map((f) => ({
        level: f.level,
        text: `${relative(folder, f.file)}:${f.line}${f.function ? ` ${f.function}()` : ''}: ${f.text}`,
    }));
}
