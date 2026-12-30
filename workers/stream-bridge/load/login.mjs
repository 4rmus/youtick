import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { KeyPair } from 'near-api-js';
import { FAST_AUTH_PROVIDERS } from '../../../protocol/youtick-market-v2/fast-auth';
import { privateNonce } from '../../../protocol/youtick-market-v2/private-login';
import { handle, RelayerControl } from '../../relayer/src/index';
import { handleRecovery } from '../../relayer/src/managed-recovery';
import { createJwtVerifier } from '../../relayer/src/jwt';
import { CONTRACT_ID, ORIGIN, createState } from '../src/stream-test-harness';
import { directRegistry } from './direct-login.mjs';
import { emit, wave } from './measure.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

// Synthetic issuer, real RS256 verification, private-login handler, replay and device storage.
export async function loginFixture(viewers, { near, register } = {}, direct = false) {
    const issuer = direct ? 'https://accounts.google.com' : FAST_AUTH_PROVIDERS.testnet.issuer;
    const clientId = direct ? '123-local.apps.googleusercontent.com' : 'local-load';
    const registry = direct ? directRegistry(clientId) : null;
    const profile = direct ? { DIRECT_LOGIN_ENABLED: 'true', GOOGLE_CLIENT_ID: clientId }
        : { PRIVATE_LOGIN_ENABLED: 'true', NEAR_AUTH_CLIENT_ID: clientId };
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' };
    let jwksReads = 0;
    const publicKeys = async () => {
        jwksReads++;
        return Response.json({ keys: [jwk] });
    };
    const verify = direct ? undefined : createJwtVerifier({ issuer, clientId, fetch: publicKeys });
    const root = randomBytes(32);
    const fingerprint = sha(root);
    const { state, alarms } = createState();
    state.storage.getAlarm = async () => alarms.at(-1) ?? null;
    const recoveryEnv = {
        ...profile, ...registry?.binding, PRIVATE_TICKET_KEY_V1: root.toString('hex'),
        PRIVATE_TICKET_FINGERPRINT: fingerprint, NEAR_NETWORK: 'testnet',
        MARKET_V2_CONTRACT_ID: CONTRACT_ID, ALLOWED_ORIGINS: ORIGIN,
    };
    const env = {
        RELAYER_ENABLED: 'true', RELAYER_MUTATIONS_ENABLED: 'true', NEAR_NETWORK: 'testnet',
        NEAR_RPC_URL: 'https://rpc.invalid', RELAYER_ACCOUNT_ID: 'relay.testnet',
        RELAYER_PRIVATE_KEY: KeyPair.fromRandom('ed25519').toString(), ...profile,
        MARKET_V2_CONTRACT_ID: CONTRACT_ID, USDC_CONTRACT_ID: 'usdc.testnet', ALLOWED_ORIGINS: ORIGIN,
        PRIVATE_TICKET_FINGERPRINT: fingerprint,
        PRIVATE_TICKET_RECOVERY: { fetch: request => handleRecovery(request, recoveryEnv, { verify }) },
        RELAYER_ADMIN_TOKEN: randomBytes(32).toString('hex'), DAILY_DEVICE_LIMIT: '1000', TICKET_DAILY_DEVICE_LIMIT: '6',
        MAX_STORAGE_DEPOSIT_YOCTO: '1', ACCOUNT_FUNDING_YOCTO: '1', DAILY_ACCOUNT_LIMIT: '1',
        DAILY_CKD_LIMIT: '500', IDENTITY_DAILY_CKD_LIMIT: '20', DAILY_INVITE_USDC_MICRO_LIMIT: '1',
        DAILY_PURCHASE_LIMIT: '500', IDENTITY_DAILY_PURCHASE_LIMIT: '20', DAILY_UPLOAD_LIMIT: '1',
        IDENTITY_DAILY_UPLOAD_LIMIT: '1', INVITE_AMOUNTS_USDC_MICRO: '1', INVITE_TTL_DAYS: '1',
    };
    const control = new RelayerControl(state, env, { near });
    env.RELAYER_CONTROL = { idFromName: name => name, get: () => control };
    const post = (path, data) => handle(new Request('https://relay.invalid/v1/' + path, {
        method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    }), env, { verify, near });

    function issue(sub, nonce) {
        const iat = Math.floor(Date.now() / 1000);
        const payload = encode({ kid: jwk.kid, alg: jwk.alg }) + '.' + encode({
            iss: issuer, aud: clientId, sub, iat, ...(direct ? {} : { auth_time: iat }), exp: iat + 3600, nonce,
        });
        return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), pair.privateKey).toString('base64url');
    }
    // Only direct mode needs a live challenge before the synthetic issuer can sign.
    for (const viewer of viewers) {
        do {
            viewer.device = KeyPair.fromRandom('ed25519');
            viewer.session = viewer.device.getPublicKey().toString();
        } while (viewer.session.length < 51);
        // Alternate issuer subject shapes across 100-user blocks, including each recovery cohort.
        const provider = register && Math.floor(viewer.id / 100) % 2 ? 'webauthn' : 'google-oauth2';
        const sub = direct ? String(100000000000000000000n + BigInt(viewer.id)) : provider + '|' + viewer.id;
        if (register) {
            // Independently reconstruct the existing v1 scope before any login.
            const identity = registry ? registry.enroll(issuer, sub) : sha('youtick-relayer-identity|' + issuer + '|' + sub);
            const scope = JSON.stringify(['youtick.private.ticket.v1', 'testnet', CONTRACT_ID, identity]);
            const seed = createHmac('sha256', root).update(scope).digest();
            register(viewer, seed);
            seed.fill(0);
        }
        const device = sha(viewer.session);
        if (direct) {
            viewer.input = { sub, device };
            continue;
        }
        const verifier = randomBytes(32).toString('hex');
        const nonce = await privateNonce({ network: 'testnet', market: CONTRACT_ID, origin: ORIGIN, fingerprint, verifier, device });
        viewer.input = { id_token: issue(sub, nonce), verifier, fingerprint, device_key_hash: device, invite: false };
    }
    const endpoint = direct ? 'identity/finish' : 'private-login';
    let replay;
    async function authenticate(viewer) {
        let input = viewer.input;
        const inputSubject = input.sub;
        if (direct) {
            const start = await post('identity/challenge', { method: 'google', device_key_hash: input.device });
            assert.equal(start.status, 200);
            const step = await start.json();
            assert.ok(step.market === CONTRACT_ID && step.fingerprint === fingerprint);
            input = { challenge: step.challenge, verifier: step.verifier, credential: issue(input.sub, step.challenge) };
        }
        if (viewer === viewers[0]) replay = input;
        const response = await post(endpoint, input);
        delete viewer.input;
        assert.equal(response.status, 200);
        const body = await response.json();
        if (direct) assert.ok(body.market === CONTRACT_ID && body.fingerprint === fingerprint
            && body.account_id === sha('synthetic-account|' + inputSubject));
        assert.ok(body.device_session && /^[0-9a-f]{64}$/.test(body.ticket_key));
        viewer.login = body.device_session;
        viewer.key = Buffer.from(body.ticket_key, 'hex');
    }
    async function checkReplay() {
        const coldReads = jwksReads;
        assert.equal((await post(endpoint, replay)).status, 401);
        emit({ coldJwksReads: coldReads, warmReplayJwksReads: jwksReads - coldReads });
        assert.equal(coldReads, 1, 'cold logins must share one JWKS request');
        assert.equal(jwksReads, coldReads, 'a warm replay must not trigger a refresh');
    }
    async function checkSession(viewer) {
        const response = await post('devices/session', { device_session: viewer.login });
        delete viewer.login;
        assert.equal(response.status, 200);
        assert.ok((await response.json()).active);
    }
    return { authenticate, post, checkReplay, checkSession, publicKeys, close: registry?.close, checkQuota: () => classicQuota(viewers, env) };
}

export async function login(viewers) {
    const fixture = await loginFixture(viewers);
    await wave('private-login', viewers, fixture.authenticate);
    await fixture.checkReplay();
    await wave('device-session', viewers, fixture.checkSession);
    await fixture.checkQuota();
}

// Separate admission probe at the internal DO boundary. No login or MPC material crosses
// between modes. Only test the checked-in daily limit, not real CKD derivation or delivery.
async function classicQuota(viewers, config) {
    const template = readFileSync(new URL('../../relayer/wrangler.toml', import.meta.url), 'utf8');
    const limit = /^DAILY_CKD_LIMIT = "(\d+)"$/m.exec(template)?.[1];
    assert.ok(limit);
    const env = { ...config, PRIVATE_LOGIN_ENABLED: 'false', PRIVATE_TICKET_RECOVERY: undefined,
        RELAYER_CONTROL: undefined, CKD_GATE_ACCOUNT_IDS: 'gate.testnet', DAILY_CKD_LIMIT: limit };
    const { state, alarms } = createState();
    state.storage.getAlarm = async () => alarms.at(-1) ?? null;
    // The Bridge fixture's transaction double exposes get/put/list. CKD also deletes.
    const transaction = state.storage.transaction;
    state.storage.transaction = run => transaction(txn => run({ ...txn, delete: state.storage.delete }));
    let accepted = 0, limited = 0, sends = 0;
    const now = Date.now();
    const control = new RelayerControl(state, env, { now: () => now, near: {
        accessKey: async () => ({ fullAccess: true, nonce: 0n, blockHash: '1'.repeat(32) }),
        sendTx: async () => { sends++; return { kind: 'success', value: btoa('{}') }; },
    } });
    const outcomes = await Promise.all(viewers.map(async ({ id }) => {
        const response = await control.fetch(new Request('https://control.invalid/ckd', {
            method: 'POST', body: JSON.stringify({ identityHash: sha('fixture-' + id), gateAccountId: 'gate.testnet',
                nonce: randomBytes(32).toString('base64url'), args: { fixture: true } }),
        }));
        if (response.status === 200) accepted++;
        else if (response.status === 429 && (await response.json()).error === 'daily_limit_reached') limited++;
        else return false;
        return true;
    }));
    assert.ok(outcomes.every(Boolean), 'unexpected quota response');
    assert.equal(accepted, Math.min(Number(limit), viewers.length));
    assert.equal(sends, accepted);
    emit({ classicQuotaOnly: { accepted, limited, limit: Number(limit) } });
}
