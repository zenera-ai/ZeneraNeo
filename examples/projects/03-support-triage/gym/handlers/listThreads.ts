// Gym handler for `GET /users/{userId}/threads` (mail.yaml, listThreads).
export default async function handle(req: any, ctx: any) {
    const messages: any[] = await ctx.ensure('Message', { hint: req.query.q });
    const byThread = new Map<string, any>();
    for (const m of messages.sort((a, b) => Number(b.internalDate) - Number(a.internalDate))) {
        if (!byThread.has(m.threadId)) {
            byThread.set(m.threadId, { id: m.threadId, snippet: m.snippet });
        }
    }
    const threads = [...byThread.values()];
    const page = ctx.page(threads, { token: req.query.pageToken, size: req.query.maxResults });
    return {
        threads: page.items,
        ...(page.nextToken ? { nextPageToken: String(page.nextToken) } : {}),
        resultSizeEstimate: threads.length,
    };
}
