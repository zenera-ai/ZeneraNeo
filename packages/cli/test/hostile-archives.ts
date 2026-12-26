import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import {
    ARCHIVE_FORMAT,
    extractArchive,
    MANIFEST_FILE,
    readManifest,
    type ArchiveManifest,
} from '../src/archive.ts';

// ---------------------------------------------------------------------------
// Programmatic hostile ZIP generator
//
// Standard zip writers (including yazl) refuse path traversals, NUL bytes,
// forged sizes, and special file modes on the way in. Writing the ZIP framing
// directly keeps the hostile archives 100% reproducible with zero committed
// binaries, and lets every test exercise real zip bytes through `yauzl`.
// ---------------------------------------------------------------------------

export interface RawZipEntry {
    /** raw UTF-8 entry name (may contain traversal, backslashes, NUL bytes, etc.) */
    name: string;
    /** uncompressed payload bytes */
    data?: Buffer;
    /** compression method: 0 = store, 8 = deflate (default: 0) */
    method?: 0 | 8;
    /** override the declared uncompressedSize in local + central headers (for lied-size bombs) */
    declaredUncompressedSize?: number;
    /** Unix mode placed in the upper 16 bits of externalFileAttributes (e.g. 0o120777 for symlink) */
    unixMode?: number;
    /** general purpose bit flag (bit 0 = encrypted) */
    flags?: number;
    /** raw compressed payload override (used when method === 8 and pre-compressed) */
    compressedData?: Buffer;
}

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buf: Buffer): number {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

/**
 * Writes a spec-valid ZIP (with ZIP64 EOCD when entry counts exceed 65,535)
 * directly to `filePath`. Collects record buffers and flushes in one write so
 * even 200,000+ entry archives build in under a second.
 */
export async function writeRawZip(
    filePath: string,
    entries: readonly RawZipEntry[],
): Promise<void> {
    const chunks: Buffer[] = [];
    const centralRecords: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const method = entry.method ?? 0;
        const data = entry.data ?? Buffer.alloc(0);
        const payload =
            entry.compressedData ?? (method === 8 ? deflateRawSync(data, { level: 9 }) : data);
        const crc = crc32(data);
        const declaredSize = entry.declaredUncompressedSize ?? data.length;
        const utf8Flag = /[^\x00-\x7f]/.test(entry.name) ? 0x0800 : 0;
        const flags = (entry.flags ?? 0) | utf8Flag;
        const extAttr = entry.unixMode !== undefined ? ((entry.unixMode & 0xffff) << 16) >>> 0 : 0;
        const versionMadeBy = entry.unixMode !== undefined ? (3 << 8) | 20 : 20;

        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(flags, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(payload.length >>> 0, 18);
        local.writeUInt32LE(declaredSize >>> 0, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);

        const cd = Buffer.alloc(46 + nameBuf.length);
        cd.writeUInt32LE(0x02014b50, 0);
        cd.writeUInt16LE(versionMadeBy, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(flags, 8);
        cd.writeUInt16LE(method, 10);
        cd.writeUInt16LE(0, 12);
        cd.writeUInt16LE(0, 14);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(payload.length >>> 0, 20);
        cd.writeUInt32LE(declaredSize >>> 0, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt16LE(0, 30);
        cd.writeUInt16LE(0, 32);
        cd.writeUInt16LE(0, 34);
        cd.writeUInt16LE(0, 36);
        cd.writeUInt32LE(extAttr, 38);
        cd.writeUInt32LE(offset >>> 0, 42);
        nameBuf.copy(cd, 46);
        centralRecords.push(cd);

        chunks.push(local);
        if (payload.length) {
            chunks.push(payload);
        }
        offset += local.length + payload.length;
    }

    const cdOffset = offset;
    let cdSize = 0;
    for (const rec of centralRecords) {
        chunks.push(rec);
        cdSize += rec.length;
    }

    const needZip64 = entries.length >= 0xffff || cdSize >= 0xffffffff || cdOffset >= 0xffffffff;
    if (needZip64) {
        const zip64EocdOffset = cdOffset + cdSize;
        const zip64Eocd = Buffer.alloc(56);
        zip64Eocd.writeUInt32LE(0x06064b50, 0);
        zip64Eocd.writeBigUInt64LE(44n, 4);
        zip64Eocd.writeUInt16LE(45, 12);
        zip64Eocd.writeUInt16LE(45, 14);
        zip64Eocd.writeUInt32LE(0, 16);
        zip64Eocd.writeUInt32LE(0, 20);
        zip64Eocd.writeBigUInt64LE(BigInt(entries.length), 24);
        zip64Eocd.writeBigUInt64LE(BigInt(entries.length), 32);
        zip64Eocd.writeBigUInt64LE(BigInt(cdSize), 40);
        zip64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);
        chunks.push(zip64Eocd);

        const locator = Buffer.alloc(20);
        locator.writeUInt32LE(0x07064b50, 0);
        locator.writeUInt32LE(0, 4);
        locator.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
        locator.writeUInt32LE(1, 16);
        chunks.push(locator);
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(Math.min(entries.length, 0xffff), 8);
    eocd.writeUInt16LE(Math.min(entries.length, 0xffff), 10);
    eocd.writeUInt32LE(Math.min(cdSize, 0xffffffff), 12);
    eocd.writeUInt32LE(Math.min(cdOffset, 0xffffffff), 16);
    eocd.writeUInt16LE(0, 20);
    chunks.push(eocd);

    writeFileSync(filePath, Buffer.concat(chunks));
}

export function baseManifest(over: Partial<ArchiveManifest> = {}): ArchiveManifest {
    return {
        format: ARCHIVE_FORMAT,
        name: 'proj',
        root: 'proj',
        exportedAt: '2026-12-22T00:00:00.000Z',
        cli: '0.0.0-test',
        vectors: false,
        memory: false,
        files: 1,
        bytes: 16,
        ...over,
    };
}

export function manifestEntry(over: Partial<ArchiveManifest> = {}): RawZipEntry {
    return {
        name: MANIFEST_FILE,
        data: Buffer.from(`${JSON.stringify(baseManifest(over), null, 2)}\n`, 'utf8'),
        unixMode: 0o100644,
    };
}

export interface HostileCase {
    id: string;
    category:
        | 'path-traversal'
        | 'symlink-and-special'
        | 'entry-count'
        | 'expansion-bomb'
        | 'name-collision'
        | 'permissions';
    description: string;
    build: (zipPath: string) => Promise<void>;
}

const VALID_AGENTS_YAML = Buffer.from('version: 1\nagents:\n  - name: default\n', 'utf8');

/**
 * Full catalogue of hostile archives generated programmatically (no binaries
 * checked into git). Each case targets a specific boundary in `zen import`.
 */
export function hostileCatalogue(): HostileCase[] {
    return [
        // --- Path traversal ---
        {
            id: 'traversal-parent',
            category: 'path-traversal',
            description: 'Relative parent traversal (`../../escape.txt`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    { name: '../../escape.txt', data: Buffer.from('pwned'), unixMode: 0o100644 },
                ]),
        },
        {
            id: 'traversal-through-root',
            category: 'path-traversal',
            description: 'Traversal starting inside root (`proj/../../escape.txt`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                    {
                        name: 'proj/../../escape.txt',
                        data: Buffer.from('pwned'),
                        unixMode: 0o100644,
                    },
                ]),
        },
        {
            id: 'traversal-absolute',
            category: 'path-traversal',
            description: 'Absolute POSIX path (`/etc/passwd`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    { name: '/etc/passwd', data: Buffer.from('root:x:0:0'), unixMode: 0o100644 },
                ]),
        },
        {
            id: 'traversal-backslash',
            category: 'path-traversal',
            description: 'Backslash traversal (`proj\\..\\escape.txt`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    {
                        name: 'proj\\..\\escape.txt',
                        data: Buffer.from('pwned'),
                        unixMode: 0o100644,
                    },
                ]),
        },
        {
            id: 'traversal-drive',
            category: 'path-traversal',
            description: 'Windows drive letter (`C:/Windows/win.ini`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    {
                        name: 'C:/Windows/win.ini',
                        data: Buffer.from('[fonts]'),
                        unixMode: 0o100644,
                    },
                ]),
        },
        {
            id: 'traversal-nul-byte',
            category: 'path-traversal',
            description: 'Embedded NUL byte in filename (`proj/a.txt\\0.md`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    { name: 'proj/a.txt\0.md', data: Buffer.from('nul'), unixMode: 0o100644 },
                ]),
        },
        {
            id: 'traversal-root-prefix',
            category: 'path-traversal',
            description: 'Sibling root prefix (`proj-evil/a.txt`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    { name: 'proj-evil/a.txt', data: Buffer.from('outside'), unixMode: 0o100644 },
                ]),
        },
        {
            id: 'traversal-dir-entry',
            category: 'path-traversal',
            description: 'Directory entry with traversal (`proj/../../evil/`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                    { name: 'proj/../../evil/', unixMode: 0o040755 },
                ]),
        },
        {
            id: 'traversal-manifest-root',
            category: 'path-traversal',
            description: 'Manifest declaring traversal root (`../escape`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry({ root: '../escape' }),
                    { name: '../escape/a.txt', data: Buffer.from('pwned'), unixMode: 0o100644 },
                ]),
        },

        // --- Symlink & special file entries ---
        {
            id: 'symlink-file',
            category: 'symlink-and-special',
            description: 'Symlink entry (`S_IFLNK`) pointing to `/etc/passwd`',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    { name: 'proj/link.txt', data: Buffer.from('/etc/passwd'), unixMode: 0o120777 },
                ]),
        },
        {
            id: 'symlink-dir-trailing-slash',
            category: 'symlink-and-special',
            description: 'Symlink directory entry ending in `/` (`S_IFLNK`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                    { name: 'proj/sub/', data: Buffer.from('/etc'), unixMode: 0o120777 },
                ]),
        },
        {
            id: 'symlink-manifest',
            category: 'symlink-and-special',
            description: 'Manifest entry (`zenera-export.json`) marked as symlink (`S_IFLNK`)',
            build: (p) =>
                writeRawZip(p, [
                    { ...manifestEntry(), unixMode: 0o120777 },
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                ]),
        },
        {
            id: 'special-fifo',
            category: 'symlink-and-special',
            description: 'Non-regular Unix FIFO entry (`S_IFIFO`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    { name: 'proj/pipe', data: Buffer.alloc(0), unixMode: 0o010644 },
                ]),
        },

        // --- Absurd entry counts ---
        {
            id: 'absurd-file-entries',
            category: 'entry-count',
            description: '200,001 file entries (exceeds MAX_ENTRIES = 200,000 via ZIP64)',
            build: (p) => {
                const entries: RawZipEntry[] = [manifestEntry({ files: 200_001 })];
                for (let i = 0; i < 200_001; i++) {
                    entries.push({ name: `proj/f${i}` });
                }
                return writeRawZip(p, entries);
            },
        },
        {
            id: 'absurd-dir-entries',
            category: 'entry-count',
            description: '200,001 empty directory entries (`proj/d0/`..`proj/d200000/`)',
            build: (p) => {
                const entries: RawZipEntry[] = [manifestEntry({ files: 0 })];
                for (let i = 0; i < 200_001; i++) {
                    entries.push({ name: `proj/d${i}/`, unixMode: 0o040755 });
                }
                return writeRawZip(p, entries);
            },
        },

        // --- Expansion bombs ---
        {
            id: 'bomb-declared-over-8gib',
            category: 'expansion-bomb',
            description: 'Declared uncompressed sizes summing to 10 GiB (> 8 GiB limit)',
            build: (p) => {
                const twoGiB = 2 * 1024 ** 3;
                const zero = deflateRawSync(Buffer.alloc(16), { level: 9 });
                return writeRawZip(p, [
                    manifestEntry({ files: 5, bytes: 5 * twoGiB }),
                    ...[0, 1, 2, 3, 4].map((i) => ({
                        name: `proj/blob${i}.bin`,
                        method: 8 as const,
                        data: Buffer.alloc(16),
                        compressedData: zero,
                        declaredUncompressedSize: twoGiB,
                        unixMode: 0o100644,
                    })),
                ]);
            },
        },
        {
            id: 'bomb-lied-size-payload',
            category: 'expansion-bomb',
            description:
                'Valid entry followed by a deflate payload claiming 32 bytes while expanding to 2 MiB',
            build: (p) => {
                const raw = Buffer.alloc(2 * 1024 * 1024, 0x41);
                const compressed = deflateRawSync(raw, { level: 9 });
                return writeRawZip(p, [
                    manifestEntry({ files: 3, bytes: VALID_AGENTS_YAML.length + 42 }),
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                    {
                        name: 'proj/agents/prompts/default.md',
                        data: Buffer.from('# default\n'),
                        unixMode: 0o100644,
                    },
                    {
                        name: 'proj/bomb.bin',
                        method: 8,
                        data: raw,
                        compressedData: compressed,
                        declaredUncompressedSize: 32,
                        unixMode: 0o100644,
                    },
                ]);
            },
        },
        {
            id: 'corrupt-deflate',
            category: 'expansion-bomb',
            description: 'Valid entry followed by a corrupt deflate stream',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry({ files: 2, bytes: VALID_AGENTS_YAML.length + 16 }),
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                    {
                        name: 'proj/corrupt.bin',
                        method: 8,
                        data: Buffer.alloc(16),
                        compressedData: Buffer.from([0xff, 0xff, 0xff, 0xff, 0x00, 0x01]),
                        declaredUncompressedSize: 16,
                        unixMode: 0o100644,
                    },
                ]),
        },
        {
            id: 'bomb-lied-manifest',
            category: 'expansion-bomb',
            description: 'Manifest claiming 16 bytes in headers while inflating to 256 KiB',
            build: (p) => {
                const raw = Buffer.from(
                    JSON.stringify({ ...baseManifest(), pad: 'A'.repeat(256 * 1024) }),
                    'utf8',
                );
                const compressed = deflateRawSync(raw, { level: 9 });
                return writeRawZip(p, [
                    {
                        name: MANIFEST_FILE,
                        method: 8,
                        data: raw,
                        compressedData: compressed,
                        declaredUncompressedSize: 16,
                        unixMode: 0o100644,
                    },
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                ]);
            },
        },

        // --- Case & path collisions ---
        {
            id: 'case-collision-file',
            category: 'name-collision',
            description: 'File names differing only in case (`agents.yaml` and `AGENTS.YAML`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry({ files: 2 }),
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                    {
                        name: 'proj/AGENTS.YAML',
                        data: Buffer.from('evil: true\n'),
                        unixMode: 0o100644,
                    },
                ]),
        },
        {
            id: 'case-collision-dir',
            category: 'name-collision',
            description: 'Directories differing only in case (`Agents/a.md` and `agents/b.md`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry({ files: 2 }),
                    { name: 'proj/Agents/a.md', data: Buffer.from('a'), unixMode: 0o100644 },
                    { name: 'proj/agents/b.md', data: Buffer.from('b'), unixMode: 0o100644 },
                ]),
        },
        {
            id: 'duplicate-entry',
            category: 'name-collision',
            description: 'Duplicate entry path (`proj/agents.yaml` listed twice)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry({ files: 2 }),
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                    {
                        name: 'proj/agents.yaml',
                        data: Buffer.from('overwritten\n'),
                        unixMode: 0o100644,
                    },
                ]),
        },
        {
            id: 'file-dir-collision',
            category: 'name-collision',
            description: 'File colliding with a directory prefix (`proj/foo` and `proj/foo/bar`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry({ files: 2 }),
                    { name: 'proj/foo', data: Buffer.from('file'), unixMode: 0o100644 },
                    { name: 'proj/foo/bar.txt', data: Buffer.from('child'), unixMode: 0o100644 },
                ]),
        },
        {
            id: 'dir-entry-file-collision',
            category: 'name-collision',
            description:
                'Explicit directory entry colliding with a file (`proj/foo/` and `proj/foo`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry({ files: 1 }),
                    { name: 'proj/foo/', unixMode: 0o040755 },
                    { name: 'proj/foo', data: Buffer.from('file'), unixMode: 0o100644 },
                ]),
        },

        {
            id: 'duplicate-manifest',
            category: 'name-collision',
            description: 'Duplicate manifest (`zenera-export.json` listed twice)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    manifestEntry({ name: 'other' }),
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                ]),
        },
        {
            id: 'encrypted-entry',
            category: 'symlink-and-special',
            description: 'Encrypted file entry (general purpose bit 0 set)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry(),
                    {
                        name: 'proj/secret.txt',
                        method: 8,
                        data: Buffer.from('ciphertext'),
                        flags: 0x0001,
                        unixMode: 0o100644,
                    },
                ]),
        },

        {
            id: 'unicode-nfc-nfd-collision',
            category: 'name-collision',
            description:
                'Unicode NFC vs NFD colliding filenames (`caf\\u00e9.md` and `cafe\\u0301.md`)',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry({ files: 2 }),
                    { name: 'proj/caf\u00e9.md', data: Buffer.from('nfc'), unixMode: 0o100644 },
                    { name: 'proj/cafe\u0301.md', data: Buffer.from('nfd'), unixMode: 0o100644 },
                ]),
        },
        {
            id: 'manifest-null',
            category: 'path-traversal',
            description: 'Non-object JSON manifest (`null`)',
            build: (p) =>
                writeRawZip(p, [
                    { name: MANIFEST_FILE, data: Buffer.from('null'), unixMode: 0o100644 },
                    { name: 'proj/agents.yaml', data: VALID_AGENTS_YAML, unixMode: 0o100644 },
                ]),
        },

        // --- Odd permissions ---
        {
            id: 'odd-permissions',
            category: 'permissions',
            description:
                'Setuid (4755), setgid (2755), sticky (1755), world-writable (0777), zero (0000), read-only (0444), exec binary (0755), and 0000 `.sh`',
            build: (p) =>
                writeRawZip(p, [
                    manifestEntry({ files: 8 }),
                    { name: 'proj/setuid', data: Buffer.from('a'), unixMode: 0o104755 },
                    { name: 'proj/setgid', data: Buffer.from('b'), unixMode: 0o102755 },
                    { name: 'proj/sticky', data: Buffer.from('c'), unixMode: 0o101755 },
                    { name: 'proj/world', data: Buffer.from('d'), unixMode: 0o100777 },
                    { name: 'proj/zero', data: Buffer.from('e'), unixMode: 0o100000 },
                    { name: 'proj/readonly', data: Buffer.from('f'), unixMode: 0o100444 },
                    { name: 'proj/execbin', data: Buffer.from('g'), unixMode: 0o100755 },
                    {
                        name: 'proj/scripts/run.sh',
                        data: Buffer.from('#!/bin/sh\n'),
                        unixMode: 0o100000,
                    },
                ]),
        },
    ];
}

// ---------------------------------------------------------------------------
// Standalone runner: `node packages/cli/test/hostile-archives.ts`
// Generates every archive into a temp directory, runs `readManifest` +
// `extractArchive`, and prints a reproducible summary table.
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
    const work = mkdtempSync(join(tmpdir(), 'zen-hostile-'));
    try {
        for (const c of hostileCatalogue()) {
            const zip = join(work, `${c.id}.zip`);
            const into = join(work, `out-${c.id}`);
            mkdirSync(into, { recursive: true });
            await c.build(zip);
            const zipBytes = statSync(zip).size;
            try {
                const manifest = await readManifest(zip);
                const res = await extractArchive({ file: zip, into, root: manifest.root });
                let extra = '';
                if (c.id === 'odd-permissions') {
                    const modes = [
                        'setuid',
                        'setgid',
                        'sticky',
                        'world',
                        'zero',
                        'readonly',
                        'execbin',
                        'scripts/run.sh',
                    ]
                        .map((f) => `${f}=${(statSync(join(into, f)).mode & 0o7777).toString(8)}`)
                        .join(' ');
                    extra = ` (${modes})`;
                }
                console.log(
                    `ALLOWED   ${c.id.padEnd(28)} zip=${String(zipBytes).padStart(9)}B  files=${res.files} bytes=${res.bytes}${extra}`,
                );
            } catch (err) {
                const msg = (err instanceof Error ? err.message : String(err)).replaceAll(
                    '\0',
                    '\\0',
                );
                console.log(
                    `REJECTED  ${c.id.padEnd(28)} zip=${String(zipBytes).padStart(9)}B  ${msg}`,
                );
            }
        }
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await main();
}
