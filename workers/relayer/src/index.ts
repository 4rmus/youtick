// youtick relayer (roadmap E5c, decision D7): a separate Worker with its own NEAR key that
// - opens a NEAR Auth user's implicit account once per identity and registers it with USDC,
// - submits ckd-gate `request_key` (rule a) and returns the encrypted CKD response,
// - pays invite credits (single-use codes, one per identity) and records invited creators,
// - relays NEAR Auth ticket purchases signed through fast-auth (roadmap E7b),
// - relays NEAR Auth upload fee payments and upload-key replacements for invited creators (roadmap E5b),
// - submits ticket-signed device links, renewals and removals with no
//   NEAR transaction of their own (decision O12).
// The managed login route forwards the per-viewer response only after atomic nonce consumption.
import { privateTicketKeys } from '../../../protocol/youtick-market-v2/private-login';
import { relayerConfig, relayerControlId, type Env, type RelayerConfig } from './env';
import { ckdGateNonce, createJwtVerifier, identityHash, type VerifiedIdentity, type VerifyOptions } from './jwt';
import { createNearClient, fastAuthAccount, fastAuthKey, type NearClient } from './near';
import { checkDeviceArgs, checkPurchaseMessage, checkUploadKeyArgs, checkUploadMessage, parseDeviceArgs } from './market';
import { MAX_DELEGATE_TTL_BLOCKS, NONCE_RANGE_MULTIPLIER, parsePurchaseFields, purchaseDelegate, sameBytes } from './purchase';
import { parseUploadFields, parseUploadKeyFields, uploadDelegate, uploadKeyDelegate } from './upload';

import { handleScreening } from './screening';
export { ScreeningDetails } from './screening';
export { RelayerControl } from './control';
export type { Env } from './env';

const MAX_BODY_BYTES = 16 * 1024;
const BLS_G1 = /^bls12381g1:[1-9A-HJ-NP-Za-km-z]{60,70}$/;
const BLS_G2 = /^bls12381g2:[1-9A-HJ-NP-Za-km-z]{120,135}$/;
/** Relay errors the client can act on; each means "Market V2 would refund or reject this now". */
const PURCHASE_REJECTIONS: Record<string, number> = {
    purchase_invalid: 400, purchases_paused: 503, publication_unavailable: 409, price_mismatch: 409, ticket_exists: 409,
    signature_expired: 409,
    // Uploads (E5b): `job_exists` means this creator's identical job is already authorized.
    upload_invalid: 400, uploads_paused: 503, quote_required: 409, fee_mismatch: 409, upload_key_expired: 409, job_exists: 409,
    job_conflict: 409, job_not_found: 404, job_published: 409,
    // A profile hash outside UPLOAD_PROFILE_HASH_ALLOWLIST (M2-G7): no Bridge would accept the upload.
    profile_not_allowed: 400, uploads_misconfigured: 503,
    approval_mismatch: 400, delegate_stale: 409, insufficient_balance: 409,
    // Device links: refused before the relayer pays gas.
    device_invalid: 400, ticket_not_found: 404, ticket_not_playable: 409, device_epoch_stale: 409, eviction_not_confirmed: 409, storage_unavailable: 503,
};

export interface RelayerDeps {
    context?: ExecutionContext;
    verify?: (token: unknown, options?: { audience?: string }) => Promise<VerifiedIdentity>;
    near?: NearClient;
    now?: () => number;
}

let cachedVerifier: { key: string; verify: ReturnType<typeof createJwtVerifier> } | null = null;

function verifierFor(config: RelayerConfig, context?: ExecutionContext) {
    if (!config.provider) return async () => { throw new Error('invalid_token'); };
    const key = `${config.provider.issuer}|${config.clientId}`;
    if (cachedVerifier?.key !== key) {
        cachedVerifier = { key, verify: createJwtVerifier({ issuer: config.provider.issuer, clientId: config.clientId }) };
    }
    const { verify } = cachedVerifier;
    return (token: unknown, options?: VerifyOptions) => verify(token, { ...options, context });
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return Response.json(value, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function corsHeaders(origin: string): Record<string, string> {
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
    };
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') throw new Error('invalid_request');
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) throw new Error('invalid_request');
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_request');
    return value as Record<string, unknown>;
}

function exactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value as object).length === keys.length && keys.every((key) => key in (value as object));
}

async function sha256Hex(value: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function adminAuthorized(request: Request, config: RelayerConfig, env: Env): Promise<boolean> {
    const header = request.headers.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    // Compare digests so the comparison time does not depend on the secret.
    return Boolean(token) && await sha256Hex(token) === await sha256Hex(env.RELAYER_ADMIN_TOKEN!) && Boolean(config);
}

function control(env: Env): DurableObjectStub {
    return env.RELAYER_CONTROL!.get(relayerControlId(env));
}

async function forward(env: Env, path: string, body: Record<string, unknown>, headers: Record<string, string>): Promise<Response> {
    const response = await control(env).fetch(new Request(`https://relayer-control${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    return json(await response.json(), response.status, headers);
}

async function directLogin(env: Env, config: RelayerConfig, path: string, body: Record<string, unknown>,
    origin: string, cors: Record<string, string>): Promise<Response> {
    if (!config.mutationsEnabled || config.provider || !env.PRIVATE_TICKET_RECOVERY) {
        return json({ error: 'identity_unavailable' }, 503, cors);
    }
    const { device_session, studio_google, ...input } = body;
    const challenge = path === '/v1/identity/challenge';
    const googleStudio = (challenge && input.method === 'studio-google')
        || (path === '/v1/identity/finish' && studio_google === true);
    if (studio_google !== undefined && (studio_google !== true || path !== '/v1/identity/finish')) {
        return json({ error: 'invalid_request' }, 400, cors);
    }
    if (googleStudio && !config.googleStudioRecovery) return json({ error: 'route_disabled' }, 503, cors);
    if (googleStudio && !device_session) return json({ error: 'device_session_revoked' }, 401, cors);
    if (googleStudio && challenge && (typeof input.device_key_hash !== 'string' || !/^[0-9a-f]{64}$/.test(input.device_key_hash))) {
        return json({ error: 'invalid_request' }, 400, cors);
    }
    if (input.method === 'studio' && !config.studioRecovery) return json({ error: 'route_disabled' }, 503, cors);
    const pin = env.PRIVATE_TICKET_FINGERPRINT!;
    const headers: Record<string, string> = {
        Origin: origin, 'Content-Type': 'application/json', 'X-Market': config.marketContractId,
        'X-Client': config.clientId, 'X-Fingerprint': pin,
    };
    if (device_session !== undefined || path === '/v1/identity/logout') {
        if (typeof device_session !== 'string' || !/^[0-9a-f]{64}$/.test(device_session)) {
            return json({ error: 'device_session_revoked' }, 401, cors);
        }
        const sessionHash = await sha256Hex(device_session);
        if (path === '/v1/identity/logout') return forward(env, '/direct/logout', { sessionHash }, cors);
        // Forward only server-verified, session-bound claims to the private identity service.
        const session = googleStudio
            ? await forward(env, '/direct/google-session', { sessionHash, device: challenge ? input.device_key_hash : undefined }, {})
            : await forward(env, '/direct/session', { sessionHash }, {});
        if (!session.ok) return json({ error: 'device_session_revoked' }, 401, cors);
        const { account, creator } = await session.json<{ account: string; creator?: string }>();
        if (googleStudio) {
            if (!creator || !/^[a-f0-9]{64}$/.test(creator)) return json({ error: 'invalid_token' }, 401, cors);
            headers['X-Studio-Creator'] = creator;
        }
        headers['X-Session-Hash'] = sessionHash;
        headers['X-Session-Account'] = account;
    }
    const response = await env.PRIVATE_TICKET_RECOVERY.fetch(new Request('https://recovery' + path, {
        method: 'POST', headers, body: JSON.stringify(input),
    })).catch(() => null);
    if (!response?.ok) {
        const status = response && [400, 401, 403, 413, 429].includes(response.status) ? response.status : 503;
        return json({ error: status === 503 ? 'identity_unavailable' : 'invalid_token' }, status, cors);
    }
    const grant = await response.json<Record<string, unknown>>();
    const scope = { market: config.marketContractId, fingerprint: pin };
    if (googleStudio) {
        if (challenge && response.status === 200) return json({ ...scope, challenge: grant.challenge, verifier: grant.verifier }, 200, cors);
        if (challenge || response.status !== 200 || grant.studio_google_verified !== true
            || grant.accountId !== headers['X-Session-Account'] || grant.creator_id !== headers['X-Studio-Creator']
            || typeof grant.recovery_public_key !== 'string' || typeof grant.signature !== 'string') {
            return json({ error: 'invalid_token' }, 401, cors);
        }
        // Never turn a Studio approval into a viewer login, a card key or a linking capability.
        return json({ ...scope, studio_google_verified: true, account_id: grant.accountId, creator_id: grant.creator_id,
            recovery_public_key: grant.recovery_public_key, signature: grant.signature }, 200, cors);
    }
    if (path.endsWith('/challenge') || response.status === 202) {
        return json({ ...scope, challenge: grant.challenge, verifier: grant.verifier, options: grant.options }, response.status, cors);
    }
    if (grant.studio_verified === true) {
        if (!config.studioRecovery || device_session !== undefined
            || typeof grant.accountId !== 'string' || !/^[0-9a-f]{64}$/.test(grant.accountId)) {
            return json({ error: 'identity_unavailable' }, 503, cors);
        }
        return json({ ...scope, studio_verified: true, account_id: grant.accountId }, 200, cors);
    }
    const keys = privateTicketKeys(grant);
    if (!keys || response.status !== 200 || (keys.ticket_key !== undefined) !== (grant.firstPin === pin)
        || typeof grant.accountId !== 'string' || !/^[a-f0-9]{64}$/.test(grant.accountId)
        || (device_session && headers['X-Session-Account'] !== grant.accountId)) {
        return json({ error: 'identity_unavailable' }, 503, cors);
    }
    const accepted = await forward(env, '/private-login', {
        fingerprint: pin, firstPin: grant.firstPin, device: grant.device, identityHash: grant.identityHash,
        nonceHash: grant.nonceHash, issuedAtMs: grant.issuedAtMs, account: grant.accountId,
        replaceSessionHash: headers['X-Session-Hash'],
    }, cors);
    if (accepted.status !== 200) return accepted;
    const result = await accepted.json<{ device_session: string }>();
    return json({ ...scope, ...keys, device_session: result.device_session, account_id: grant.accountId, link_token: grant.link_token }, 200, cors);
}

export async function handle(request: Request, env: Env, deps: RelayerDeps = {}): Promise<Response> {
    const url = new URL(request.url);
    const config = relayerConfig(env);
    if (!config || !env.RELAYER_CONTROL) return json({ error: 'relayer_disabled' }, 503);

    // Direct testnet clients cannot request account funding, invites, CKD, or delegated financial signatures.
    if (!config.provider && !['/v1/identity/challenge', '/v1/identity/finish', '/v1/identity/logout',
        '/v1/studio/register', '/v1/studio/activate',
        ...(config.googleStudioRecovery ? ['/v1/studio/enroll-google'] : []),
        ...(config.studioRecovery ? ['/v1/studio/status', '/v1/studio/enroll', '/v1/studio/recover'] : []),
        '/v1/screening', '/v1/devices', '/v1/devices/status',
        '/v1/devices/session', '/v1/devices/revoke'].includes(url.pathname)) return json({ error: 'route_disabled' }, 503);
    if (url.pathname.startsWith('/internal/')) {
        if (!await adminAuthorized(request, config, env)) return json({ error: 'unauthorized' }, 401);
        if (request.method === 'POST' && url.pathname === '/internal/invites') {
            let body: Record<string, unknown>;
            try {
                body = await readJson(request);
            } catch {
                return json({ error: 'invalid_request' }, 400);
            }
            if (!exactKeys(body, ['amount_usdc_micro']) || typeof body.amount_usdc_micro !== 'string') {
                return json({ error: 'invalid_request' }, 400);
            }
            const bytes = crypto.getRandomValues(new Uint8Array(18));
            const code = `yt_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_')}`;
            const response = await control(env).fetch(new Request('https://relayer-control/invite/create', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ codeHash: await sha256Hex(code), amountMicro: body.amount_usdc_micro }),
            }));
            const created = await response.json() as Record<string, unknown>;
            // The code is returned once and only its hash is stored.
            return json(response.ok ? { code, ...created } : created, response.status);
        }
        const match = /^\/internal\/invited-accounts\/([0-9a-f]{64})$/.exec(url.pathname);
        if (request.method === 'GET' && match) return forward(env, '/invite/status', { accountId: match[1] }, {});
        return json({ error: 'not_found' }, 404);
    }

    if (!url.pathname.startsWith('/v1/')) return json({ error: 'not_found' }, 404);
    const origin = request.headers.get('origin') ?? '';
    if (!config.allowedOrigins.includes(origin)) return json({ error: 'origin_denied' }, 403);
    const cors = corsHeaders(origin);
    if (url.pathname === '/v1/screening') {
        cors['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
        const limiter = request.method === 'GET' ? env.SCREENING_READ_LIMITER : env.RELAYER_RATE_LIMITER;
        const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
        if (limiter && !(await limiter.limit({ key: `screening:ip:${ip}` })).success) return json({ error: 'rate_limited' }, 429, cors);
        try {
            const response = await handleScreening(request, env, config, deps.near ?? createNearClient(env.NEAR_RPC_URL!), deps.verify ?? verifierFor(config, deps.context));
            const headers = new Headers(response.headers);
            for (const [key, value] of Object.entries(cors)) headers.set(key, value);
            headers.set('Cache-Control', 'no-store');
            return new Response(response.body, { status: response.status, headers });
        } catch (error) {
            if (error instanceof Error && error.message === 'invalid_token') return json({ error: 'invalid_token' }, 401, cors);
            return json({ error: 'screening_unavailable' }, 503, cors);
        }
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
    if (env.RELAYER_RATE_LIMITER) {
        const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
        try {
            if (!(await env.RELAYER_RATE_LIMITER.limit({ key: `${url.pathname}:ip:${ip}` })).success) {
                return json({ error: 'rate_limited' }, 429, cors);
            }
        } catch {
            return json({ error: 'dependency_unavailable' }, 503, cors);
        }
    }

    let body: Record<string, unknown>;
    try {
        body = await readJson(request);
    } catch {
        return json({ error: 'invalid_request' }, 400, cors);
    }
    const verify = deps.verify ?? verifierFor(config, deps.context);
    const near = deps.near ?? createNearClient(env.NEAR_RPC_URL!);

    /**
     * A NEAR Auth approval of one delegate: the token must carry `fatxn`, the rebuilt delegate must
     * equal it byte for byte, and the delegate's nonce and height must still be usable (checks that
     * save gas: the chain would reject these after fast-auth already signed).
     */
    async function approvedDelegate(accessToken: unknown, fields: { nonce: string; max_block_height: string },
        build: (key: { accountId: string; publicKey: string }) => { bytes: Uint8Array }) {
        const provider = config?.provider;
        if (!provider) throw new Error('invalid_token');
        const identity = await verify(accessToken, { audience: provider.signingAudience });
        if (!identity.fatxn) throw new Error('invalid_token');
        const key = await fastAuthKey(near, provider, identity.sub);
        const { bytes } = build(key);
        // The user approved exactly these bytes, or nothing is signed.
        if (!sameBytes(bytes, identity.fatxn)) throw new Error('approval_mismatch');
        const accessKey = await near.accessKey(key.accountId, key.publicKey);
        const maxHeight = BigInt(fields.max_block_height);
        const nonce = BigInt(fields.nonce);
        if (nonce <= accessKey.nonce || accessKey.blockHeight === undefined
            || nonce >= BigInt(accessKey.blockHeight) * NONCE_RANGE_MULTIPLIER
            || maxHeight <= BigInt(accessKey.blockHeight) || maxHeight > BigInt(accessKey.blockHeight) + MAX_DELEGATE_TTL_BLOCKS) {
            throw new Error('delegate_stale');
        }
        let binary = '';
        for (const byte of bytes) binary += String.fromCharCode(byte);
        return { identity, identityHash: await identityHash(identity), key, bytesBase64: btoa(binary) };
    }

    async function requireUsdcBalance(accountId: string, amount: string) {
        const balance = await near.view<unknown>(config!.usdcContractId, 'ft_balance_of', { account_id: accountId });
        if (typeof balance !== 'string' || !/^[0-9]{1,39}$/.test(balance) || BigInt(balance) < BigInt(amount)) {
            throw new Error('insufficient_balance');
        }
    }

    try {
        if (!config.provider && url.pathname.startsWith('/v1/identity/')) {
            return await directLogin(env, config, url.pathname, body, origin, cors);
        }
        if (!config.provider && url.pathname.startsWith('/v1/studio/')) {
            if (!config.mutationsEnabled) return json({ error: 'mutations_disabled' }, 503, cors);
            const { device_session, ...fields } = body;
            if (typeof device_session !== 'string' || !/^[0-9a-f]{64}$/.test(device_session)) throw new Error('invalid_token');
            const sessionHash = await sha256Hex(device_session);
            // Check the session inside the object before any authority lookup. Never forward the bearer.
            const action = url.pathname.slice('/v1/studio/'.length);
            return forward(env, '/direct/' + action, { fields, sessionHash }, cors);
        }
        if (url.pathname === '/v1/private-login') {
            if (env.PRIVATE_LOGIN_ENABLED !== 'true' || !config.mutationsEnabled || config.network !== 'testnet') {
                return json({ error: 'private_login_unavailable' }, 503, cors);
            }
            const recovery = env.PRIVATE_TICKET_RECOVERY;
            const pin = env.PRIVATE_TICKET_FINGERPRINT;
            if (!recovery || !pin || !/^[a-f0-9]{64}$/.test(pin)) return json({ error: 'private_login_unavailable' }, 503, cors);
            const { fingerprint, device_key_hash: device } = body;
            if (device !== undefined && !config.devices) return json({ error: 'invalid_request' }, 400, cors);
            // No cookies, requester-controlled destination or authorization headers cross this binding.
            const result = await recovery.fetch(new Request('https://recovery/private-login', {
                method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json',
                    'X-Fingerprint': pin, 'X-Market': config.marketContractId, 'X-Client': config.clientId }, body: JSON.stringify(body),
            })).catch(() => null);
            if (result?.status === 400) return json({ error: 'invalid_request' }, 400, cors);
            if (result?.status === 401) return json({ error: 'invalid_token' }, 401, cors);
            const grant = result?.status === 200 ? await result.json<Record<string, unknown>>().catch(() => null) : null;
            const keys = grant && privateTicketKeys(grant);
            if (!grant || !keys || fingerprint !== pin || (keys.ticket_key !== undefined) !== (grant.firstPin === pin)) {
                return json({ error: 'private_login_unavailable' }, 503, cors);
            }
            // Keep the root, derived key, verifier and raw identity out of the Durable Object.
            const accepted = await forward(env, '/private-login', {
                fingerprint, firstPin: grant.firstPin, device, identityHash: grant.identityHash, nonceHash: grant.nonceHash, issuedAtMs: grant.issuedAtMs,
            }, cors);
            if (accepted.status !== 200) return accepted;
            const { device_session } = await accepted.json<{ device_session?: string }>();
            return json({ ...keys, device_session }, 200, cors);
        }
        if (config.provider && url.pathname === '/v1/accounts') {
            // Invites still provision before the CKD request. Interactive setup uses its own
            // off-chain login, bound to the purpose and checked against the signed-in account.
            const purpose = body.purpose;
            const keys = purpose === undefined ? ['id_token'] : ['id_token', 'purpose', 'account_id'];
            if (!exactKeys(body, keys)) return json({ error: 'invalid_request' }, 400, cors);
            if (purpose !== undefined && ((purpose !== 'upload' && purpose !== 'usdc')
                || typeof body.account_id !== 'string' || !/^[0-9a-f]{64}$/.test(body.account_id))) {
                return json({ error: 'invalid_request' }, 400, cors);
            }
            const identity = await verify(body.id_token);
            const nonce = identity.nonce ?? '';
            if (nonce.startsWith('yt-private-') || (env.PRIVATE_LOGIN_ENABLED === 'true' && purpose === undefined
                && !/^yt-credit-v1-[0-9a-f]{64}$/.test(nonce))) return json({ error: 'invalid_token' }, 401, cors);
            if (purpose !== undefined) {
                if (!/^yt-(upload|usdc)-[0-9a-f]{32}$/.test(nonce) || !nonce.startsWith('yt-' + purpose + '-')) {
                    return json({ error: 'invalid_token' }, 401, cors);
                }
                const accountId = await fastAuthAccount(near, config.provider, identity.sub);
                if (accountId !== body.account_id) return json({ error: 'identity_conflict' }, 409, cors);
                return await forward(env, '/account', { identityHash: await identityHash(identity), accountId, purpose }, cors);
            }
            if (/^yt-(upload|usdc)-/.test(nonce)) return json({ error: 'invalid_token' }, 401, cors);
            const hash = await identityHash(identity);
            // A verified returning user needs no funding or registration. Never use this shortcut for a spend.
            const known = await forward(env, '/account/ready', { identityHash: hash }, cors);
            if (known.status !== 404) return known;
            const accountId = await fastAuthAccount(near, config.provider, identity.sub);
            return await forward(env, '/account', { identityHash: hash, accountId, nonce }, cors);
        }
        if (url.pathname === '/v1/ckd') {
            // Stale clients in a private deployment must not publish even a legacy token.
            if (env.PRIVATE_LOGIN_ENABLED === 'true') return json({ error: 'public_login_disabled' }, 503, cors);
            const args = body.args as Record<string, unknown> | undefined;
            const key = args?.app_public_key as Record<string, unknown> | undefined;
            const device = body.device_key_hash;
            if (device !== undefined && (!config.devices || typeof device !== 'string' || !/^[0-9a-f]{64}$/.test(device))) {
                return json({ error: 'invalid_request' }, 400, cors);
            }
            if (!exactKeys(body, device === undefined ? ['gate_account_id', 'args'] : ['gate_account_id', 'args', 'device_key_hash'])
                || !exactKeys(args, ['jwt', 'app_public_key'])
                || !exactKeys(key, ['pk1', 'pk2']) || typeof body.gate_account_id !== 'string'
                || !config.ckdGates.includes(body.gate_account_id)
                || typeof key.pk1 !== 'string' || !BLS_G1.test(key.pk1) || typeof key.pk2 !== 'string' || !BLS_G2.test(key.pk2)) {
                return json({ error: 'invalid_request' }, 400, cors);
            }
            const identity = await verify(args!.jwt);
            const nonce = await ckdGateNonce(body.gate_account_id, key.pk1, key.pk2);
            // Same binding the gate checks; stops tokens that would only burn gas.
            if (identity.nonce !== nonce) return json({ error: 'invalid_token' }, 401, cors);
            if (device && (!identity.iat || !Number.isSafeInteger(identity.iat) || identity.iat < 0 || identity.iat >= identity.exp)) {
                return json({ error: 'invalid_token' }, 401, cors);
            }
            return forward(env, '/ckd', {
                identityHash: await identityHash(identity), gateAccountId: body.gate_account_id, nonce, device,
                issuedAtMs: device ? identity.iat! * 1000 : undefined,
                args: { jwt: args!.jwt, app_public_key: { pk1: key.pk1, pk2: key.pk2 } },
            }, cors);
        }
        if (url.pathname === '/v1/purchases') {
            if (env.PRIVATE_LOGIN_ENABLED === 'true') return json({ error: 'crypto_tickets_disabled' }, 503, cors);
            const { access_token: accessToken, ...rest } = body;
            const fields = parsePurchaseFields(rest, config.marketContractId);
            const approved = await approvedDelegate(accessToken, fields, (key) => purchaseDelegate({
                senderId: key.accountId, publicKey: key.publicKey, usdcContractId: config!.usdcContractId, fields,
            }));
            await requireUsdcBalance(approved.key.accountId, fields.args.amount);
            await checkPurchaseMessage(near, {
                marketContractId: config.marketContractId, amount: fields.args.amount, msg: fields.args.msg, nowMs: (deps.now ?? Date.now)(),
            });
            return forward(env, '/purchase', {
                identityHash: approved.identityHash, accountId: approved.key.accountId, userPublicKey: approved.key.publicKey,
                accessToken, fields: { args: fields.args, nonce: fields.nonce, max_block_height: fields.max_block_height }, bytes: approved.bytesBase64,
            }, cors);
        }
        if (url.pathname === '/v1/uploads') {
            // An upload fee payment (E5b): USDC `ft_transfer_call` to Market V2 with a plain `create_paid_job` message.
            const { access_token: accessToken, ...rest } = body;
            const fields = parseUploadFields(rest, config.marketContractId);
            const approved = await approvedDelegate(accessToken, fields, (key) => uploadDelegate({
                senderId: key.accountId, publicKey: key.publicKey, usdcContractId: config!.usdcContractId, fields,
            }));
            await requireUsdcBalance(approved.key.accountId, fields.args.amount);
            await checkUploadMessage(near, {
                marketContractId: config.marketContractId, accountId: approved.key.accountId, amount: fields.args.amount, msg: fields.args.msg,
                nowMs: (deps.now ?? Date.now)(), profileHashAllowlist: config.uploadProfileHashAllowlist,
            });
            return forward(env, '/upload', {
                identityHash: approved.identityHash, accountId: approved.key.accountId, userPublicKey: approved.key.publicKey,
                accessToken, fields: { args: fields.args, nonce: fields.nonce, max_block_height: fields.max_block_height }, bytes: approved.bytesBase64,
            }, cors);
        }
        if (url.pathname === '/v1/upload-keys') {
            // `replace_upload_key` on Market V2 for a job this creator owns (E5b); gas only, no token transfer.
            const { access_token: accessToken, ...rest } = body;
            const fields = parseUploadKeyFields(rest);
            const approved = await approvedDelegate(accessToken, fields, (key) => uploadKeyDelegate({
                senderId: key.accountId, publicKey: key.publicKey, marketContractId: config!.marketContractId, fields,
            }));
            await checkUploadKeyArgs(near, {
                marketContractId: config.marketContractId, accountId: approved.key.accountId, args: fields.args, nowMs: (deps.now ?? Date.now)(),
            });
            return forward(env, '/upload-key', {
                identityHash: approved.identityHash, accountId: approved.key.accountId, userPublicKey: approved.key.publicKey,
                accessToken, fields, bytes: approved.bytesBase64,
            }, cors);
        }
        if (url.pathname === '/v1/uploads/status') {
            if (!exactKeys(body, ['upload_id']) || typeof body.upload_id !== 'string' || !/^[0-9a-f]{64}$/.test(body.upload_id)) {
                return json({ error: 'invalid_request' }, 400, cors);
            }
            return forward(env, '/upload/status', { uploadId: body.upload_id }, cors);
        }
        if (url.pathname === '/v1/purchases/status') {
            // No token: the id (SHA-256 of the approved delegate) only lets the caller finish or read
            // a purchase the user already approved, which signing tokens outliving it would not allow.
            if (!exactKeys(body, ['purchase_id']) || typeof body.purchase_id !== 'string' || !/^[0-9a-f]{64}$/.test(body.purchase_id)) {
                return json({ error: 'invalid_request' }, 400, cors);
            }
            return forward(env, '/purchase/status', { purchaseId: body.purchase_id }, cors);
        }
        if (['/v1/devices', '/v1/devices/revoke', '/v1/devices/session'].includes(url.pathname)) {
            if (!config.devices) return json({ error: 'devices_disabled' }, 503, cors);
            const { device_session: session, ...fields } = body;
            if (typeof session !== 'string' || !/^[0-9a-f]{64}$/.test(session)) return json({ error: 'device_session_revoked' }, 401, cors);
            const sessionHash = await sha256Hex(session);
            if (url.pathname === '/v1/devices/session') {
                if (Object.keys(fields).length) return json({ error: 'invalid_request' }, 400, cors);
                return forward(env, '/device/session', { sessionHash }, cors);
            }
            // The ticket signature still goes to Market. The login proof stays off chain.
            const revoke = url.pathname === '/v1/devices/revoke';
            const args = parseDeviceArgs(fields, revoke);
            const check = await checkDeviceArgs(near, { marketContractId: config.marketContractId, args, nowMs: (deps.now ?? Date.now)() });
            return forward(env, revoke ? '/device/revoke' : '/device', { args, sessionHash, ...check }, cors);
        }
        if (url.pathname === '/v1/devices/status') {
            if (!config.devices) return json({ error: 'devices_disabled' }, 503, cors);
            if (!exactKeys(body, ['device_request_id']) || typeof body.device_request_id !== 'string' || !/^[0-9a-f]{64}$/.test(body.device_request_id)) {
                return json({ error: 'invalid_request' }, 400, cors);
            }
            return forward(env, '/device/status', { deviceRequestId: body.device_request_id }, cors);
        }
        if (config.provider && url.pathname === '/v1/invites/redeem') {
            if (!exactKeys(body, ['id_token', 'code']) || typeof body.code !== 'string' || !/^yt_[A-Za-z0-9_-]{24}$/.test(body.code)) {
                return json({ error: 'invalid_request' }, 400, cors);
            }
            const identity = await verify(body.id_token);
            const nonce = identity.nonce ?? '';
            if (nonce.startsWith('yt-private-') || (env.PRIVATE_LOGIN_ENABLED === 'true'
                && !/^yt-credit-v1-[0-9a-f]{64}$/.test(nonce))) return json({ error: 'invalid_token' }, 401, cors);
            return forward(env, '/invite/redeem', {
                identityHash: await identityHash(identity), accountId: await fastAuthAccount(near, config.provider, identity.sub),
                codeHash: await sha256Hex(body.code),
            }, cors);
        }
        return json({ error: 'not_found' }, 404, cors);
    } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (code === 'invalid_token') return json({ error: 'invalid_token' }, 401, cors);
        if (code === 'invalid_request') return json({ error: 'invalid_request' }, 400, cors);
        if (PURCHASE_REJECTIONS[code]) return json({ error: code }, PURCHASE_REJECTIONS[code], cors);
        if (code === 'access_key_missing') return json({ error: 'account_not_ready' }, 409, cors);
        if (['jwks_unavailable', 'rpc_unavailable', 'provider_configuration_changed', 'invalid_public_key'].includes(code)) {
            return json({ error: 'dependency_unavailable' }, 503, cors);
        }
        console.error(JSON.stringify({ event: 'relayer_request_failed', path: url.pathname }));
        return json({ error: 'internal_error' }, 500, cors);
    }
}

export default {
    fetch: (request: Request, env: Env, context?: ExecutionContext) => handle(request, env, { context }),
};
