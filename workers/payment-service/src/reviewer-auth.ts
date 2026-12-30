// Only the externally pinned reviewer can authorize a single, exact payout operation.
// No identity registry, ticket recovery grant or reviewer enrollment is accepted here.
import { verifyAuthenticationResponse, type AuthenticationResponseJSON } from '@simplewebauthn/server';
import { cose, decodeClientDataJSON, decodeCredentialPublicKey, isoBase64URL, isoUint8Array } from '@simplewebauthn/server/helpers';
import { createJwtVerifier, identityHash } from '../../relayer/src/jwt';
import type { CardContext } from './card-routes';
import type { Env } from './env';

const TTL = 180_000;
const nonce = () => isoBase64URL.fromBuffer(crypto.getRandomValues(new Uint8Array(32)));
const token = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const hex64 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const digest = async (...parts: unknown[]) =>
    isoUint8Array.toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)))));
const reply = (status: number, value: object = { error: 'review_unavailable' }) =>
    Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

let google: { clientId: string; verify: ReturnType<typeof createJwtVerifier> } | undefined;

function pins(env: Env) {
    const { CARD_PAYOUT_REVIEWER_ID: reviewer, GOOGLE_CLIENT_ID: clientId, PAYOUT_GOOGLE_SUBJECT_HASH: subject,
        PAYOUT_PASSKEY_ID_HASH: idHash, PAYOUT_PASSKEY_PUBLIC_KEY: encoded, PAYOUT_REVIEW_ORIGIN: origin } = env;
    if (!hex64(reviewer) || !hex64(subject) || !clientId || !/^[0-9]+-[A-Za-z0-9_-]{1,128}\.apps\.googleusercontent\.com$/.test(clientId)
        || !hex64(idHash) || !encoded || !/^[A-Za-z0-9_-]{1,512}$/.test(encoded) || !origin) return;
    try {
        const url = new URL(origin);
        if (url.origin !== origin || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost'))) return;
        const publicKey = isoBase64URL.toBuffer(encoded);
        if (isoBase64URL.fromBuffer(publicKey) !== encoded) return;
        const key = decodeCredentialPublicKey(publicKey);
        const { COSEKEYS: field, COSEALG, COSECRV } = cose;
        if (!cose.isCOSEPublicKeyEC2(key) || key.get(field.alg) !== COSEALG.ES256 || key.get(field.crv) !== COSECRV.P256) return;
        const x = key.get(field.x), y = key.get(field.y);
        if (!(x instanceof Uint8Array) || x.length !== 32 || !(y instanceof Uint8Array) || y.length !== 32) return;
        return { reviewer, clientId, subject, idHash, encoded, publicKey, origin, rp: url.hostname };
    } catch { return; }
}

// The caller checks the action schema, pagination, allowed origins and card rail first.
export async function reviewerAuth(request: Request, body: Record<string, unknown>, env: Env,
    context: CardContext, execution?: ExecutionContext): Promise<Response | string> {
    const { db, config, nowMs } = context;
    const market = config.marketContractId;
    const pin = pins(env);
    if (!pin || config.network !== 'testnet' || !market.endsWith('.testnet')) return reply(503);
    if (request.headers.get('Origin') !== pin.origin) return reply(403);
    const { action, after, historyPage, step } = body;
    const fields = Object.keys(body).sort().join(',');
    const start = step === 'challenge';
    if (start ? fields !== 'action,after,historyPage,step' : step !== 'verify'
        || fields !== 'action,after,challenge,credential,historyPage,id_token,step,verifier') return reply(400);
    const challenge = start ? nonce() : body.challenge;
    const verifier = start ? nonce() : body.verifier;
    if (!token(challenge) || !token(verifier)) return reply(401);
    const { reviewer, origin, clientId, subject, idHash, encoded, publicKey, rp } = pin;
    // The request timestamp can predate the body read, JWKS refresh and D1 writes.
    const now = () => Math.max(nowMs, Date.now());
    const hash = await digest('youtick.payout.review.v2', config.network, market, new URL(request.url).origin,
        context.provider.name, origin, reviewer, clientId, subject, idHash, encoded, action, after, historyPage, challenge, verifier);
    let expires: number;
    try {
        if (start) {
            await db.batch([
                db.prepare('DELETE FROM payout_proofs WHERE digest IN (SELECT digest FROM payout_proofs WHERE expires_at_ms<=? LIMIT 128)').bind(nowMs),
                db.prepare('INSERT INTO payout_proofs (digest, expires_at_ms) VALUES (?, ?)').bind(hash, nowMs + TTL),
            ]);
            return reply(200, { challenge, verifier, market });
        }
        // Consume before any asynchronous credential checks, including unsuccessful ones.
        const row = await db.prepare('DELETE FROM payout_proofs WHERE digest=? AND expires_at_ms>? RETURNING expires_at_ms')
            .bind(hash, now()).first<{ expires_at_ms: number }>();
        if (!row || !Number.isSafeInteger(row.expires_at_ms) || row.expires_at_ms > nowMs + TTL) return reply(401);
        expires = row.expires_at_ms;
    } catch { return reply(503); }

    let count: number;
    try {
        if (google?.clientId !== clientId) {
            google = { clientId, verify: createJwtVerifier({ issuer: 'https://accounts.google.com', clientId,
                fetch: (_url, options) => fetch('https://www.googleapis.com/oauth2/v3/certs', { ...options, redirect: 'manual' }) }) };
        }
        const identity = await google.verify(body.id_token, { context: execution });
        if (identity.nonce !== challenge || identity.fatxn || !identity.iat || !Number.isSafeInteger(identity.iat)
            || identity.iat * 1000 < expires - TTL - 5000 || identity.iat >= identity.exp) return reply(401);
        if (await identityHash(identity) !== subject) return reply(403);

        const response = body.credential as AuthenticationResponseJSON;
        // Reuse the hash format of the original, separately verified registration.
        // A subsequent account recovery or link must never change this pin.
        const id = response?.id;
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,1364}$/.test(id) || response.rawId !== id
            || isoBase64URL.fromBuffer(isoBase64URL.toBuffer(id)) !== id || await digest('passkey', id) !== idHash) return reply(401);
        const data = decodeClientDataJSON(response.response.clientDataJSON);
        if (data.crossOrigin || data.topOrigin !== undefined) return reply(401);
        const result = await verifyAuthenticationResponse({ response, expectedChallenge: challenge, expectedOrigin: origin,
            expectedRPID: rp, requireUserVerification: true, credential: { id, publicKey, counter: 0 } });
        expires = Math.min(expires, identity.exp * 1000);
        if (!result.verified || !result.authenticationInfo.userVerified || now() >= expires) return reply(401);
        count = result.authenticationInfo.newCounter;
    } catch (error) {
        // JWT and WebAuthn errors may include credentials or other sensitive details.
        return reply(error instanceof Error && error.message === 'jwks_unavailable' ? 503 : 401);
    }

    try {
        // Check and advance together. An authenticator with no counter may keep returning zero.
        const counterKey = await digest('youtick.payout.counter.v1', rp, idHash, encoded);
        const saved = await db.prepare(`INSERT INTO payout_passkey_counters (digest, counter) VALUES (?, ?)
            ON CONFLICT(digest) DO UPDATE SET counter=excluded.counter
            WHERE excluded.counter > counter OR (excluded.counter=0 AND counter=0)`).bind(counterKey, count).run();
        return saved.meta.changes === 1 && now() < expires ? reviewer : reply(401);
    } catch { return reply(503); }
}
