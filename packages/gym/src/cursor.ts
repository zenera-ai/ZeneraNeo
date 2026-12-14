/** Buffer's decoder tolerates junk and truncated padding. Require a canonical encoding. */
export function decodeCursor(token: string): Record<string, unknown> | undefined {
    if (token.length > 8192) return undefined;
    const bytes = Buffer.from(token, 'base64url');
    const canonical = bytes.toString('base64');
    if (
        token !== canonical &&
        token !== canonical.replace(/=+$/, '') &&
        token !== bytes.toString('base64url') &&
        token !== canonical.replaceAll('+', '-').replaceAll('/', '_')
    )
        return undefined;
    try {
        const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
    } catch {
        return undefined;
    }
}
