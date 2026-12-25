/**
 * Worker file boundary tests for @zenera/server, run by Vitest.
 * fixture creates a contained workspace and a mock broker for prepareInputs and snapshotResult.
 */
import { Workspace } from '@zenera/neo';
import { InMemoryFs } from '@zenera/sandbox';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { prepareInputs, snapshotResult } from '../src/workerFiles.ts';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

function fixture() {
    const id = randomUUID();
    const input = { id, name: 'file.txt', path: `inputs/item/${id}/file.txt` };
    const fs = new InMemoryFs({
        '/workspace/a.txt': 'hello',
        '/assets/b.txt': 'asset',
        [`/workspace/${input.path}`]: 'original',
    });
    const workspace = new Workspace({
        fs,
        root: '/workspace',
        mount: '/workspace',
        mounts: [{ at: '/assets' }],
    });
    const fetch = vi.fn(async (_url: URL, init: RequestInit) =>
        init.method === 'GET'
            ? new Response('different')
            : Response.json({ file_id: randomUUID() }),
    );
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('ZEN_MCP_BROKER_URL', 'http://broker.test');
    const transfer = { workspace, token: 'test-token', signal: new AbortController().signal };
    return { transfer, input, fetch };
}

it('refuses to replace an input and never fetches without a run token', async () => {
    const { transfer, input, fetch } = fixture();
    await expect(prepareInputs({ ...transfer, token: null }, [input])).rejects.toThrow(/token/);
    expect(fetch).not.toHaveBeenCalled();
    await expect(prepareInputs(transfer, [input])).rejects.toThrow(/already exists/);
    expect((await transfer.workspace.read(input.path)).data.toString()).toBe('original');
});

it('does not replace a file created between checking the input and writing it', async () => {
    const { transfer, input } = fixture();
    const { fs } = transfer.workspace;
    const path = `/workspace/${input.path}`;
    await fs.rm(path);
    vi.spyOn(fs, 'mkdirp').mockImplementationOnce(() => fs.writeFile(path, 'concurrent'));
    await expect(prepareInputs(transfer, [input])).rejects.toMatchObject({ code: 'EEXIST' });
    expect((await fs.readFile(path)).toString()).toBe('concurrent');
});

it('snapshots only typed nested leaves and preserves plain strings', async () => {
    const { transfer } = fixture();
    const schema = {
        type: 'object',
        properties: {
            label: { type: 'string' },
            files: { type: 'array', items: { type: 'file' } },
        },
    };
    const value = { label: 'a.txt', files: ['a.txt', '/workspace/a.txt'] };
    const result = await snapshotResult(transfer, schema, { kind: 'result', value });
    if (result.kind !== 'result') throw new Error('unexpected skip');
    expect(result.files).toHaveLength(2);
    expect(result.value).toEqual({
        label: 'a.txt',
        files: result.files!.map(($file) => ({ $file })),
    });
    expect(value.files).toEqual(['a.txt', '/workspace/a.txt']);
});

it('refuses unsafe paths, missing files and limits before uploading', async () => {
    const { transfer, fetch } = fixture();
    for (const path of [
        '../elsewhere',
        '/assets/b.txt',
        'https://example.com/a.txt',
        'missing.txt',
    ]) {
        await expect(
            snapshotResult(transfer, { type: 'file' }, { kind: 'result', value: path }),
        ).rejects.toThrow();
    }
    for (const extra of [{ accept: ['application/json'] }, { maxSize: 4 }]) {
        await expect(
            snapshotResult(
                transfer,
                { type: 'file', ...extra },
                { kind: 'result', value: 'a.txt' },
            ),
        ).rejects.toThrow();
    }
    await expect(
        snapshotResult(
            transfer,
            { type: 'array', items: { type: 'file' } },
            { kind: 'result', value: Array(11).fill('a.txt') },
        ),
    ).rejects.toThrow(/too many/);
    expect(fetch).not.toHaveBeenCalled();
});
