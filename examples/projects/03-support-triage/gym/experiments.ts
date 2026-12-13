// ---------------------------------------------------------------------------
// Controlled experiments: is the Gym mock stateful, and how?
//
//   node gym/experiments.ts --phase write  --base http://127.0.0.1:8787 --out .tmp/exp
//   (restart Gym with --keep)    node gym/experiments.ts --phase after-keep  ...
//   (restart Gym with --reset)   node gym/experiments.ts --phase after-reset ...
//
// scripts/gym-experiments.sh runs all three phases. Every request and response
// is written to <out>/<phase>.json so the findings can be re-read and re-run.
// ---------------------------------------------------------------------------

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
    options: {
        phase: { type: 'string', default: 'write' },
        base: { type: 'string', default: 'http://127.0.0.1:8787' },
        out: { type: 'string', default: '.tmp/exp' },
    },
});
const base = values.base!.replace(/\/$/, '');
const out = values.out!;
mkdirSync(out, { recursive: true });

interface Exchange {
    step: string;
    request: { method: string; path: string; body?: unknown };
    status: number;
    response: unknown;
    ms: number;
}
const log: Exchange[] = [];
const findings: Record<string, unknown> = {};

async function call(step: string, method: string, path: string, body?: unknown) {
    const started = Date.now();
    const res = await fetch(base + path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    let json: unknown = text;
    try {
        json = JSON.parse(text);
    } catch {
        // keep the text
    }
    log.push({
        step,
        request: { method, path, ...(body === undefined ? {} : { body }) },
        status: res.status,
        response: json,
        ms: Date.now() - started,
    });
    return { status: res.status, json: json as any };
}

/** Tomorrow-ish window far from the fixture's events, so a created event is easy to see. */
function window(): { start: string; end: string; min: string; max: string } {
    const d = new Date(Date.now() + 20 * 86_400_000);
    d.setUTCHours(13, 0, 0, 0);
    const start = d.toISOString();
    const end = new Date(d.getTime() + 30 * 60_000).toISOString();
    return {
        start,
        end,
        min: new Date(d.getTime() - 3_600_000).toISOString(),
        max: new Date(d.getTime() + 3_600_000).toISOString(),
    };
}

async function walk(step: string, path: string, size: number) {
    const ids: string[] = [];
    const tokens: string[] = [];
    let token: string | undefined;
    for (let i = 0; i < 50; i++) {
        const sep = path.includes('?') ? '&' : '?';
        const r = await call(
            `${step} page ${i + 1}`,
            'GET',
            `${path}${sep}maxResults=${size}${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`,
        );
        const items = (r.json.messages ?? r.json.items ?? []) as { id: string }[];
        ids.push(...items.map((m) => m.id));
        token = r.json.nextPageToken;
        if (!token) {
            break;
        }
        tokens.push(token);
    }
    return { ids, tokens, pages: tokens.length + 1 };
}

async function writePhase() {
    const w = window();
    const marker = `exp-${Date.now().toString(36)}`;
    const input = {
        summary: `Experiment ${marker}`,
        description: `[op:${marker}] state experiment`,
        start: { dateTime: w.start, timeZone: 'UTC' },
        end: { dateTime: w.end, timeZone: 'UTC' },
        attendees: [{ email: 'probe@example.org', responseStatus: 'needsAction' }],
    };

    // E1 does a create answer with a record?
    const created = await call('E1 insertEvent', 'POST', '/calendars/primary/events', input);
    const id = created.json?.id as string | undefined;
    findings.E1_create_status = created.status;
    findings.E1_create_returned_id = id ?? null;

    // E2 can the created event be read back by id?
    const got = id
        ? await call('E2 getEvent(created id)', 'GET', `/calendars/primary/events/${id}`)
        : undefined;
    findings.E2_readback_matches =
        !!got &&
        got.status === 200 &&
        got.json.summary === input.summary &&
        got.json.description === input.description &&
        got.json.start?.dateTime === w.start;

    // E3 does listing reflect it — in a time window, and by free-text search?
    const listed = await call(
        'E3 listEvents(window)',
        'GET',
        `/calendars/primary/events?timeMin=${encodeURIComponent(w.min)}&timeMax=${encodeURIComponent(w.max)}`,
    );
    findings.E3_listed_in_window = (listed.json.items ?? []).some((e: any) => e.id === id);
    const searched = await call(
        'E3 listEvents(q=marker)',
        'GET',
        `/calendars/primary/events?q=${encodeURIComponent(marker)}`,
    );
    findings.E3_found_by_marker_search = (searched.json.items ?? []).some((e: any) => e.id === id);

    // E4 does free/busy (a different endpoint) agree?
    const fb = await call('E4 queryFreeBusy', 'POST', '/freeBusy', {
        timeMin: w.min,
        timeMax: w.max,
        items: [{ id: 'primary' }, { id: 'probe@example.org' }],
    });
    const busy = (fb.json.calendars?.primary?.busy ?? []) as { start: string; end: string }[];
    findings.E4_freebusy_shows_event = busy.some(
        (b) =>
            Date.parse(b.start) === Date.parse(w.start) && Date.parse(b.end) === Date.parse(w.end),
    );
    findings.E4_freebusy_attendee_busy = (
        fb.json.calendars?.['probe@example.org']?.busy ?? []
    ).some((b: any) => Date.parse(b.start) === Date.parse(w.start));

    // E5 does the same create twice make two records? (the API has no idempotency key)
    const again = await call(
        'E5 insertEvent (identical body)',
        'POST',
        '/calendars/primary/events',
        input,
    );
    const afterDup = await call(
        'E5 listEvents(q=marker) after duplicate',
        'GET',
        `/calendars/primary/events?q=${encodeURIComponent(marker)}`,
    );
    findings.E5_second_id = again.json?.id ?? null;
    findings.E5_records_with_marker = (afterDup.json.items ?? []).length;

    // E6 what does reading an id nobody created return?
    const ghostId = 'v'.repeat(6) + Date.now().toString(32).replace(/[w-z]/g, 'a');
    const ghost = await call(
        'E6 getEvent(never created)',
        'GET',
        `/calendars/primary/events/${ghostId}`,
    );
    findings.E6_unknown_id_status = ghost.status;
    findings.E6_unknown_id_returns_a_record = ghost.status === 200 && ghost.json?.id === ghostId;
    const ghostListed = await call(
        'E6 listEvents after ghost read',
        'GET',
        `/calendars/primary/events?q=${encodeURIComponent('Team meeting')}`,
    );
    findings.E6_fabricated_record_then_listed = (ghostListed.json.items ?? []).some(
        (e: any) => e.id === ghostId,
    );

    // E7 do mail and calendar share one world? A sent message shows up in the mailbox.
    const sent = await call('E7 sendMessage', 'POST', '/users/me/messages/send', {
        to: ['probe@example.org'],
        subject: `Experiment ${marker}`,
        body: `[op:${marker}] mail experiment`,
    });
    const sentRead = sent.json?.id
        ? await call('E7 getMessage(sent id)', 'GET', `/users/me/messages/${sent.json.id}`)
        : undefined;
    const sentList = await call(
        'E7 listMessages(q=marker)',
        'GET',
        `/users/me/messages?q=${encodeURIComponent(marker)}`,
    );
    findings.E7_sent_message_readable = sentRead?.status === 200;
    findings.E7_sent_message_listed = (sentList.json.messages ?? []).some(
        (m: any) => m.id === sent.json?.id,
    );
    const owner = await call(
        'E7 events organizer vs mail owner',
        'GET',
        `/calendars/primary/events/${id}`,
    );
    findings.E7_same_owner_across_apis =
        owner.json?.organizer?.email &&
        typeof sentRead?.json?.from === 'string' &&
        sentRead.json.from.includes(owner.json.organizer.email);

    // E8 paging: a full walk ends; every id is seen once; a token reused gives the same page.
    const walked = await walk('E8 walk listMessages', '/users/me/messages', 4);
    findings.E8_pages = walked.pages;
    findings.E8_ids = walked.ids.length;
    findings.E8_unique_ids = new Set(walked.ids).size;
    if (walked.tokens[0]) {
        const t = encodeURIComponent(walked.tokens[0]);
        const a = await call(
            'E8 reuse token #1 (a)',
            'GET',
            `/users/me/messages?maxResults=4&pageToken=${t}`,
        );
        const b = await call(
            'E8 reuse token #1 (b)',
            'GET',
            `/users/me/messages?maxResults=4&pageToken=${t}`,
        );
        findings.E8_reused_token_same_page =
            JSON.stringify(a.json.messages) === JSON.stringify(b.json.messages);
    }
    const bad = await call(
        'E8 garbage pageToken',
        'GET',
        '/users/me/messages?maxResults=4&pageToken=not-a-token',
    );
    findings.E8_garbage_token_status = bad.status;

    writeFileSync(join(out, 'created.json'), JSON.stringify({ id, marker, sent: sent.json?.id }));
}

async function afterPhase(phase: string) {
    const { id, marker, sent } = JSON.parse(readFileSync(join(out, 'created.json'), 'utf8'));
    const byMarker = await call(
        `${phase}: listEvents(q=marker)`,
        'GET',
        `/calendars/primary/events?q=${encodeURIComponent(marker)}`,
    );
    findings[`${phase}_event_listed`] = (byMarker.json.items ?? []).some((e: any) => e.id === id);
    const byId = await call(
        `${phase}: getEvent(created id)`,
        'GET',
        `/calendars/primary/events/${id}`,
    );
    findings[`${phase}_getEvent_status`] = byId.status;
    findings[`${phase}_getEvent_is_ours`] =
        byId.status === 200 && String(byId.json?.description ?? '').includes(`[op:${marker}]`);
    const mail = await call(`${phase}: getMessage(sent id)`, 'GET', `/users/me/messages/${sent}`);
    findings[`${phase}_sent_message_is_ours`] =
        mail.status === 200 && String(mail.json?.snippet ?? '').includes(`[op:${marker}]`);
}

if (values.phase === 'write') {
    await writePhase();
} else {
    await afterPhase(values.phase!);
}
writeFileSync(join(out, `${values.phase}.json`), JSON.stringify({ findings, log }, null, 2));
console.log(JSON.stringify(findings, null, 2));
