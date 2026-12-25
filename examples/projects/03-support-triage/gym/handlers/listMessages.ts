// Gym handler for `GET /users/{userId}/messages` (mail.yaml, listMessages).
// Mechanics only: content comes from the world through ctx.ensure.
export default async function handle(req: any, ctx: any) {
    const all: any[] = await ctx.ensure('Message', { hint: req.query.q });
    const q = String(req.query.q ?? '')
        .toLowerCase()
        .trim();
    const labels = String(req.query.labelIds ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const hits = all
        .filter((m) => {
            if (labels.length > 0 && !labels.every((l) => (m.labelIds ?? []).includes(l))) {
                return false;
            }
            if (!q) {
                return true;
            }
            const text = `${m.subject} ${m.snippet} ${m.from}`.toLowerCase();
            return q.split(/\s+/).every((word) => {
                if (word === 'is:unread') {
                    return m.unread === true;
                }
                if (word.startsWith('from:')) {
                    return String(m.from).toLowerCase().includes(word.slice(5));
                }
                return text.includes(word);
            });
        })
        .sort((a, b) => Number(b.internalDate) - Number(a.internalDate));
    const page = ctx.page(hits, {
        token: req.query.pageToken,
        size: req.query.maxResults,
        defaultSize: 100,
    });
    return {
        messages: page.items.map((m: any) => ({ id: m.id, threadId: m.threadId })),
        ...(page.nextToken ? { nextPageToken: String(page.nextToken) } : {}),
        resultSizeEstimate: hits.length,
    };
}
