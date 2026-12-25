// Gym handler for `POST /users/{userId}/messages/send` (mail.yaml, sendMessage).
// A send is a write: the sent message is stored and visible to later reads.
export default async function handle(req: any, ctx: any) {
    const body = req.body ?? {};
    const owner = await ctx.owner();
    const id = ctx.newId('^[0-9a-f]{16}$');
    const message = {
        id,
        threadId: body.threadId && /^[0-9a-f]{16}$/.test(body.threadId) ? body.threadId : id,
        labelIds: ['SENT'],
        snippet: String(body.body ?? '').slice(0, 200),
        internalDate: String(Date.now()),
        from: owner.displayName ? `${owner.displayName} <${owner.email}>` : owner.email,
        to: Array.isArray(body.to) ? body.to : [],
        ...(Array.isArray(body.cc) ? { cc: body.cc } : {}),
        subject: String(body.subject ?? ''),
        unread: false,
    };
    ctx.db.collection('Message').put(id, message);
    return message;
}
