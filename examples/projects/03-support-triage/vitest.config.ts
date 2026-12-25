import { defineConfig } from 'vitest/config';

// This project's own suite. From the repository root:
//   npx vitest run -c examples/projects/03-support-triage/vitest.config.ts
// The Gym end-to-end tests need `zen` on PATH and are skipped without it
// (set DESK_E2E=1 to require them).
export default defineConfig({
    test: {
        root: import.meta.dirname,
        environment: 'node',
        include: ['test/**/*.test.ts'],
        testTimeout: 30_000,
        hookTimeout: 120_000,
        // Gym e2e tests share ports and a world; run files one at a time.
        fileParallelism: false,
    },
});
