// Gym handler for `GET /calendars/{calendarId}/events/{eventId}` (calendar.yaml, getEvent).
//
// Known: Gym's judge probes this with eventId "ada", which no record may carry
// (Event.id must match ^[a-v0-9]{5,1024}$) and which its id-fitting does not
// rewrite (the path parameter is `eventId`, the property is `id`). No correct
// handler passes, so Gym answers 501 for this operation. See
// docs/GYM-STATE-FINDINGS.md; the verifier does not depend on this endpoint.
export default async function handle(req: any, ctx: any) {
    return await ctx.lookup('Event', req.pathParams.eventId);
}
