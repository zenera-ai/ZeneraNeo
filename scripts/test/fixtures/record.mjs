#!/usr/bin/env node
/**
 * Record real npm registry data for one release as a test fixture.
 *
 *   node scripts/test/fixtures/record.mjs v1.4.3
 *
 * Writes <tag>.json here, trimmed to what release-status.mjs reads. For the
 * raw attestation fixture, save one SLSA entry by hand (see attestation-neo-1.4.3.json).
 */

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { provenanceFrom, repositoryUrl } from '../../release-status.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const tag = process.argv[2];
if (!tag) throw new Error('usage: record.mjs <tag>, e.g. v1.4.3');
const version = tag.replace(/^v/, '');

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const manifest = (dir) => JSON.parse(git('show', `${tag}:${dir}/package.json`));
const dirs = git('ls-tree', '--name-only', tag, 'packages/').split('\n');
const all = dirs.map(manifest).filter((pkg) => !pkg.private);

// Publish order: dependencies first, as release.mjs does.
const sorted = [];
const visit = (pkg) => {
    if (sorted.includes(pkg)) return;
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
        const found = all.find((p) => p.name === dep);
        if (found) visit(found);
    }
    sorted.push(pkg);
};
all.forEach(visit);

// Only a 404 is "absent"; any other failure stops the recording instead of saving it as data.
const get = async (url) => {
    const res = await fetch(url);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.json();
};
const packages = [];
for (const { name } of sorted) {
    const encoded = name.replace('/', '%2f');
    const full = await get(`https://registry.npmjs.org/${encoded}`);
    const entry = full?.versions?.[version];
    const packument = full && {
        'dist-tags': full['dist-tags'],
        versions: entry
            ? { [version]: entry.deprecated ? { deprecated: entry.deprecated } : {} }
            : {},
    };
    const attestations =
        entry && (await get(`https://registry.npmjs.org/-/npm/v1/attestations/${name}@${version}`));
    packages.push({
        name,
        packument,
        provenance: attestations ? provenanceFrom(attestations) : null,
    });
}

// The repository CI must have built from, from the repo itself, never from the data under test.
const repository = repositoryUrl(JSON.parse(git('show', `${tag}:package.json`)).repository.url);
const fixture = { tag, commit: git('rev-list', '-n1', tag), repository, packages };
writeFileSync(join(HERE, `${tag}.json`), JSON.stringify(fixture, null, 2) + '\n');
console.log(`recorded ${tag}: ${packages.length} packages`);
