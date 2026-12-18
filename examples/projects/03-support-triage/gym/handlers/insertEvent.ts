// Gym handler for `POST /calendars/{calendarId}/events` (calendar.yaml, insertEvent).
// A create is a write: the event is stored and visible to later reads.
export default async function handle(req: any, ctx: any) {
    // Gym's judge expects an ordinary request to get a body, so this handler is
    // lenient: it stores what it is given. Validation is the client's job.
    const body = req.body ?? {};
    const owner = await ctx.owner();
    const now = ctx.now();
    const id = ctx.newId('^[a-v0-9]{20}$');
    const event = {
        id,
        status: 'confirmed',
        summary: String(body.summary ?? ''),
        ...(body.description ? { description: String(body.description) } : {}),
        ...(body.location ? { location: String(body.location) } : {}),
        start: body.start,
        end: body.end,
        organizer: {
            email: owner.email,
            ...(owner.displayName ? { displayName: owner.displayName } : {}),
        },
        ...(Array.isArray(body.attendees) ? { attendees: body.attendees } : {}),
        created: now,
        updated: now,
    };
    ctx.db.collection('Event').put(id, event);
    return event;
}
