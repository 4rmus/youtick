import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { KeyPair } from 'near-api-js';
import { privateNonce } from '../../../protocol/youtick-market-v2/private-login';
import { handle, RelayerControl } from '../../relayer/src/index';
import { createJwtVerifier } from '../../relayer/src/jwt';
import { CONTRACT_ID, ORIGIN, createState } from '../src/stream-test-harness';
import { emit, wave } from './measure.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

// Synthetic issuer, real RS256 verification, private-login handler, replay and device storage.
export async function login(viewers) {
    const issuer = 'https://identity.invalid/';
    const clientId = 'local-load';
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' };
    let jwksReads = 0;
    const verify = createJwtVerifier({ issuer, clientId, fetch: async () => {
        jwksReads++;
        return Response.json({ keys: [jwk] });
    } });
    const root = randomBytes(32);
    const fingerprint = sha(root);
    const { state, alarms } = createState();
    state.storage.getAlarm = async () => alarms.at(-1) ?? null;
    const env = {
        RELAYER_ENABLED: 'true', RELAYER_MUTATIONS_ENABLED: 'true', NEAR_NETWORK: 'testnet',
        NEAR_RPC_URL: 'https://rpc.invalid', RELAYER_ACCOUNT_ID: 'relay.testnet',
        RELAYER_PRIVATE_KEY: KeyPair.fromRandom('ed25519').toString(), NEAR_AUTH_CLIENT_ID: clientId,
        MARKET_V2_CONTRACT_ID: CONTRACT_ID, USDC_CONTRACT_ID: 'usdc.testnet', ALLOWED_ORIGINS: ORIGIN,
        PRIVATE_LOGIN_ENABLED: 'true', PRIVATE_TICKET_KEY_V1: root.toString('hex'),
        RELAYER_ADMIN_TOKEN: randomBytes(32).toString('hex'), DAILY_DEVICE_LIMIT: '1000', TICKET_DAILY_DEVICE_LIMIT: '6',
        MAX_STORAGE_DEPOSIT_YOCTO: '1', ACCOUNT_FUNDING_YOCTO: '1', DAILY_ACCOUNT_LIMIT: '1',
        DAILY_CKD_LIMIT: '500', IDENTITY_DAILY_CKD_LIMIT: '20', DAILY_INVITE_USDC_MICRO_LIMIT: '1',
        DAILY_PURCHASE_LIMIT: '500', IDENTITY_DAILY_PURCHASE_LIMIT: '20', DAILY_UPLOAD_LIMIT: '1',
        IDENTITY_DAILY_UPLOAD_LIMIT: '1', INVITE_AMOUNTS_USDC_MICRO: '1', INVITE_TTL_DAYS: '1',
    };
    const control = new RelayerControl(state, env);
    env.RELAYER_CONTROL = { idFromName: name => name, get: () => control };
    const post = (path, data) => handle(new Request('https://relay.invalid/v1/' + path, {
        method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    }), env, { verify });

    // Generating issuer and device fixtures is outside the measured login burst.
    for (const viewer of viewers) {
        viewer.device = KeyPair.fromRandom('ed25519');
        viewer.session = viewer.device.getPublicKey().toString();
        const device = sha(viewer.session);
        const verifier = randomBytes(32).toString('hex');
        const nonce = await privateNonce({ network: 'testnet', market: CONTRACT_ID, origin: ORIGIN, fingerprint, verifier, device });
        const iat = Math.floor(Date.now() / 1000);
        const payload = encode({ kid: jwk.kid, alg: jwk.alg }) + '.' + encode({
            iss: issuer, aud: clientId, sub: 'google-oauth2|' + viewer.id, iat, exp: iat + 3600, nonce,
        });
        const token = payload + '.' + sign('RSA-SHA256', Buffer.from(payload), pair.privateKey).toString('base64url');
        viewer.input = { id_token: token, verifier, fingerprint, device_key_hash: device, invite: false };
    }
    const replay = viewers[0].input;
    await wave('private-login', viewers, async viewer => {
        const response = await post('private-login', viewer.input);
        delete viewer.input;
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.ok(body.device_session && /^[0-9a-f]{64}$/.test(body.ticket_key));
        viewer.login = body.device_session;
        viewer.key = Buffer.from(body.ticket_key, 'hex');
    });
    const coldReads = jwksReads;
    assert.equal((await post('private-login', replay)).status, 401);
    emit({ coldJwksReads: coldReads, warmReplayJwksReads: jwksReads - coldReads });
    assert.equal(coldReads, 1, 'cold logins must share one JWKS request');
    assert.equal(jwksReads, coldReads, 'a warm replay must not trigger a refresh');
    await wave('device-session', viewers, async viewer => {
        const response = await post('devices/session', { device_session: viewer.login });
        delete viewer.login;
        assert.equal(response.status, 200);
        assert.ok((await response.json()).active);
    });
    await classicQuota(viewers, env);
}

// Separate admission probe at the internal DO boundary. No login or MPC material crosses
// between modes. Only test the checked-in daily limit, not real CKD derivation or delivery.
async function classicQuota(viewers, config) {
    const template = readFileSync(new URL('../../relayer/wrangler.toml', import.meta.url), 'utf8');
    const limit = /^DAILY_CKD_LIMIT = "(\d+)"$/m.exec(template)?.[1];
    assert.ok(limit);
    const env = { ...config, PRIVATE_LOGIN_ENABLED: 'false', PRIVATE_TICKET_KEY_V1: undefined,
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
