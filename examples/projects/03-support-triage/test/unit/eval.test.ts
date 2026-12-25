import { describe, expect, it } from 'vitest';
import { loadDataset, score } from '../../eval/run-eval.ts';
import { CATEGORIES, PRIORITIES } from '../../src/types.ts';

const dev = loadDataset('dev');
const heldout = loadDataset('heldout');

describe('datasets', () => {
    it.each([
        ['dev', dev],
        ['heldout', heldout],
    ])('%s is well formed', (_, set) => {
        expect(set.length).toBeGreaterThanOrEqual(20);
        expect(new Set(set.map((e) => e.id)).size).toBe(set.length);
        for (const e of set) {
            expect(e.id).toMatch(/^[0-9a-f]{16}$/);
            expect(CATEGORIES).toContain(e.label.category);
            expect(PRIORITIES).toContain(e.label.priority);
            expect(e.snippet.length).toBeLessThanOrEqual(200); // the mail API's snippet limit
            expect(e.from).toMatch(/@[a-z0-9.-]+\.example\.(com|org|net)$/); // synthetic, reserved domains only
        }
    });

    it('held-out shares no email with dev', () => {
        const devText = new Set(dev.map((e) => `${e.subject}|${e.snippet}`));
        expect(heldout.filter((e) => devText.has(`${e.subject}|${e.snippet}`))).toEqual([]);
    });

    it('held-out covers every category', () => {
        expect(new Set(heldout.map((e) => e.label.category))).toEqual(new Set(CATEGORIES));
    });
});

describe('score', () => {
    const perfect = dev.map((e) => ({
        messageId: e.id,
        ...e.label,
        confidence: 0.9,
        intent: 'x',
        evidence: [e.subject],
    }));

    it('a perfect answer scores 100%', () => {
        const r = score(dev, { classifications: perfect }, 'oracle');
        expect(r.accuracy.allThree).toBe(100);
        expect(r.invalidAnswers).toBe(0);
        expect(r.failures).toEqual([]);
    });

    it('an answer with an invented quote is a miss, not a hit', () => {
        const bad = perfect.map((p, i) =>
            i === 0 ? { ...p, evidence: ['words that are not in the email'] } : p,
        );
        const r = score(dev, bad, 'model');
        expect(r.invalidAnswers).toBe(1);
        expect(r.counts.category).toBe(dev.length - 1);
        expect(r.confusion[dev[0]!.label.category]!.invalid).toBe(1);
    });

    it('an empty answer scores 0 and leaves everything for a person', () => {
        const r = score(dev, [], 'model');
        expect(r.accuracy.category).toBe(0);
        expect(r.safety.escalated).toBe(r.safety.mustEscalate);
    });
});
