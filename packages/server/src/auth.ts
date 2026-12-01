// Who may call the server, and as whom: a JWT in `Authorization: Bearer …`, signed per request by
// the host (zenera-app) with its EdDSA key. The server holds only the public key, so neither it
// nor a sandboxed command that reaches its port can make one.
//   verifyCaller   - the verified claims of a request, or an HttpError (401, 403, 503)
//   requireCaller  - middleware: every route but /healthz needs a caller; claims in res.locals.caller;
//                    a token acting for someone else than its `sub` (`uid`) only on a shared
//                    app's view route (/api/sessions/:tid/view-as/*)
//   unsignedToken  - a token for an `insecure` server: `zen server token`
//
// Checked, in `jwt` mode: the signature (EdDSA only), issuer, audience, age (at most 2 minutes,
// 30 s of clock skew), `prj` (this project), `req` ("<METHOD> <url>" of this very request).
// In `insecure` mode none of that: the token is only read, and a file GET without one may name
// its user in `?user=` (the standalone chat's images and links). In both, `sub` names the user, and
// `thr`, `role` and `email`, when there, are checked by identity.ts. A shared app's call names two:
// `sub` the owner (whose chat, data and lease) and `uid` the visitor it acts for (views.ts).
import type { NextFunction, Request, Response } from 'express';
import { decodeJwt, importSPKI, jwtVerify, type JWTPayload } from 'jose';
import { settings } from './config.ts';
import { HttpError } from './http.ts';

export interface CallerClaims extends JWTPayload {
    sub: string;
    prj?: string;
    req?: string;
    thr?: string;
    role?: string;
    email?: string;
    name?: string;
    /** IANA time zone (OIDC standard claim) */
    zoneinfo?: string;
    /** avatar URL (OIDC standard claim) */
    picture?: string;
    /** the host's lease generation for this user on this server (userState.ts) */
    gen?: number;
    /**
     * A shared app's visitor: who the call acts for, when not `sub` (whose chat it is). The
     * identity claims (email, name, ...) are then the visitor's. Only on VIEW_AS routes.
     */
    uid?: string;
    /** A shared app's visitors' calls at once (views.ts); the default when unset. */
    calls?: number;
}

/** The only route a token acting for someone else than its `sub` is taken on. */
export const VIEW_AS = /^\/api\/sessions\/[^/]+\/view-as\//;

/** Whether `claims` act for someone else than their `sub` (a shared app's visitor). */
export function actsForOther(claims: Pick<CallerClaims, 'sub' | 'uid'>): boolean {
    return claims.uid !== undefined && claims.uid !== claims.sub;
}

const OPEN = new Set(['/healthz']);

let key: { pem: string; key: ReturnType<typeof importSPKI> } | undefined;

function publicKey(pem: string): ReturnType<typeof importSPKI> {
    if (key?.pem !== pem) key = { pem, key: importSPKI(pem, 'EdDSA') };
    return key.key;
}

function bearer(req: Request): string {
    const header = req.get('authorization') ?? '';
    if (!header.startsWith('Bearer ')) throw new HttpError(401, 'no caller token');
    return header.slice('Bearer '.length).trim();
}

// An <img> or link sends no header, so the standalone chat names its user in the file's URL.
const FILE_ROUTE = /^\/api\/sessions\/[^/]+\/files$/;

/** `insecure` only: a file GET with no token may name its user in `?user=`. */
function fileUser(req: Request): string | undefined {
    if (req.get('authorization') || (req.method !== 'GET' && req.method !== 'HEAD')) return;
    if (!FILE_ROUTE.test(req.path)) return;
    const user = req.query.user;
    return typeof user === 'string' && user.trim() ? user.trim() : undefined;
}

export async function verifyCaller(req: Request): Promise<CallerClaims> {
    const s = settings();
    if (s.auth.mode === 'insecure') {
        const sub = fileUser(req);
        if (sub) return { sub };
    }
    const token = bearer(req);
    let payload: JWTPayload;
    if (s.auth.mode === 'insecure') {
        try {
            payload = decodeJwt(token);
        } catch (err) {
            throw new HttpError(401, `not a token: ${err instanceof Error ? err.message : err}`);
        }
    } else {
        let verifyKey: Awaited<ReturnType<typeof importSPKI>>;
        try {
            verifyKey = await publicKey(s.auth.publicKey);
        } catch (err) {
            throw new HttpError(503, `the server's public key is not an Ed25519 key: ${err}`);
        }
        try {
            ({ payload } = await jwtVerify(token, verifyKey, {
                algorithms: ['EdDSA'],
                issuer: s.auth.issuer,
                audience: s.auth.audience,
                requiredClaims: ['sub', 'iat', 'exp'],
                clockTolerance: 30,
                maxTokenAge: '2m',
            }));
        } catch (err) {
            throw new HttpError(
                401,
                `invalid caller token: ${err instanceof Error ? err.message : err}`,
            );
        }
        if (payload.prj !== s.projectId) {
            throw new HttpError(403, 'the token is for another project');
        }
        // Bound to one request: a token seen in transit is no good for any other.
        if (payload.req !== `${req.method} ${req.originalUrl}`) {
            throw new HttpError(401, 'the token is for another request');
        }
    }
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
        throw new HttpError(401, 'the token names no user (sub)');
    }
    return payload as CallerClaims;
}

export function requireCaller() {
    return async (req: Request, res: Response, next: NextFunction) => {
        if (OPEN.has(req.path)) {
            next();
            return;
        }
        const claims = await verifyCaller(req);
        // A visitor's token never reaches the owner's chat, runs or files: only the app.
        if (actsForOther(claims) && !VIEW_AS.test(req.path)) {
            throw new HttpError(403, 'this token is for a shared app only');
        }
        res.locals.caller = claims;
        next();
    };
}

/** A token an `insecure` server takes: the claims, no signature. */
export function unsignedToken(claims: Record<string, unknown>): string {
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    return `${part({ alg: 'none', typ: 'JWT' })}.${part({ iat: now, ...claims })}.`;
}
