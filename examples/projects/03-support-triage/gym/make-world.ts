// Writes a synthetic world for the scripted Gym model, and its labels.
//
//   node gym/make-world.ts --seed 7 --out .tmp/world.json [--padding 20] [--no-duplicate] [--empty]

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { buildWorld } from './world.ts';

const { values } = parseArgs({
    options: {
        seed: { type: 'string', default: '1' },
        out: { type: 'string', default: '.tmp/world.json' },
        padding: { type: 'string' },
        'no-duplicate': { type: 'boolean', default: false },
        empty: { type: 'boolean', default: false },
    },
});

const world = buildWorld({
    seed: Number(values.seed),
    padding: values.padding === undefined ? undefined : Number(values.padding),
    duplicate: !values['no-duplicate'],
    empty: values.empty,
});
mkdirSync(dirname(values.out!), { recursive: true });
writeFileSync(values.out!, JSON.stringify(world, null, 2));
console.log(
    `${values.out}: ${world.messages.length} messages, ${world.events.length} events, week of ${world.week.monday}`,
);
