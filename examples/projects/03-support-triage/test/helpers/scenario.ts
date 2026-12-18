import { buildWorld, type Truth, type World } from '../../gym/world.ts';
import type { Desk } from './desk.ts';

/**
 * What a perfect triage agent would answer, built from the world's independent
 * labels. Lets the integration tests isolate the deterministic code from
 * model quality (model quality is measured separately, in eval/).
 */
export function labelled(world: World, ids: string[]) {
    return ids.map((id) => {
        const m = world.messages.find((x) => x.id === id)!;
        const t = world.truth[id]!;
        return {
            messageId: id,
            category: t.category,
            priority: t.priority,
            confidence: 0.9,
            followUpMeeting: t.followUpMeeting,
            intent: `${t.category} from ${m.from}`,
            evidence: [m.subject],
        };
    });
}

export function idOf(world: World, pick: (t: Truth, subject: string) => boolean): string {
    const m = world.messages.find(
        (x) => !world.truth[x.id]!.duplicateOf && pick(world.truth[x.id]!, x.subject),
    );
    if (!m) throw new Error('no such message in the world');
    return m.id;
}

export const op = (messageId: string): string => `op_${messageId}`;

/** sync + triage with the labelled classifications; returns the pending ids. */
export async function syncAndTriage(desk: Desk, world: World, opts: { pageSize?: number } = {}) {
    const sync = await desk.post('/v1/inbox/sync', { pageSize: opts.pageSize ?? 100 });
    if (sync.status !== 200) throw new Error(`sync failed: ${JSON.stringify(sync.body)}`);
    const ids = (sync.body.pending as { messageId: string }[]).map((p) => p.messageId);
    const triage = await desk.post('/v1/triage', {
        source: 'llm:test-labels',
        classifications: labelled(world, ids),
    });
    return { sync: sync.body, triage: triage.body, ids };
}

export function testWorld(seed = 11, extra: Parameters<typeof buildWorld>[0] = {}): World {
    return buildWorld({ seed, padding: 6, ...extra });
}
