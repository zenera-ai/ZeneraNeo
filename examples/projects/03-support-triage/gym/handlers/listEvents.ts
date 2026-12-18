// Gym handler for `GET /calendars/{calendarId}/events` (calendar.yaml, listEvents).
export default async function handle(req: any, ctx: any) {
    const all: any[] = await ctx.ensure('Event', { hint: req.query.q });
    const min = req.query.timeMin ? Date.parse(req.query.timeMin) : -Infinity;
    const max = req.query.timeMax ? Date.parse(req.query.timeMax) : Infinity;
    const q = String(req.query.q ?? '')
        .toLowerCase()
        .trim();
    const hits = all.filter((e) => {
        const start = Date.parse(e.start?.dateTime);
        const end = Date.parse(e.end?.dateTime);
        if (!(end > min && start < max)) {
            return false;
        }
        if (!q) {
            return true;
        }
        const text = [
            e.summary,
            e.description,
            e.location,
            ...(e.attendees ?? []).map((a: any) => a.email),
        ]
            .join(' ')
            .toLowerCase();
        return text.includes(q);
    });
    if (req.query.orderBy === 'updated') {
        hits.sort((a, b) => Date.parse(a.updated) - Date.parse(b.updated));
    } else {
        hits.sort((a, b) => Date.parse(a.start.dateTime) - Date.parse(b.start.dateTime));
    }
    const owner = await ctx.owner();
    const page = ctx.page(hits, {
        token: req.query.pageToken,
        size: req.query.maxResults,
        defaultSize: 250,
    });
    return {
        items: page.items,
        ...(page.nextToken ? { nextPageToken: String(page.nextToken) } : {}),
        timeZone: owner.timeZone ?? 'UTC',
    };
}
