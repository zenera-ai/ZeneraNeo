// Gym handler for `GET /users/{userId}/messages/{id}` (mail.yaml, getMessage).
export default async function handle(req: any, ctx: any) {
    return await ctx.lookup('Message', req.pathParams.id);
}
