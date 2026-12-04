import { describe, expect, it } from 'vitest';
import { runProcess } from '../src/index.ts';

describe('runProcess', () => {
    it('hands over each line of both streams as it arrives, the unterminated last one too', async () => {
        const lines: string[] = [];
        const res = await runProcess(
            'sh',
            ['-c', 'printf "STEP 1/2\\nSTEP 2/2\\r\\n"; printf "warn\\n" >&2; printf "done"'],
            { timeoutMs: 10_000, maxBytes: 4, onLine: (l) => lines.push(l) },
        );
        expect(res.code).toBe(0);
        expect(res.truncated).toBe(true);
        expect(lines.sort()).toEqual(['STEP 1/2', 'STEP 2/2', 'done', 'warn']);
    });
});
