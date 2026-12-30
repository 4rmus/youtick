import { privateTicketKeys } from '../../../../protocol/youtick-market-v2/private-login';
import { base64Decode, base64Encode, hexDecode, hexEncode } from '../crypto/codec';
import type { V2Config } from './config';
import { loadDeviceKey } from './device-key';
import type { GateKey } from './tickets';

export interface DirectLoginResult {
    accountId: string;
    deviceSession: string;
    linkToken: string | null;
    googleLogin?: boolean;
    ckdKey: Uint8Array;
    gateKeys: GateKey[];
}

export type DirectMethod = 'google' | 'passkey' | 'register' | 'link';
export interface DirectLink { userId: string; linkToken: string; deviceSession: string }
export interface Challenge {
    challenge: string;
    verifier: string;
    options?: PublicKeyCredentialCreationOptionsJSON | PublicKeyCredentialRequestOptionsJSON;
}

const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const url64 = (raw: ArrayBuffer) => base64Encode(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

function requireValid(value: unknown): asserts value {
    if (!value) throw new Error('identity_failed');
}

function decode(value: string) {
    requireValid(typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value));
    return new Uint8Array(base64Decode(value.replaceAll('-', '+').replaceAll('_', '/')));
}

async function post(config: V2Config, endpoint: 'challenge' | 'finish', body: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    requireValid(config.direct && config.auth.network === 'testnet' && digest(config.privateLoginFingerprint));
    const response = await fetch(config.relayerUrl + '/v1/identity/' + endpoint, {
        method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
    if (response.status === 429) throw new Error('rate_limited');
    if (response.status === 401 && body.studio_google === true) throw new Error('google_not_verified');
    if (response.status === 401 && body.method === 'studio-google') throw new Error('studio_login_expired');
    if (response.status === 401 && 'device_session' in body) throw new Error('link_expired');
    requireValid(response.status === 200 || (endpoint === 'finish' && response.status === 202));
    const result = await response.json() as Record<string, unknown>;
    signal.throwIfAborted();
    requireValid(result?.market === config.marketContractId && result.fingerprint === config.privateLoginFingerprint);
    return { result, status: response.status };
}

export function parseChallenge(value: Record<string, unknown>): Challenge {
    const { challenge, verifier, options } = value;
    requireValid(opaque(challenge) && opaque(verifier) && challenge !== verifier);
    if (options !== undefined) requireValid((options as Challenge['options'])?.challenge === challenge);
    return { challenge, verifier, options: options as Challenge['options'] };
}

async function deviceHash(config: V2Config) {
    const device = await loadDeviceKey({
        network: config.auth.network, contractId: config.marketContractId, origin: location.origin,
    });
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(device.sessionPublicKey));
    return hexEncode(new Uint8Array(hash));
}

export async function beginDirectLogin(config: V2Config, method: DirectMethod | 'studio', signal: AbortSignal, link?: DirectLink) {
    signal.throwIfAborted();
    requireValid(config.direct && config.auth.network === 'testnet' && (method === 'link') === !!link);
    if (link) requireValid(opaque(link.linkToken) && digest(link.deviceSession) && digest(link.userId));
    const device = await deviceHash(config);
    const { result } = await post(config, 'challenge', {
        method, device_key_hash: device,
        ...(link ? { device_session: link.deviceSession, link_token: link.linkToken } : {}),
    }, signal);
    return parseChallenge(result);
}

// Reject a late Google popup or a response from a different client before submitting it.
// Only the Worker verifies the issuer's signature and decides which account owns the tickets.
export function checkGoogle(token: string, client: string, nonce: string) {
    requireValid(token.length <= 7168);
    const parts = token.split('.');
    requireValid(parts.length === 3 && parts[2]);
    const read = (part: string) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decode(part)));
    const claims = read(parts[1]);
    requireValid(read(parts[0])?.alg === 'RS256' && claims?.iss === 'https://accounts.google.com'
        && claims.aud === client && (!('azp' in claims) || claims.azp === client)
        && claims.nonce === nonce && Number.isSafeInteger(claims.exp) && claims.exp * 1000 > Date.now());
}

export type GoogleStudioIntent = {
    creator_id: string; creator_public_key: string; expires_at_ms: string;
} & ({ action: 'enroll_google_studio' } | {
    action: 'recover_studio'; epoch: number; new_public_key: string; recovery_public_key: string;
});

// Only the challenge goes to Google. Never use a normal sign-in grant as a Studio authorization.
export async function beginStudioGoogle(config: V2Config, session: string, intent: GoogleStudioIntent, signal: AbortSignal) {
    signal.throwIfAborted();
    requireValid(config.direct?.googleRecoveryEnabled && config.direct.recoveryEnabled && digest(session));
    const { status, result } = await post(config, 'challenge', {
        method: 'studio-google', device_session: session, device_key_hash: await deviceHash(config), intent,
    }, signal);
    requireValid(status === 200 && Object.keys(result).sort().join() === 'challenge,fingerprint,market,verifier');
    return parseChallenge(result);
}

export async function finishStudioGoogle(config: V2Config, userId: string, session: string, creatorId: string,
    step: Challenge, credential: string, signal: AbortSignal) {
    signal.throwIfAborted();
    requireValid(config.direct?.googleRecoveryEnabled && config.direct.recoveryEnabled && digest(session)
        && digest(userId) && digest(creatorId));
    checkGoogle(credential, config.direct.googleClientId, step.challenge);
    const { status, result } = await post(config, 'finish', {
        device_session: session, studio_google: true, challenge: step.challenge, verifier: step.verifier, credential,
    }, signal);
    requireValid(status === 200 && result.studio_google_verified === true
        && Object.keys(result).sort().join() === 'account_id,creator_id,fingerprint,market,recovery_public_key,signature,studio_google_verified'
        && typeof result.recovery_public_key === 'string' && typeof result.signature === 'string');
    if (result.account_id !== userId || result.creator_id !== creatorId) throw new Error('account_changed');
    return { publicKey: result.recovery_public_key, signature: result.signature };
}

function descriptors(values?: PublicKeyCredentialDescriptorJSON[]): PublicKeyCredentialDescriptor[] {
    return (values ?? []).map(({ id }) => ({ type: 'public-key', id: decode(id) }));
}

// Decode only the fields used by our RP. This also supports browsers without the WebAuthn JSON helpers.
async function passkey(step: Challenge, create: boolean, signal: AbortSignal, prf?: Uint8Array<ArrayBuffer>) {
    if (!window.PublicKeyCredential || !navigator.credentials) throw new Error('passkey_unavailable');
    const options = step.options;
    requireValid(options?.challenge === step.challenge);
    const challenge = decode(step.challenge);
    let credential: Credential | null;
    if (create) {
        requireValid('rp' in options && options.rp.id === location.hostname);
        credential = await navigator.credentials.create({ signal, publicKey: {
            challenge, rp: options.rp, user: { ...options.user, id: decode(options.user.id) },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }], attestation: 'none', timeout: options.timeout,
            authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
            excludeCredentials: descriptors(options.excludeCredentials),
            // Opt in when supported. Ordinary login still works on non-PRF authenticators.
            extensions: { prf: {} },
        } });
    } else {
        requireValid(!('rp' in options) && options.rpId === location.hostname);
        credential = await navigator.credentials.get({ signal, publicKey: {
            challenge, rpId: options.rpId, userVerification: 'required', timeout: options.timeout,
            allowCredentials: descriptors(options.allowCredentials),
            ...(prf ? { extensions: { prf: { eval: { first: prf } } } } : {}),
        } });
    }
    signal.throwIfAborted();
    requireValid(credential instanceof PublicKeyCredential);
    return credential;
}

// Never use credential.toJSON(): it can serialize secret client-side PRF results.
function publicCredential(credential: PublicKeyCredential, create: boolean) {
    const { id, rawId, type } = credential;
    const common = { id, rawId: url64(rawId), type, clientExtensionResults: {} };
    const clientDataJSON = url64(credential.response.clientDataJSON);
    if (create) {
        const response = credential.response as AuthenticatorAttestationResponse;
        return { ...common, response: { clientDataJSON, attestationObject: url64(response.attestationObject),
            transports: response.getTransports?.() ?? [] } };
    }
    const response = credential.response as AuthenticatorAssertionResponse;
    return { ...common, response: { clientDataJSON, authenticatorData: url64(response.authenticatorData),
        signature: url64(response.signature), userHandle: response.userHandle ? url64(response.userHandle) : undefined } };
}

// Authenticate an existing discoverable credential for an independently scoped operation.
export async function passkeyAssertion(step: Challenge, signal: AbortSignal) {
    signal.throwIfAborted();
    const options = { challenge: step.challenge, rpId: location.hostname, timeout: 90_000 };
    return publicCredential(await passkey({ ...step, options }, false, signal), false);
}

export async function finishDirectLogin(config: V2Config, step: Challenge, signal: AbortSignal,
    action: 'create' | 'verify' | { google: string }, link?: DirectLink): Promise<DirectLoginResult | Challenge> {
    signal.throwIfAborted();
    requireValid(config.direct && config.auth.network === 'testnet');
    if (typeof action === 'object') {
        requireValid(!link && typeof action.google === 'string');
        checkGoogle(action.google, config.direct.googleClientId, step.challenge);
    }
    const credential = typeof action === 'object' ? action.google
        : publicCredential(await passkey(step, action === 'create', signal), action === 'create');
    const { status, result } = await post(config, 'finish', {
        challenge: step.challenge, verifier: step.verifier, credential,
        ...(link ? { device_session: link.deviceSession } : {}),
    }, signal);
    if (action === 'create') {
        requireValid(status === 202);
        return parseChallenge(result);
    }
    const keys = privateTicketKeys(result);
    const { device_session: deviceSession, account_id: accountId, link_token: linkToken } = result;
    requireValid(status === 200 && keys && digest(deviceSession) && digest(accountId)
        && (linkToken === null || opaque(linkToken)));
    if (link && link.userId !== accountId) throw new Error('account_changed');
    const ckdKey = hexDecode(keys.ticket_key ?? keys.ticket_key_v2);
    const gateKeys = [{ ckdKey, gateAccountId: keys.ticket_key_v1 ? 'private:v2' : 'private:v1' }];
    if (keys.ticket_key_v1) gateKeys.push({ ckdKey: hexDecode(keys.ticket_key_v1), gateAccountId: 'private:v1' });
    return { accountId, deviceSession, linkToken, ckdKey, gateKeys, googleLogin: typeof action === 'object' };
}

// A Studio assertion only confirms the passkey owner. It must never mint a second
// application session, convey a link capability or carry ticket material.
export async function withRecoveryPasskey<T>(config: V2Config, userId: string, salt: Uint8Array<ArrayBuffer>,
    signal: AbortSignal, sign: (output: Uint8Array) => T): Promise<T> {
    const step = await beginDirectLogin(config, 'studio', signal);
    const credential = await passkey(step, false, signal, salt).catch(error => {
        signal.throwIfAborted();
        if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') throw new Error('passkey_cancelled');
        throw new Error('prf_unavailable');
    });
    const first = credential.getClientExtensionResults().prf?.results?.first;
    if (!first) throw new Error('prf_unavailable');
    const output = ArrayBuffer.isView(first) ? new Uint8Array(first.buffer, first.byteOffset, first.byteLength) : new Uint8Array(first);
    try {
        if (output.length !== 32 || !output.some(Boolean)) throw new Error('prf_unavailable');
        signal.throwIfAborted();
        const { status, result } = await post(config, 'finish', {
            challenge: step.challenge, verifier: step.verifier, credential: publicCredential(credential, false),
        }, signal);
        requireValid(status === 200 && result.studio_verified === true && digest(result.account_id)
            && Object.keys(result).sort().join(',') === 'account_id,fingerprint,market,studio_verified');
        if (result.account_id !== userId) throw new Error('account_changed');
        return sign(output);
    } finally { output.fill(0); }
}
