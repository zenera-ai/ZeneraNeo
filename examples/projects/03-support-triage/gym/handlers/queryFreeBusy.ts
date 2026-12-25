// Gym handler for `POST /freeBusy` (calendar.yaml, queryFreeBusy).
// Busy intervals come from the same Event records listEvents serves.
export default async function handle(req: any, ctx: any) {
    const body = req.body ?? {};
    const min = Date.parse(body.timeMin);
    const max = Date.parse(body.timeMax);
    const owner = await ctx.owner();
    const events: any[] = await ctx.ensure('Event', {});
    const calendars: Record<string, { busy: { start: string; end: string }[] }> = {};
    for (const item of body.items ?? []) {
        const who = String(item.id);
        const self = who === 'primary' || who === owner.email;
        const busy = events
            .filter((e) => e.status !== 'cancelled')
            .filter(
                (e) =>
                    self ||
                    e.organizer?.email === who ||
                    (e.attendees ?? []).some(
                        (a: any) => a.email === who && a.responseStatus !== 'declined',
                    ),
            )
            .filter((e) => Date.parse(e.end.dateTime) > min && Date.parse(e.start.dateTime) < max)
            .map((e) => ({ start: e.start.dateTime, end: e.end.dateTime }))
            .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
        calendars[who] = { busy };
    }
    return { timeMin: body.timeMin, timeMax: body.timeMax, calendars };
}
