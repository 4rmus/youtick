// Private service binding only. No relayer key, RPC, payment records or Stream.
import { FAST_AUTH_PROVIDERS } from '../../../protocol/youtick-market-v2/fast-auth';
import { privateNonce, FRESH_LOGIN_MS } from '../../../protocol/youtick-market-v2/private-login';
import { createJwtVerifier, identityHash } from './jwt';

import { approveGoogleStudio, parseGoogleIntent, studioRoot } from './google-studio';
import { directIdentity, type IdentityEnv } from './direct-identity';
export { DirectIdentity } from './direct-identity';

export interface RecoveryEnv extends IdentityEnv {
    DIRECT_LOGIN_ENABLED?: string;
    PRIVATE_LOGIN_ENABLED?: string;
    GOOGLE_STUDIO_RECOVERY_KEY_V1?: string;
    PRIVATE_TICKET_KEY_V1?: string;
    PRIVATE_TICKET_KEY_V2?: string;
    PRIVATE_TICKET_FINGERPRINT?: string;
    NEAR_NETWORK?: string;
    MARKET_V2_CONTRACT_ID?: string;
    NEAR_AUTH_CLIENT_ID?: string;
    ALLOWED_ORIGINS?: string;
}

const hex64 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const utf8 = (text: string) => new TextEncoder().encode(text);
const reply = (status: number, value: object = {}) =>
    Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

type Verifier = ReturnType<typeof createJwtVerifier>;
let cached: { clientId: string; verify: Verifier } | undefined;

async function derive(secret: string, version: 1 | 2, market: string, identity: string) {
    const raw = Uint8Array.from(secret.match(/../g)!, pair => parseInt(pair, 16));
    try {
        const pin = hex(await crypto.subtle.digest('SHA-256', raw));
        const master = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        // Preserve the original private:v1 domain and input for all existing cards.
        const scope = JSON.stringify(['youtick.private.ticket.v' + version, 'testnet', market, identity]);
        const key = await crypto.subtle.sign('HMAC', master, utf8(scope));
        try { return { pin, key: hex(key) }; }
        finally { new Uint8Array(key).fill(0); }
    } finally { raw.fill(0); }
}

export async function handleRecovery(request: Request, env: RecoveryEnv,
    deps: { verify?: Verifier; now?: () => number; context?: ExecutionContext } = {}): Promise<Response> {
    const secret = env.PRIVATE_TICKET_KEY_V1;
    const next = env.PRIVATE_TICKET_KEY_V2;
    const market = env.MARKET_V2_CONTRACT_ID;
    const direct = env.DIRECT_LOGIN_ENABLED === 'true';
    const clientId = direct ? env.GOOGLE_CLIENT_ID : env.NEAR_AUTH_CLIENT_ID;
    const issuer = FAST_AUTH_PROVIDERS.testnet?.issuer;
    const origin = request.headers.get('Origin') ?? '';
    if (request.method !== 'POST' || !(direct
        ? ['https://recovery/v1/identity/challenge', 'https://recovery/v1/identity/finish'].includes(request.url)
        : request.url === 'https://recovery/private-login')) return reply(404);
    if (env.NEAR_NETWORK !== 'testnet' || !clientId || (!direct && request.headers.has('X-Studio-Creator'))
        || (direct ? env.PRIVATE_LOGIN_ENABLED === 'true' || env.NEAR_AUTH_CLIENT_ID
            : env.PRIVATE_LOGIN_ENABLED !== 'true' || env.GOOGLE_CLIENT_ID)
        || !market || !/^[a-z0-9._-]+\.testnet$/.test(market)
        || request.headers.get('X-Market') !== market || request.headers.get('X-Client') !== clientId
        || (next !== undefined && (!hex64(next) || /^0+$/.test(next) || next === secret))
        || !hex64(secret) || /^0+$/.test(secret) || !hex64(env.PRIVATE_TICKET_FINGERPRINT)
        || request.headers.get('X-Fingerprint') !== env.PRIVATE_TICKET_FINGERPRINT
        || !origin || !env.ALLOWED_ORIGINS?.split(',').some(value => value.trim() === origin)) return reply(503);
    try {
        let identityDigest: string;
        let grant: Record<string, unknown>;
        if (direct) {
            const creator = request.headers.get('X-Studio-Creator');
            const account = request.headers.get('X-Session-Account');
            const root = creator === null ? null : await studioRoot(env);
            if (creator !== null && (!root || !hex64(creator) || !hex64(account)
                || !hex64(request.headers.get('X-Session-Hash')))) return reply(503);
            const response = await directIdentity(request, env, deps.context);
            if (response.status !== 200 || request.url.endsWith('/challenge')) return response;
            grant = await response.json<Record<string, unknown>>();
            if (creator !== null) {
                if (!root || !account || grant.accountId !== account) return reply(401);
                const intent = await parseGoogleIntent(grant.studioIntent, creator);
                if (!intent) return reply(401);
                const proof = await approveGoogleStudio(root, market, account, intent);
                return proof ? reply(200, proof) : reply(401);
            }
            if (grant.studio_verified === true && hex64(grant.accountId)) {
                return reply(200, { studio_verified: true, accountId: grant.accountId });
            }
            if (!hex64(grant.accountId) || !hex64(grant.device) || !hex64(grant.nonceHash)) return reply(503);
            // A direct Google subject or linked passkey resolves to the same opaque YouTick account.
            identityDigest = hex(await crypto.subtle.digest('SHA-256', utf8('youtick.direct.v1|' + grant.accountId)));
        } else {
            if (!issuer || !/^[A-Za-z0-9_-]{1,128}$/.test(clientId)) return reply(503);
            const body = await request.json<Record<string, unknown>>();
            const { verifier, fingerprint, device_key_hash: device, invite, id_token: token } = body;
            if (!hex64(verifier) || !hex64(fingerprint) || (device !== undefined && !hex64(device))
                || typeof invite !== 'boolean' || typeof token !== 'string'
                || Object.keys(body).length !== (device === undefined ? 4 : 5)) return reply(400);
            if (fingerprint !== env.PRIVATE_TICKET_FINGERPRINT) return reply(503);

            // Only the pinned broker signs these tokens. Never accept a caller-supplied subject.
            if (cached?.clientId !== clientId) cached = { clientId, verify: createJwtVerifier({ issuer, clientId }) };
            const identity = await (deps.verify ?? cached.verify)(token, { context: deps.context });
            const nonce = await privateNonce({ network: 'testnet', market, origin, fingerprint, verifier, device, invite });
            const now = (deps.now ?? Date.now)();
            const { iat, authTime } = identity;
            if (identity.iss !== issuer || identity.nonce !== nonce || identity.fatxn || !iat || !Number.isSafeInteger(iat)
                || iat * 1000 > now + 5000 || iat >= identity.exp || !authTime || !Number.isSafeInteger(authTime)
                || authTime > iat || now - authTime * 1000 >= FRESH_LOGIN_MS) return reply(401);

            identityDigest = await identityHash(identity);
            grant = { issuedAtMs: authTime * 1000, nonceHash: hex(await crypto.subtle.digest('SHA-256', utf8(nonce))) };
        }
        const first = await derive(secret, 1, market, identityDigest);
        const second = next ? await derive(next, 2, market, identityDigest) : undefined;
        const pin = second ? hex(await crypto.subtle.digest('SHA-256',
            utf8(JSON.stringify(['youtick.private.roots.v2', first.pin, second.pin])))) : first.pin;
        if (env.PRIVATE_TICKET_FINGERPRINT !== pin) return reply(503);
        const keys = second ? { ticket_key_v1: first.key, ticket_key_v2: second.key } : { ticket_key: first.key };
        return reply(200, { ...grant, ...keys, firstPin: first.pin, identityHash: identityDigest });
    } catch (error) {
        return reply(error instanceof Error && error.message === 'invalid_token' ? 401 : 503);
    }
}

export default {
    fetch: (request: Request, env: RecoveryEnv, context: ExecutionContext) => handleRecovery(request, env, { context }),
};
