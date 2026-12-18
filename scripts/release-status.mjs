/**
 * Decisions about a release, kept apart from everything that touches the world.
 *
 * Every function here is pure: no network, no git, no files, no process exit.
 * The caller fetches the registry data and passes it in, so the rules can be
 * tested with recorded responses (scripts/test/fixtures) and nothing else.
 * release.mjs does the fetching and the printing.
 */

export const EXIT = { OK: 0, ERROR: 1, RERUN: 2, PERSON: 3, REFUSED: 4 };

/**
 * Read an HTTP status. Only a 404 means "not published". Any other failure
 * (rate limit, 5xx, network down) must never be read as "not published".
 */
export function classifyResponse(status) {
    if (status >= 200 && status < 300) return 'found';
    return status === 404 ? 'missing' : 'error';
}

/** `git+https://github.com/o/r.git` (package.json) -> `https://github.com/o/r` (provenance). */
export function repositoryUrl(url) {
    return String(url)
        .replace(/^git\+/, '')
        .replace(/\.git$/, '');
}

/** The build facts out of an npm attestations response, or null without SLSA provenance. */
export function provenanceFrom(attestationsJson) {
    const entry = (attestationsJson?.attestations ?? []).find((a) =>
        String(a.predicateType).includes('slsa.dev/provenance'),
    );
    if (!entry) return null;
    const payload = entry.bundle.dsseEnvelope.payload;
    const { predicate } = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
    const { workflow } = predicate.buildDefinition.externalParameters;
    const invocation = predicate.runDetails.metadata.invocationId;
    const [, run, attempt] = /\/runs\/(\d+)\/attempts\/(\d+)/.exec(invocation) ?? [];
    return {
        repository: workflow.repository,
        ref: workflow.ref,
        commit: predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit,
        workflow: workflow.path,
        run: run ?? null,
        attempt: attempt ?? null,
    };
}

/** The first of the four fields where the build differs from the tag, or null. */
function mismatch(provenance, expected) {
    for (const field of ['repository', 'ref', 'commit', 'workflow']) {
        if (provenance[field] !== expected[field]) {
            return `${field} is ${provenance[field]}, expected ${expected[field]}`;
        }
    }
    return null;
}

/** Judge a tag: is every package on npm, and was each built from that tag by CI? */
export function assess({
    tag,
    commit,
    repository,
    workflow = '.github/workflows/release.yml',
    packages,
}) {
    const version = tag.replace(/^v/, '');
    const expected = { repository, ref: `refs/tags/${tag}`, commit, workflow };
    const rows = packages.map(({ name, packument, provenance }) => {
        const entry = packument?.versions?.[version];
        const tags = packument?.['dist-tags'] ?? {};
        const row = {
            name,
            published: Boolean(entry),
            origin: null,
            problem: null,
            run: provenance?.run ?? null,
            attempt: provenance?.attempt ?? null,
            latest: tags.latest ?? null,
            next: tags.next ?? null,
            deprecated: entry?.deprecated || null,
        };
        if (!entry) return row;
        row.problem = provenance ? mismatch(provenance, expected) : null;
        row.origin = !provenance ? 'by-hand' : row.problem ? 'wrong-origin' : 'tag';
        return row;
    });

    const published = rows.filter((row) => row.published);
    const attempts = new Map();
    for (const row of published.filter((r) => r.run)) {
        attempts.set(row.run, new Set([...(attempts.get(row.run) ?? []), row.attempt]));
    }
    const notes = [];
    for (const [run, set] of attempts) {
        if (set.size > 1) {
            const list = [...set].sort((a, b) => a - b).join(', ');
            notes.push(`finished by a re-run: attempts ${list} (run ${run})`);
        }
    }
    if (attempts.size > 1) notes.push(`built by ${attempts.size} different runs`);

    let verdict = 'COMPLETE';
    if (published.length < rows.length) verdict = 'INCOMPLETE';
    else if (rows.some((row) => row.origin !== 'tag')) verdict = 'UNVERIFIED';
    const exit = { COMPLETE: EXIT.OK, INCOMPLETE: EXIT.RERUN, UNVERIFIED: EXIT.PERSON }[verdict];
    return { tag, version, rows, verdict, exit, notes };
}

/**
 * Compare SemVer versions: x.y.z first, then the prerelease. A prerelease sorts before its
 * release. Prerelease identifiers compare one by one: numbers numerically and before words,
 * words as ASCII; when all shared ones tie, the shorter list sorts first. Returns <0, 0 or >0.
 */
function compareVersions(a, b) {
    const parse = (v) => {
        const [core, pre] = v.split(/-(.*)/s);
        return { nums: core.split('.').map(Number), pre };
    };
    const [x, y] = [parse(a), parse(b)];
    for (let i = 0; i < 3; i++) {
        if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
    }
    if (x.pre === y.pre) return 0;
    if (x.pre === undefined) return 1;
    if (y.pre === undefined) return -1;
    const [xs, ys] = [x.pre.split('.'), y.pre.split('.')];
    for (let i = 0; i < Math.min(xs.length, ys.length); i++) {
        if (xs[i] === ys[i]) continue;
        const [xn, yn] = [/^\d+$/.test(xs[i]), /^\d+$/.test(ys[i])];
        // "beta.10" must follow "beta.2", so numbers cannot compare as text.
        if (xn && yn) return Number(xs[i]) - Number(ys[i]);
        if (xn !== yn) return xn ? -1 : 1;
        return xs[i] < ys[i] ? -1 : 1;
    }
    return xs.length - ys.length;
}

/** Decide whether `latest` may move to this release. All packages move, or none do. */
export function planPromote(assessment) {
    const { version, rows } = assessment;
    const plan = (verdict, exit, reason, moves = [], skips = []) => ({
        verdict,
        exit,
        moves,
        skips,
        reason,
    });
    if (assessment.verdict !== 'COMPLETE') {
        return plan('BLOCKED', assessment.exit, `the release is ${assessment.verdict}`);
    }
    const deprecated = rows.find((row) => row.deprecated);
    if (deprecated) {
        const why = `${deprecated.name}@${version} is deprecated`;
        return plan('REFUSED', EXIT.REFUSED, `${why}; a deprecated version is never promoted`);
    }
    const newer = rows.find((row) => row.latest && compareVersions(row.latest, version) > 0);
    if (newer) {
        const why = `${newer.name} has latest ${newer.latest}, newer than ${version}`;
        return plan('REFUSED', EXIT.REFUSED, `${why}; no label was moved`);
    }
    const skips = rows.filter((row) => row.latest === version);
    const moves = rows.filter((row) => !skips.includes(row));
    if (!moves.length) return plan('ALREADY', EXIT.OK, `every package is on ${version}`, [], skips);
    return plan('PROMOTE', EXIT.OK, `${moves.length} to move to ${version}`, moves, skips);
}

/** Move each label in order. A failure never stops the rest: each move stands alone. */
export async function moveLabels({ moves, version, run }) {
    const moved = [];
    const failed = [];
    for (const { name } of moves) {
        // A command that throws is a failed move, not a reason to leave the rest behind.
        const { ok, message } = await run(name, version).catch((error) => ({
            ok: false,
            message: String(error?.message ?? error),
        }));
        if (ok) moved.push(name);
        else failed.push({ name, message });
    }
    const denied = failed.some(({ message }) =>
        /E?403|forbidden|ENEEDAUTH|unauthori[sz]ed/i.test(message ?? ''),
    );
    return {
        verdict: failed.length ? 'PROMOTE INCOMPLETE' : 'PROMOTED',
        exit: failed.length ? EXIT.RERUN : EXIT.OK,
        moved,
        failed,
        hint: denied
            ? `npm refused the label change: check "Allow npm dist-tag" in the package's trusted publisher settings`
            : null,
    };
}

/**
 * The lines of an npm failure that say why, without its "A complete log of this run..."
 * trailer: that trailer is always the last line, and on its own it hides the E403 that the
 * dist-tag hint looks for (scripts/test/fixtures/npm-dist-tag-403.stderr is a real one).
 */
export function npmError(stderr) {
    const lines = String(stderr ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    const useful = lines.filter((l) => /^npm error/.test(l) && !/complete log of this run/.test(l));
    return (useful.length ? useful : lines).slice(0, 2).join(' | ');
}

const pad = (text, width) => String(text).padEnd(width);

/** Plain text, one line per package, then the verdict line. */
export function formatAssessment({ tag, rows, verdict, notes }) {
    const width = Math.max(...rows.map((row) => row.name.length));
    const lines = rows.map((row) => {
        const state = row.published ? 'published' : 'missing';
        const build = row.run ? `run ${row.run}/${row.attempt}` : '-';
        const origin = row.origin ?? '-';
        const detail = row.problem ? `  (${row.problem})` : '';
        const line = `${pad(row.name, width)}  ${pad(state, 9)}  ${pad(origin, 12)}`;
        return `${line}  ${pad(build, 22)}  latest ${row.latest ?? '-'}${detail}`;
    });
    return [...lines, `release: ${verdict} ${tag}`, ...notes.map((n) => `  note: ${n}`)].join('\n');
}

/** The plan, and the outcome once the labels have been moved. */
export function formatPromote(plan, result) {
    const lines = plan.moves.map((row) => `  move  ${row.name}  ${row.latest ?? '-'} -> latest`);
    lines.push(...plan.skips.map((row) => `  skip  ${row.name}  already latest`));
    if (result) {
        lines.push(...result.failed.map((f) => `  FAIL  ${f.name}  ${f.message}`));
        lines.push(`release: ${result.verdict} (${result.moved.length} moved)`);
        if (result.hint) lines.push(`  hint: ${result.hint}`);
    } else {
        lines.push(`release: ${plan.verdict} - ${plan.reason}`);
    }
    return lines.join('\n');
}
