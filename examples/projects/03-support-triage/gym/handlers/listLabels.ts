// Gym handler for `GET /users/{userId}/labels` (mail.yaml, listLabels).
export default async function handle(_req: any, ctx: any) {
    const labels = await ctx.ensure('Label', {});
    return { labels };
}
