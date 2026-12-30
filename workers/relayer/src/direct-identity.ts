// Private, per-Market identity registry. No RPC, signing key, ticket root or payment authority.
import {
    generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
    type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import {
    cose, decodeAttestationObject, decodeClientDataJSON, decodeCredentialPublicKey, isoBase64URL, isoCBOR, isoUint8Array,
} from '@simplewebauthn/server/helpers';
import { parseGoogleIntent, type GoogleStudioIntent } from './google-studio';
import { createJwtVerifier, identityHash } from './jwt';

export interface IdentityEnv {
    DIRECT_IDENTITY?: DurableObjectNamespace;
    GOOGLE_CLIENT_ID?: string;
    PASSKEY_RP_ID?: string;
    GOOGLE_STUDIO_RECOVERY_ENABLED?: string;
    GOOGLE_STUDIO_RECOVERY_FINGERPRINT?: string;
}

const GOOGLE_ISSUER = 'https://accounts.google.com';
const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const TTL = 180_000;
const ES256 = [cose.COSEALG.ES256];
const random = () => crypto.getRandomValues(new Uint8Array(32));
const token = () => isoBase64URL.fromBuffer(random());
const isToken = (input: unknown): input is string => typeof input === 'string' && /^[A-Za-z0-9_-]{43}$/.test(input);
const hex64 = (input: unknown): input is string => typeof input === 'string' && /^[a-f0-9]{64}$/.test(input);
const digest = async (...parts: string[]) =>
    isoUint8Array.toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)))));
const reply = (status: number, value: object = { error: 'invalid_token' }) =>
    Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const unavailable = () => reply(503, { error: 'identity_unavailable' });

// Equivalent COSE maps can arrive in different orders. Keep only canonical public
// coordinates so the uniqueness check covers the actual key, not its encoding.
function canonicalKey(bytes: Uint8Array<ArrayBuffer>) {
    const { COSEKEYS: field, COSEALG, COSECRV, COSEKTY } = cose;
    const key = decodeCredentialPublicKey(bytes);
    if (!cose.isCOSEPublicKeyEC2(key) || key.get(field.crv) !== COSECRV.P256 || key.get(field.alg) !== COSEALG.ES256) return;
    const x = key.get(field.x), y = key.get(field.y);
    if (!(x instanceof Uint8Array) || x.length !== 32 || !(y instanceof Uint8Array) || y.length !== 32) return;
    return isoBase64URL.fromBuffer(isoCBOR.encode(new Map<number, number | Uint8Array>([
        [field.kty, COSEKTY.EC2], [field.alg, COSEALG.ES256], [field.crv, COSECRV.P256], [field.x, x], [field.y, y],
    ])));
}

// The outer managed Worker has already matched the app origin, Market and fingerprint to its own configuration.
export async function directIdentity(request: Request, env: IdentityEnv, _context?: ExecutionContext): Promise<Response> {
    const market = request.headers.get('X-Market');
    if (!env.DIRECT_IDENTITY || !market || !/^[a-z0-9._-]+\.testnet$/.test(market)) return unavailable();
    const id = env.DIRECT_IDENTITY.idFromName('youtick.identity.v1:' + market);
    return env.DIRECT_IDENTITY.get(id).fetch(request);
}

type Method = 'studio-google' | 'google' | 'passkey' | 'register' | 'link' | 'studio';
type Credential = { account: string; publicKey: string; counter: number };
interface Challenge {
    method: Method;
    device: string;
    started: number;
    account?: string;
    intent?: GoogleStudioIntent;
    pending?: Credential & { idHash: string };
}

export class DirectIdentity {
    private readonly sql: SqlStorage;
    private readonly google: ReturnType<typeof createJwtVerifier>;

    constructor(private readonly state: DurableObjectState, private readonly env: IdentityEnv) {
        this.sql = state.storage.sql;
        this.sql.exec('CREATE TABLE IF NOT EXISTS google (subject_hash TEXT PRIMARY KEY, account TEXT UNIQUE NOT NULL)');
        // One discoverable credential per account. No silent replacement, email merging or reassignment.
        this.sql.exec(`CREATE TABLE IF NOT EXISTS passkeys (id_hash TEXT PRIMARY KEY, account TEXT UNIQUE NOT NULL,
            public_key TEXT UNIQUE NOT NULL, counter INTEGER NOT NULL)`);
        this.sql.exec('CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, value TEXT NOT NULL)');
        this.sql.exec('CREATE INDEX IF NOT EXISTS pending_expiry ON pending(expires)');
        this.google = createJwtVerifier({ issuer: GOOGLE_ISSUER, clientId: env.GOOGLE_CLIENT_ID ?? '',
            fetch: (_url, options) => fetch(GOOGLE_JWKS, { ...options, redirect: 'manual' }) });
    }

    async fetch(request: Request): Promise<Response> {
        const origin = request.headers.get('Origin') ?? '';
        const market = request.headers.get('X-Market');
        const pin = request.headers.get('X-Fingerprint');
        const session = request.headers.get('X-Session-Hash');
        const account = request.headers.get('X-Session-Account');
        const client = this.env.GOOGLE_CLIENT_ID;
        const rp = this.env.PASSKEY_RP_ID;
        if (!client || !/^[0-9]+-[A-Za-z0-9_-]{1,128}\.apps\.googleusercontent\.com$/.test(client) || !rp || !market || !hex64(pin)
            || !/^[a-z0-9._-]+\.testnet$/.test(market) || request.method !== 'POST') return unavailable();
        try {
            const url = new URL(origin);
            if (url.origin !== origin || url.hostname !== rp || (url.protocol !== 'https:' && !(rp === 'localhost' && url.protocol === 'http:'))) {
                return reply(403);
            }
            if ((session || account) && (!hex64(session) || !hex64(account))) return reply(401);
            const creator = request.headers.get('X-Studio-Creator');
            const studioPin = this.env.GOOGLE_STUDIO_RECOVERY_FINGERPRINT;
            if (creator !== null && (!hex64(creator) || !hex64(session) || !hex64(account)
                || this.env.GOOGLE_STUDIO_RECOVERY_ENABLED !== 'true' || !hex64(studioPin))) return reply(401);
            const scope = JSON.stringify([origin, market, client, pin, session, account,
                ...(creator ? ['studio-google', creator, studioPin] : [])]);
            const text = await request.text();
            if (text.length > 16_384) return reply(413);
            const body = JSON.parse(text) as Record<string, unknown>;
            if (request.url === 'https://recovery/v1/identity/challenge') {
                const { method, device_key_hash: device, link_token: link } = body;
                if (creator !== null) {
                    if (method !== 'studio-google' || !hex64(device) || Object.keys(body).length !== 3) return reply(400);
                    const intent = await parseGoogleIntent(body.intent, creator);
                    if (!intent) return reply(400);
                    return await this.challenge(scope, { method, device, intent, started: Date.now() }, rp);
                }
                if (!hex64(device) || (method !== 'google' && method !== 'register' && method !== 'passkey' && method !== 'link' && method !== 'studio')
                    || Object.keys(body).length !== (method === 'link' ? 3 : 2) || Boolean(session) !== (method === 'link')) return reply(400);
                let claim: Challenge = { method, device, started: Date.now() };
                if (method === 'register') claim.account = isoUint8Array.toHex(random());
                if (method === 'link') {
                    if (!isToken(link) || !account) return reply(401);
                    // A fresh Google login grants one enrollment attempt on that device and account.
                    claim = this.take(await digest('link', origin, market, client, pin, device, account, link));
                    if (claim.method !== 'link' || claim.account !== account || this.linked(account)) return reply(401);
                }
                return await this.challenge(scope, claim, rp);
            }
            if (request.url !== 'https://recovery/v1/identity/finish') return reply(404);
            const { challenge, verifier, credential } = body;
            if (Object.keys(body).length !== 3 || !isToken(challenge) || !isToken(verifier)) return reply(400);
            const nonceHash = await digest('finish', scope, challenge, verifier);
            const claim = this.take(nonceHash);
            if ((claim.method === 'studio-google') !== (creator !== null)) return reply(401);
            if (claim.method === 'google' || claim.method === 'studio-google') {
                const identity = await this.google(credential, { context: this.state });
                if (identity.nonce !== challenge || identity.fatxn || !identity.iat || !Number.isSafeInteger(identity.iat)
                    || identity.iat * 1000 < claim.started - 5000 || identity.iat >= identity.exp) return reply(401);
                const subject = await identityHash(identity);
                if (claim.method === 'studio-google') {
                    // This operation can neither enroll a Google account nor create an application session.
                    if (!claim.intent || claim.intent.creator_id !== creator || !account || Date.now() >= claim.started + TTL
                        || !this.sql.exec('SELECT 1 FROM google WHERE subject_hash = ? AND account = ?', subject, account).toArray().length) {
                        return reply(401);
                    }
                    return reply(200, { accountId: account, studioIntent: claim.intent });
                }
                this.sql.exec('INSERT OR IGNORE INTO google VALUES (?, ?)', subject, isoUint8Array.toHex(random()));
                const user = this.sql.exec<{ account: string }>('SELECT account FROM google WHERE subject_hash = ?', subject).one().account;
                const link = this.linked(user) ? null : token();
                if (link) await this.keep(await digest('link', origin, market, client, pin, claim.device, user, link),
                    { ...claim, method: 'link', account: user });
                return this.grant(claim, user, nonceHash, link);
            }
            const response = credential as AuthenticationResponseJSON | RegistrationResponseJSON;
            if (typeof response.id !== 'string' || !/^[A-Za-z0-9_-]{1,1364}$/.test(response.id)) return reply(401);
            const data = decodeClientDataJSON(response.response.clientDataJSON);
            if (data.crossOrigin || data.topOrigin !== undefined) return reply(401);
            const check = { expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rp, requireUserVerification: true };
            const idHash = await digest('passkey', response.id);
            if (claim.method !== 'passkey' && claim.method !== 'studio' && !claim.pending) {
                if (!claim.account || this.linked(claim.account) || this.read(idHash) || !('attestationObject' in response.response)) return reply(401);
                // Only none is requested. Do not start any attestation certificate or metadata fetch.
                if (decodeAttestationObject(isoBase64URL.toBuffer(response.response.attestationObject)).get('fmt') !== 'none') return reply(401);
                const result = await verifyRegistrationResponse({ ...check, response: response as RegistrationResponseJSON,
                    supportedAlgorithmIDs: ES256, requireUserPresence: true });
                if (!result.verified || !result.registrationInfo.userVerified) return reply(401);
                const key = result.registrationInfo.credential;
                const publicKey = canonicalKey(key.publicKey);
                if (key.id !== response.id || !publicKey) return reply(401);
                // None attestation is not a proof of possession. Require a fresh signed assertion first.
                const pending = { idHash, account: claim.account, publicKey, counter: key.counter };
                return await this.challenge(scope, { ...claim, pending }, rp, key.id);
            }
            const saved = claim.pending ?? this.read(idHash);
            if (!saved || (claim.pending && claim.pending.idHash !== idHash) || !('signature' in response.response)) return reply(401);
            const handle = response.response.userHandle;
            if ((!claim.pending || handle != null) && handle !== isoBase64URL.fromBuffer(isoUint8Array.fromHex(saved.account))) return reply(401);
            const result = await verifyAuthenticationResponse({ ...check, response: response as AuthenticationResponseJSON,
                credential: { id: response.id, publicKey: isoBase64URL.toBuffer(saved.publicKey), counter: saved.counter } });
            if (!result.verified || !result.authenticationInfo.userVerified || Date.now() >= claim.started + TTL) return reply(401);
            const count = result.authenticationInfo.newCounter;
            // Constraint and counter checks must survive interleaving during WebCrypto verification.
            const write = claim.pending
                ? this.sql.exec('INSERT OR IGNORE INTO passkeys VALUES (?, ?, ?, ?) RETURNING 1', idHash, saved.account, saved.publicKey, count)
                : this.sql.exec('UPDATE passkeys SET counter = ? WHERE id_hash = ? AND counter = ? RETURNING 1', count, idHash, saved.counter);
            if (write.toArray().length !== 1) return reply(401);
            // The stored challenge fixes the purpose. A recovery proof never opens another login.
            if (claim.method === 'studio') return reply(200, { studio_verified: true, accountId: saved.account });
            return this.grant(claim, saved.account, nonceHash, null);
        } catch (error) {
            // Verification libraries may include identifiers in exceptions. Never expose them.
            return error instanceof Error && error.message === 'jwks_unavailable' ? unavailable() : reply(401);
        }
    }

    private linked(account: string) {
        return this.sql.exec('SELECT 1 FROM passkeys WHERE account = ?', account).toArray().length !== 0;
    }

    private read(id: string) {
        return this.sql.exec<Credential>('SELECT account, public_key AS publicKey, counter FROM passkeys WHERE id_hash = ?', id).toArray()[0];
    }

    private async challenge(scope: string, claim: Challenge, rpID: string, confirm?: string) {
        const verifier = token();
        const options = claim.method === 'google' || claim.method === 'studio-google' ? undefined
            : claim.method === 'passkey' || claim.method === 'studio' || confirm ? await generateAuthenticationOptions({ rpID, userVerification: 'required',
                allowCredentials: confirm ? [{ id: confirm }] : undefined })
            : await generateRegistrationOptions({ rpID, rpName: 'YouTick', userName: 'YouTick ' + claim.account!.slice(0, 8),
                userID: isoUint8Array.fromHex(claim.account!), supportedAlgorithmIDs: ES256,
                authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
        const challenge = options?.challenge ?? token();
        await this.keep(await digest('finish', scope, challenge, verifier), claim);
        return reply(confirm ? 202 : 200, { challenge, verifier, options });
    }

    private grant(claim: Challenge, accountId: string, nonceHash: string, link_token: string | null) {
        if (Date.now() >= claim.started + TTL) return reply(401);
        return reply(200, { accountId, issuedAtMs: claim.started, nonceHash, device: claim.device, link_token });
    }

    private take(id: string): Challenge {
        const row = this.sql.exec<{ value: string }>('DELETE FROM pending WHERE id = ? AND expires > ? RETURNING value', id, Date.now()).one();
        return JSON.parse(row.value);
    }

    private async keep(id: string, claim: Challenge) {
        const expires = claim.started + TTL;
        if (expires <= Date.now() || this.sql.exec<{ n: number }>('SELECT count(*) AS n FROM pending').one().n >= 25_000) {
            throw new Error('challenge_unavailable');
        }
        this.sql.exec('INSERT INTO pending VALUES (?, ?, ?)', id, expires, JSON.stringify(claim));
        const alarm = await this.state.storage.getAlarm();
        if (!alarm || expires < alarm) await this.state.storage.setAlarm(expires);
    }

    async alarm() {
        this.sql.exec('DELETE FROM pending WHERE id IN (SELECT id FROM pending WHERE expires <= ? ORDER BY expires LIMIT 256)', Date.now());
        const next = this.sql.exec<{ expires: number | null }>('SELECT min(expires) AS expires FROM pending').one().expires;
        if (next !== null) await this.state.storage.setAlarm(Math.max(Date.now() + 1000, next));
    }
}
