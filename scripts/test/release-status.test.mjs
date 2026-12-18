import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
    EXIT,
    assess,
    classifyResponse,
    moveLabels,
    npmError,
    planPromote,
    provenanceFrom,
    repositoryUrl,
} from '../release-status.mjs';

const load = (file) =>
    JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8'));
const release = (tag) => structuredClone(load(`${tag}.json`));
const setLatest = (fixture, latest) =>
    fixture.packages.forEach((p, i) => {
        p.packument['dist-tags'].latest = typeof latest === 'function' ? latest(i) : latest;
    });

describe('status', () => {
    it('v1.4.3 is complete, every package built from the tag', () => {
        const fixture = release('v1.4.3');
        const result = assess(fixture);
        expect(result).toMatchObject({ verdict: 'COMPLETE', exit: EXIT.OK });
        expect(result.rows).toHaveLength(10);
        expect(result.rows.every((row) => row.origin === 'tag')).toBe(true);

        const neo = fixture.packages.find((p) => p.name === '@zenera/neo').provenance;
        expect(provenanceFrom(load('attestation-neo-1.4.3.json'))).toEqual(neo);
        expect(neo).toMatchObject({
            commit: fixture.commit,
            ref: 'refs/tags/v1.4.3',
            attempt: '1',
        });
    });

    it('v1.3.1 is complete and says a re-run finished it', () => {
        const result = assess(release('v1.3.1'));
        expect(result).toMatchObject({ verdict: 'COMPLETE', exit: EXIT.OK });
        expect(result.rows).toHaveLength(9);
        expect(result.notes.join('\n')).toMatch(/re-run: attempts 1, 2/);
    });

    it('a missing package makes the release incomplete', () => {
        const fixture = release('v1.4.3');
        fixture.packages[3].packument = null;
        const result = assess(fixture);
        expect(result).toMatchObject({ verdict: 'INCOMPLETE', exit: EXIT.RERUN });
        expect(result.rows[3]).toMatchObject({ published: false, origin: null });
    });

    it('a package without provenance is by-hand and unverified', () => {
        const fixture = release('v1.4.3');
        fixture.packages[2].provenance = null;
        const result = assess(fixture);
        expect(result).toMatchObject({ verdict: 'UNVERIFIED', exit: EXIT.PERSON });
        expect(result.rows[2].origin).toBe('by-hand');
    });

    it('a package built from a branch is wrong-origin and names the ref', () => {
        const fixture = release('v1.4.3');
        fixture.packages[5].provenance.ref = 'refs/heads/main';
        const result = assess(fixture);
        expect(result).toMatchObject({ verdict: 'UNVERIFIED', exit: EXIT.PERSON });
        expect(result.rows[5].origin).toBe('wrong-origin');
        expect(result.rows[5].problem).toMatch(/ref.*refs\/heads\/main.*refs\/tags\/v1\.4\.3/);
    });

    it('a package built by a fork is wrong-origin, even with the same commit and tag', () => {
        const fixture = release('v1.4.3');
        fixture.packages[0].provenance.repository = 'https://github.com/someone/ZeneraNeo';
        const result = assess(fixture);
        expect(result).toMatchObject({ verdict: 'UNVERIFIED', exit: EXIT.PERSON });
        expect(result.rows[0].problem).toMatch(/^repository/);
        expect(repositoryUrl('git+https://github.com/zenera-ai/ZeneraNeo.git')).toBe(
            'https://github.com/zenera-ai/ZeneraNeo',
        );
    });

    it('classifies 404 as missing', () => {
        expect(classifyResponse(404)).toBe('missing');
    });

    it('never reads a failure as missing', () => {
        for (const status of [500, 503, 0, undefined])
            expect(classifyResponse(status)).toBe('error');
        expect(classifyResponse(200)).toBe('found');
    });
});

describe('promote', () => {
    const names = (rows) => rows.map((row) => row.name);

    it('moves every package when all are on the old release', () => {
        const fixture = release('v1.4.3');
        setLatest(fixture, '1.4.2');
        const plan = planPromote(assess(fixture));
        expect(plan).toMatchObject({ verdict: 'PROMOTE', exit: EXIT.OK, skips: [] });
        expect(names(plan.moves)).toEqual(fixture.packages.map((p) => p.name));
    });

    it('moves only the packages that are behind', () => {
        const fixture = release('v1.4.3');
        setLatest(fixture, (i) => (i < 4 ? '1.4.3' : '1.4.2'));
        const plan = planPromote(assess(fixture));
        expect(plan.verdict).toBe('PROMOTE');
        expect(names(plan.moves)).toEqual(fixture.packages.slice(4).map((p) => p.name));
        expect(names(plan.skips)).toEqual(fixture.packages.slice(0, 4).map((p) => p.name));
    });

    it('does nothing when latest is already the release', () => {
        const plan = planPromote(assess(release('v1.4.3')));
        expect(plan).toMatchObject({ verdict: 'ALREADY', exit: EXIT.OK, moves: [] });
    });

    it('refuses an older release while latest is newer', () => {
        const plan = planPromote(assess(release('v1.3.1')));
        expect(plan).toMatchObject({ verdict: 'REFUSED', exit: EXIT.REFUSED, moves: [] });
        expect(plan.reason).toMatch(/@zenera\/sandbox.*1\.4\.3/);
    });

    it('compares prerelease numbers as numbers: latest beta.10 refuses beta.2', () => {
        const fixture = release('v1.4.3');
        setLatest(fixture, '1.4.3-beta.10');
        const plan = planPromote({ ...assess(fixture), version: '1.4.3-beta.2' });
        expect(plan).toMatchObject({ verdict: 'REFUSED', exit: EXIT.REFUSED, moves: [] });
    });

    it('promotes beta.10 over a latest of beta.2', () => {
        const fixture = release('v1.4.3');
        setLatest(fixture, '1.4.3-beta.2');
        const plan = planPromote({ ...assess(fixture), version: '1.4.3-beta.10' });
        expect(plan.verdict).not.toBe('REFUSED');
    });

    it('is blocked when the release is not complete', () => {
        const missing = release('v1.4.3');
        missing.packages[0].packument = null;
        const byHand = release('v1.4.3');
        byHand.packages[0].provenance = null;
        const a = planPromote(assess(missing));
        const b = planPromote(assess(byHand));
        expect([a.verdict, a.exit, a.moves]).toEqual(['BLOCKED', EXIT.RERUN, []]);
        expect([b.verdict, b.exit, b.moves]).toEqual(['BLOCKED', EXIT.PERSON, []]);
    });

    it('keeps going after a failed move and hints at the permission', async () => {
        const fixture = release('v1.4.3');
        setLatest(fixture, '1.4.2');
        const { moves } = planPromote(assess(fixture));
        const run = async (name) => {
            if (name === '@zenera/neo') throw new Error('spawn npm ENOENT');
            return name === '@zenera/cli'
                ? { ok: false, message: 'npm error code E403 forbidden' }
                : { ok: true, message: '' };
        };
        const result = await moveLabels({ moves, version: '1.4.3', run });
        expect(result).toMatchObject({ verdict: 'PROMOTE INCOMPLETE', exit: EXIT.RERUN });
        expect(result.moved).toHaveLength(8);
        expect(result.failed.map((f) => f.name)).toEqual(['@zenera/neo', '@zenera/cli']);
        expect(result.hint).toMatch(/Allow npm dist-tag/);
    });

    it("reads npm's real 403 past its log-file trailer, so the hint still shows", async () => {
        const stderr = readFileSync(
            new URL('./fixtures/npm-dist-tag-403.stderr', import.meta.url),
            'utf8',
        );
        expect(stderr.trim().split('\n').pop()).toMatch(/complete log of this run/);
        const message = npmError(stderr);
        expect(message).toMatch(/E403/);
        expect(message).not.toMatch(/complete log/);
        const run = async () => ({ ok: false, message });
        const result = await moveLabels({
            moves: [{ name: '@zenera/server' }],
            version: '1.4.4',
            run,
        });
        expect(result.hint).toMatch(/Allow npm dist-tag/);
    });

    it('refuses to promote a deprecated version', () => {
        const fixture = release('v1.4.3');
        setLatest(fixture, '1.4.2');
        fixture.packages[1].packument.versions['1.4.3'].deprecated = 'broken build';
        const plan = planPromote(assess(fixture));
        expect(plan).toMatchObject({ verdict: 'REFUSED', exit: EXIT.REFUSED, moves: [] });
    });
});
