// ---------------------------------------------------------------------------
// Regression tests: one per defect found while building and validating this
// project. Each names the defect; docs/INCIDENTS.md has the analysis.
// ---------------------------------------------------------------------------

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { builderReply, operationOf } from '../../gym/scripted-model.ts';
import { PROJECT } from '../../src/runtime.ts';
import { rulesClassify, validateClassification } from '../../src/triage.ts';
import { startDesk, type Desk } from '../helpers/desk.ts';
import { startFake, type Fake } from '../helpers/fake-apis.ts';
import { idOf, op, syncAndTriage, testWorld } from '../helpers/scenario.ts';

let fake: Fake | undefined;
let desk: Desk | undefined;
afterEach(async () => {
    await desk?.close();
    await fake?.close();
    desk = fake = undefined;
});

describe('regressions', () => {
    it('R1 rules evidence never spans subject and text (it failed its own quote check)', () => {
        const m = {
            id: '00000000000000a1',
            threadId: 'x',
            labelIds: [],
            snippet: 'Could we schedule a meeting on Tuesday at 14:00 for 30 minutes?',
            internalDate: '1780000000000',
            from: 'a@customer.example.org',
            to: [],
            subject: 'Can we book a call?',
        };
        const { source: _, ...c } = rulesClassify(m);
        expect(validateClassification([c], new Map([[m.id, m]]), 'rules').errors).toEqual([]);
    });

    it('R2 the scripted Gym model picks the operation from its own line, not a sibling mentioned in the brief', () => {
        const brief = 'Write the handler.\noperationId: getEvent\nRelated: insertEvent, listEvents';
        expect(operationOf(brief)).toBe('getEvent');
        const reply = builderReply(brief, []);
        expect(reply.call?.name).toBe('test_handler');
        expect(String((reply.call?.args as { source?: string } | undefined)?.source)).toContain(
            'getEvent',
        );
    });

    it('R3 an ambiguous confirmation send is not retried by a second call', async () => {
        const world = testWorld();
        fake = await startFake(world, { sendDelayMs: 1500 });
        desk = await startDesk(fake.url, { timeoutMs: 300 });
        await syncAndTriage(desk, world);
        const id = idOf(world, (t) => t.expect === 'propose');
        await desk.post('/v1/schedule', { operationId: op(id), request: world.truth[id]!.meeting });
        desk.decide(op(id), 'approve');
        expect((await desk.post('/v1/execute', { operationId: op(id) })).body.outcome).toBe(
            'verified',
        );
        expect((await desk.post('/v1/confirm', { operationId: op(id) })).body.outcome).toBe(
            'unknown',
        );
        const again = await desk.post('/v1/confirm', { operationId: op(id) });
        expect(again.body.outcome).toBe('unknown');
        expect(again.body.reason).toContain('not retried');
        await new Promise((r) => setTimeout(r, 1600));
        expect(fake.sent).toHaveLength(1); // the first, slow send did go out — once
    });

    it('R4 every source file is erasable TypeScript, so plain Node can run it (no parameter properties, enums)', () => {
        const files = execFileSync(
            'git',
            ['ls-files', '--others', '--cached', '--exclude-standard', '*.ts'],
            {
                cwd: PROJECT,
                encoding: 'utf8',
            },
        )
            .split('\n')
            .filter(Boolean);
        expect(files.length).toBeGreaterThan(20);
        for (const f of files) {
            expect(
                () => stripTypeScriptTypes(readFileSync(join(PROJECT, f), 'utf8')),
                f,
            ).not.toThrow();
        }
    });
});
