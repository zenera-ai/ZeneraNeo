// A run's report.html, built when someone asks for it rather than when the run ends.
// A report embeds the session's whole trajectory, so writing one per turn costs a long chat one
// copy of its history per message; servers open their engines with `report: false` and call this
// from their report route instead (zen server's and ZeneraLite's project pod's run debug routers).
//   renderRunReport(session, run, opts) - the HTML for one recorded run, from its state.json
//   runReportAvailable(run)             - whether that run saved enough to build one
//   dropRunReports(session)             - removes the reports earlier turns wrote, when they still did
import {
    assertState,
    buildRunReport,
    FilePayloadStore,
    isMemory,
    MemoryStore,
    PayloadResolver,
    renderReportHtml,
    WORKSPACE_MOUNT,
} from '@zenera/neo';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { invalidError } from './errors.ts';
import { readRunMeta, type RunPaths, type SessionPaths } from './session.ts';

export interface RunReportOptions {
    /** the page title; the run id when unset */
    title?: string;
}

/** Whether the run got far enough to save the state a report is built from. */
export function runReportAvailable(run: RunPaths): boolean {
    return existsSync(run.state);
}

/** The run's report, built from its saved state and the session's payloads; nothing is written. */
export async function renderRunReport(
    session: SessionPaths,
    run: RunPaths,
    opts: RunReportOptions = {},
): Promise<string> {
    if (!runReportAvailable(run)) {
        throw invalidError(`run ${run.id} has no state to build a report from`);
    }
    const state = assertState(JSON.parse(await readFile(run.state, 'utf8')));
    const meta = await readRunMeta(run);
    const payloads = new PayloadResolver(new FilePayloadStore({ dir: session.blobs, id: 'file' }));
    // The graph the run remembered into, for the words of what it recalled.
    const memory =
        meta.memory && isMemory(meta.memory)
            ? await MemoryStore.open(meta.memory, { readOnly: true })
            : undefined;
    try {
        const report = await buildRunReport(state, payloads, {
            title: opts.title ?? run.id,
            memory,
            // The run never recorded a `workdir:`, so the default name is the guess.
            mounts: meta.workspace
                ? [{ at: WORKSPACE_MOUNT, href: pathToFileURL(meta.workspace).href }]
                : [],
        });
        return renderReportHtml(report);
    } finally {
        memory?.release();
    }
}

/** Removes every `report.html` the session's runs wrote; they can be built again from state. */
export async function dropRunReports(session: SessionPaths): Promise<void> {
    let ids: string[];
    try {
        ids = await readdir(session.runs);
    } catch (err) {
        // No run yet: nothing to remove.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
    }
    await Promise.all(ids.map((id) => rm(join(session.runs, id, 'report.html'), { force: true })));
}
