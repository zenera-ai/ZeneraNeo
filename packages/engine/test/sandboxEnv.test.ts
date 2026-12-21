/**
 * ZEN_SANDBOX_ENV: the host platform's variables in every sandbox, `{host}` resolved per network.
 *
 * Covers: podman bridge gets the gateway name, host networking and shared-network factories get
 * loopback, `network: none` and strict sandboxes get nothing, the platform value wins over a
 * name the config forwards, and a malformed value is refused; a run's proxy user goes into the
 * proxy URLs its commands get.
 */
import { parseConfig, type PodmanSandbox, type SandboxOptions } from '@zenera/neo';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    buildSandbox,
    createSessionAt,
    PODMAN_HOST,
    platformSandboxEnv,
    SANDBOX_ENV,
} from '../src/index.ts';

const dirs: string[] = [];
afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PLATFORM = JSON.stringify({
    HTTPS_PROXY: 'http://{host}:3128',
    PGHOST: '{host}',
    NO_PROXY: 'localhost,127.0.0.1',
});

function setup(
    sandbox: string,
    newSandbox?: (options: SandboxOptions) => never,
    proxyUser?: string,
) {
    const root = mkdtempSync(join(tmpdir(), 'zen-sandbox-env-'));
    dirs.push(root);
    return buildSandbox({
        config: parseConfig(`sandbox:\n  ${sandbox}\nagents:\n  - name: solo\n`, 'agents.yaml'),
        session: createSessionAt(join(root, 'session'), join(root, 'ws')),
        workspace: join(root, 'ws'),
        root,
        env: [],
        zenRuntime: null,
        newSandbox,
        ...(proxyUser ? { proxyUser } : {}),
    });
}

describe('ZEN_SANDBOX_ENV', () => {
    it("puts a run's proxy user in its commands' proxy URLs, over the container's", () => {
        vi.stubEnv(SANDBOX_ENV, PLATFORM);
        const spec = (setup('persist: false', undefined, 'chat-1:sig_1').sandbox as PodmanSandbox)
            .spec;
        expect(spec.env.HTTPS_PROXY).toBe(`http://${PODMAN_HOST}:3128`);
        expect(spec.execEnv.HTTPS_PROXY).toBe(`http://chat-1:sig_1@${PODMAN_HOST}:3128`);
        expect(spec.execEnv.PGHOST).toBeUndefined();
        expect(spec.execEnv.NO_PROXY).toBeUndefined();
        const plain = (setup('persist: false', undefined, 'bad user@x').sandbox as PodmanSandbox)
            .spec;
        expect(plain.execEnv.HTTPS_PROXY).toBeUndefined();
    });

    it('reaches this machine through the podman gateway from a bridge container', () => {
        vi.stubEnv(SANDBOX_ENV, PLATFORM);
        const env = (setup('persist: false').sandbox as PodmanSandbox).spec.env;
        expect(env.HTTPS_PROXY).toBe(`http://${PODMAN_HOST}:3128`);
        expect(env.PGHOST).toBe(PODMAN_HOST);
        expect(env.NO_PROXY).toBe('localhost,127.0.0.1');
    });

    it('uses loopback with host networking or a factory that shares the host network', () => {
        vi.stubEnv(SANDBOX_ENV, PLATFORM);
        expect((setup('network: host').sandbox as PodmanSandbox).spec.env.PGHOST).toBe('127.0.0.1');
        let seen: SandboxOptions | undefined;
        expect(() =>
            setup('persist: false', (options) => {
                seen = options;
                throw new Error('captured');
            }),
        ).toThrow('captured');
        expect(seen?.env?.HTTPS_PROXY).toBe('http://127.0.0.1:3128');
    });

    it('gives a sandbox without a network nothing', () => {
        vi.stubEnv(SANDBOX_ENV, PLATFORM);
        expect((setup('network: none').sandbox as PodmanSandbox).spec.env.PGHOST).toBeUndefined();
        expect(platformSandboxEnv({ hardening: 'strict' }, true)).toEqual({});
    });

    it('wins over the same name forwarded by the config', () => {
        vi.stubEnv(SANDBOX_ENV, PLATFORM);
        vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:3128');
        const box = setup('env: [HTTPS_PROXY]').sandbox as PodmanSandbox;
        expect(box.spec.env.HTTPS_PROXY).toBe(`http://${PODMAN_HOST}:3128`);
        expect(box.spec.secrets).not.toContain('HTTPS_PROXY');
    });

    it('refuses a value that is not an object of strings, and skips host-only names', () => {
        expect(() => platformSandboxEnv({}, true, { [SANDBOX_ENV]: 'nope' })).toThrow(/not JSON/);
        expect(() => platformSandboxEnv({}, true, { [SANDBOX_ENV]: '[]' })).toThrow(/object/);
        expect(() => platformSandboxEnv({}, true, { [SANDBOX_ENV]: '{"A":1}' })).toThrow(/string/);
        expect(
            platformSandboxEnv({}, false, { [SANDBOX_ENV]: '{"ZEN_USER_ID":"x","A":"{host}"}' }),
        ).toEqual({ A: '127.0.0.1' });
    });
});
