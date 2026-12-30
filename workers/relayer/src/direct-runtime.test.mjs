// Exercise the public HTTP boundary, both Workers, the service binding and both SQLite objects.
// Only in-memory synthetic issuer and authenticator keys are used. Nothing leaves workerd.
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from 'miniflare';
import { KeyPair, PublicKey, SignedTransaction } from 'near-api-js';
import { afterAll, beforeAll, expect, it } from 'vitest';

const rp = 'viewer.test', origin = 'https://' + rp;
const client = '123-fixture.apps.googleusercontent.com', market = 'market.testnet';
const hash = value => createHash('sha256').update(value).digest();
const hex = value => hash(value).toString('hex');
const b64 = value => Buffer.from(value).toString('base64url');
const encode = value => b64(JSON.stringify(value));
const browser = () => randomBytes(32).toString('hex');
const root = randomBytes(32), fingerprint = hex(root);
const googleRoot = randomBytes(32);
let rpc;
const issuer = generateKeyPairSync('rsa', { modulusLength: 2048 });
let options, directory, mf, app, reads = 0, unexpected = 0;

async function bundle(name, node = false) {
    const output = await build({ entryPoints: [fileURLToPath(new URL('./' + name + '.ts', import.meta.url))],
        bundle: true, write: false, platform: 'browser', format: 'esm',
        banner: node ? { js: "import {createRequire} from 'node:module'; const require=createRequire('file:///index.js');" } : {},
        external: ['cloudflare:workers', 'node:*'], alias: { util: 'node:util' } });
    return output.outputFiles[0].text;
}

beforeAll(async () => {
    const [relayer, recovery] = await Promise.all([bundle('index', true), bundle('managed-recovery')]);
    const shared = { NEAR_NETWORK: 'testnet', DIRECT_LOGIN_ENABLED: 'true', MARKET_V2_CONTRACT_ID: market,
        GOOGLE_STUDIO_RECOVERY_ENABLED: 'true',
        ALLOWED_ORIGINS: origin, GOOGLE_CLIENT_ID: client, PRIVATE_TICKET_FINGERPRINT: fingerprint };
    const common = { modules: true, compatibilityDate: '2024-09-23' };
    const block = () => { unexpected++; return new Response(null, { status: 403 }); };
    const workers = [
        { ...common, name: 'relayer', script: relayer, compatibilityFlags: ['nodejs_compat', 'handle_cross_request_promise_resolution'],
            bindings: { ...shared, RELAYER_ENABLED: 'true', RELAYER_MUTATIONS_ENABLED: 'true', STUDIO_RECOVERY_ENABLED: 'true', NEAR_RPC_URL: 'https://rpc.invalid',
                RELAYER_ACCOUNT_ID: 'relay.testnet', RELAYER_PRIVATE_KEY: KeyPair.fromRandom('ed25519').toString(),
                DAILY_DEVICE_LIMIT: '10', TICKET_DAILY_DEVICE_LIMIT: '6', DAILY_UPLOAD_LIMIT: '10', IDENTITY_DAILY_UPLOAD_LIMIT: '2' },
            durableObjects: { RELAYER_CONTROL: { className: 'RelayerControl', useSQLite: true } },
            serviceBindings: { PRIVATE_TICKET_RECOVERY: 'recovery' },
            outboundService: request => rpc && request.url === 'https://rpc.invalid/' ? rpc(request) : block() },
        { ...common, name: 'recovery', script: recovery, compatibilityFlags: ['handle_cross_request_promise_resolution'],
            bindings: { ...shared, PASSKEY_RP_ID: rp, PRIVATE_TICKET_KEY_V1: root.toString('hex'),
                GOOGLE_STUDIO_RECOVERY_KEY_V1: googleRoot.toString('hex'), GOOGLE_STUDIO_RECOVERY_FINGERPRINT: hex(googleRoot) },
            durableObjects: { DIRECT_IDENTITY: { className: 'DirectIdentity', useSQLite: true } },
            outboundService: request => {
                if (request.url !== 'https://www.googleapis.com/oauth2/v3/certs' || request.method !== 'GET') return block();
                reads++;
                return Response.json({ keys: [{ ...issuer.publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' }] });
            } },
    ];
    directory = await mkdtemp(join(tmpdir(), 'youtick-local-registry-'));
    options = { ...convertV4MiniflareOptions({ workers, cf: false, host: '127.0.0.1', port: 0,
        resourcePersistencePath: directory, log: new Log(LogLevel.ERROR) }), enableDevRegistry: false };
    mf = new Miniflare(options);
    app = await mf.ready;
}, 20_000);
afterAll(async () => {
    root.fill(0);
    googleRoot.fill(0);
    await mf?.dispose();
    if (directory) await rm(directory, { recursive: true, force: true });
    expect(unexpected).toBe(0);
});

async function post(path, body, extra = {}) {
    const response = await fetch(new URL('/v1/' + path, app), {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body),
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    const data = await response.json();
    if (!response.ok) expect(Object.keys(data)).toEqual(['error']);
    if (response.ok && ['identity/challenge', 'identity/finish'].includes(path)) {
        expect(data.market === market && data.fingerprint === fingerprint).toBe(true);
    }
    return { ...data, status: response.status };
}
function begin(method, device, session) {
    return post('identity/challenge', { method, device_key_hash: device, link_token: session?.link_token, device_session: session?.device_session });
}
function finish({ challenge, verifier }, credential, session) {
    return post('identity/finish', { challenge, verifier, credential, device_session: session?.device_session });
}
function idToken(sub, step) {
    const iat = Math.floor(Date.now() / 1000);
    const payload = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode({
        iss: 'https://accounts.google.com', aud: client, sub, email: 'same@example.invalid', nonce: step.challenge, iat, exp: iat + 600,
    });
    return payload + '.' + b64(sign('RSA-SHA256', Buffer.from(payload), issuer.privateKey));
}
async function google(sub, device) {
    const step = await begin('google', device);
    expect(step.status).toBe(200);
    const token = idToken(sub, step);
    const responses = await Promise.all([finish(step, token), finish(step, token)]);
    expect(responses.map(entry => entry.status).sort()).toEqual([200, 401]);
    const grant = responses.find(entry => entry.status === 200);
    expect(Object.keys(grant).sort()).toEqual(['account_id', 'device_session', 'fingerprint', 'link_token', 'market', 'status', 'ticket_key']);
    const scope = ['youtick.private.ticket.v1', 'testnet', market, hex('youtick.direct.v1|' + grant.account_id)];
    const expected = createHmac('sha256', root).update(JSON.stringify(scope)).digest('hex');
    expect(grant.ticket_key === expected).toBe(true);
    return grant;
}

// None attestation must be followed by a signed, user-verified assertion.
async function enrollment(session, device) {
    const create = await begin('link', device, session);
    expect(create.status).toBe(200);
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { x, y } = publicKey.export({ format: 'jwk' });
    const cose = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
    const id = randomBytes(32);
    const common = { type: 'public-key', id: b64(id), rawId: b64(id), clientExtensionResults: {} };
    const authData = Buffer.concat([hash(rp), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
    const attestation = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    const confirm = await finish(create, { ...common, response: { attestationObject: b64(attestation),
        clientDataJSON: encode({ type: 'webauthn.create', origin, challenge: create.challenge }) } }, session);
    expect(confirm.status).toBe(202);
    expect(Object.keys(confirm).sort()).toEqual(['challenge', 'fingerprint', 'market', 'options', 'status', 'verifier']);
    function assertKey({ challenge }, counter) {
        const json = JSON.stringify({ type: 'webauthn.get', origin, challenge });
        const auth = Buffer.concat([hash(rp), Buffer.from([5, 0, 0, 0, counter])]);
        return { ...common, response: { clientDataJSON: b64(json), authenticatorData: b64(auth), userHandle: create.options.user.id,
            signature: b64(sign('sha256', Buffer.concat([auth, hash(json)]), privateKey)) } };
    }
    return { confirm, assertKey };
}

it('recovers the same card via Google and a linked passkey on a new device, excluding a second Google subject', async () => {
    const device = browser();
    const owner = await google('first', device);
    const other = await google('second', device);
    expect(owner.account_id !== other.account_id && owner.ticket_key !== other.ticket_key).toBe(true);
    expect((await begin('link', device, { ...owner, device_session: other.device_session })).status).toBe(401);
    const { confirm, assertKey } = await enrollment(owner, device);
    const assertion = assertKey(confirm, 1);
    expect((await finish(confirm, assertion, other)).status).toBe(401);
    const linked = await finish(confirm, assertion, owner);
    expect(linked.status).toBe(200);
    expect((await post('devices/session', { device_session: owner.device_session })).status).toBe(401);
    expect((await post('devices/session', { device_session: linked.device_session })).active).toBe(true);
    expect(linked.ticket_key === owner.ticket_key && linked.link_token === null).toBe(true);
    const next = await begin('passkey', browser());
    const credential = assertKey(next, 2);
    const recovered = await finish(next, credential);
    expect(recovered.status).toBe(200);
    expect(recovered.account_id === owner.account_id && recovered.ticket_key === owner.ticket_key).toBe(true);
    expect(recovered.device_session !== owner.device_session && recovered.device_session !== linked.device_session).toBe(true);
    expect((await finish(next, credential)).status).toBe(401);
    expect((await post('devices/session', { device_session: recovered.device_session })).active).toBe(true);
    expect(reads).toBe(1);
});

it('verifies Studio recovery against the existing passkey without issuing a new session or card key', async () => {
    const device = browser(), original = await google('studio', device);
    const { confirm, assertKey } = await enrollment(original, device);
    const linked = await finish(confirm, assertKey(confirm, 1), original);
    const check = await begin('studio', device);
    expect(check.status).toBe(200);
    const proof = assertKey(check, 2);
    const result = await finish(check, proof);
    expect(Object.keys(result).sort()).toEqual(['account_id', 'fingerprint', 'market', 'status', 'studio_verified']);
    expect(result.status === 200 && result.studio_verified && result.account_id === linked.account_id).toBe(true);
    expect((await finish(check, proof)).status).toBe(401);
    expect((await post('devices/session', { device_session: linked.device_session })).active).toBe(true);
});

it('rejects logout during enrollment and never installs that credential', async () => {
    const device = browser(), owner = await google('logout', device);
    const { confirm, assertKey } = await enrollment(owner, device);
    const body = { device_session: owner.device_session };
    expect((await post('identity/logout', body)).active).toBe(false);
    expect((await post('devices/session', body)).status).toBe(401);
    expect((await finish(confirm, assertKey(confirm, 1), owner)).status).toBe(401);
    const step = await begin('passkey', browser());
    expect((await finish(step, assertKey(step, 2))).status).toBe(401);
    const fresh = await google('logout', device);
    expect(fresh.ticket_key === owner.ticket_key && Boolean(fresh.link_token)).toBe(true);
});

it('does not expose financial, account sponsorship, old private login or CKD routes in direct mode', async () => {
    const session = await google('no-spend', browser());
    for (const path of ['accounts', 'purchases', 'uploads', 'upload-keys', 'invites/redeem', 'ckd', 'private-login']) {
        const denied = await post(path, { device_session: session.device_session });
        expect([denied.status, denied.error]).toEqual([503, 'route_disabled']);
    }
    expect((await post('identity/challenge', { method: 'passkey', device_key_hash: browser() }, { Origin: 'https://other.test' })).status).toBe(403);
});

it('keeps both credential mappings and session revocation across a local runtime restart', async () => {
    const device = browser();
    const owner = await google('restart', device);
    const { confirm, assertKey } = await enrollment(owner, device);
    const linked = await finish(confirm, assertKey(confirm, 1), owner);
    expect(linked.status).toBe(200);
    await post('identity/logout', { device_session: linked.device_session });
    await mf.dispose();
    mf = new Miniflare(options);
    app = await mf.ready;
    expect((await post('devices/session', { device_session: linked.device_session })).status).toBe(401);
    const previous = await google('restart', browser());
    expect(previous.ticket_key === owner.ticket_key && previous.link_token === null).toBe(true);
    const challenge = await begin('passkey', browser());
    const recovered = await finish(challenge, assertKey(challenge, 2));
    expect(recovered.ticket_key === owner.ticket_key).toBe(true);
}, 15000);

it('enrolls a Google-only artist and moves Studio to a new browser without a passkey, payout or extra login', async () => {
    const signer = KeyPair.fromRandom('ed25519');
    const first = signer.getPublicKey().toString();
    const next = KeyPair.fromRandom('ed25519');
    const creator = hex('youtick.studio.v1|' + first);
    const message = fields => Buffer.from(['youtick.studio.v1', 'testnet', market, ...fields].join('\n'));
    const approve = (actor, fields) => Buffer.from(actor.sign(message(fields)).signature).toString('base64');
    const signed = (key, signature, fields) => PublicKey.fromString(key).verify(message(fields), Buffer.from(signature, 'base64'));
    const methods = ['activate_card_upload', 'add_device', 'revoke_device', 'enroll_studio_recovery', 'recover_studio', 'enroll_google_studio'];
    const calls = [];
    let authority = null;
    // Simulated final RPC only. Check decoded signed transactions independently from the request handlers.
    rpc = async request => {
        const { method, params } = await request.json();
        const result = value => Response.json({ result: value });
        const denied = () => { unexpected++; return new Response(null, { status: 400 }); };
        if (method === 'query' && params.finality === 'final') {
            if (params.request_type === 'view_access_key' && params.account_id === 'relay.testnet') {
                return result({ nonce: calls.length, block_hash: '1'.repeat(32),
                    permission: { FunctionCall: { method_names: methods, receiver_id: market, allowance: '100000000000000000000000' } } });
            }
            if (params.account_id !== market || params.request_type !== 'call_function') return denied();
            const args = JSON.parse(Buffer.from(params.args_base64, 'base64'));
            const value = {
                resolve_studio_creator: args.creator_public_key === (authority?.creator_public_key ?? first) ? creator : null,
                get_studio_authority: authority,
                can_enroll_studio_recovery: authority === null,
                is_google_studio_recovery: !!authority,
                is_studio_key_available: true,
                get_governance_state: { new_purchases_paused: false },
            };
            if (!Object.hasOwn(value, params.method_name)) return denied();
            return result({ result: [...Buffer.from(JSON.stringify(value[params.method_name]))] });
        }
        if (method !== 'send_tx') return denied();
        const { transaction: tx } = SignedTransaction.decode(Buffer.from(params.signed_tx_base64, 'base64'));
        if (tx.receiverId !== market || tx.signerId !== 'relay.testnet' || tx.actions.length !== 1) return denied();
        const call = tx.actions[0].functionCall;
        if (!call || String(call.deposit) !== '0') return denied();
        const args = JSON.parse(Buffer.from(call.args));
        if (call.methodName === 'enroll_google_studio' && !authority) {
            if (Object.keys(args).sort().join() !== 'creator_public_key,expires_at_ms,recovery_public_key,recovery_signature,signature') return denied();
            const fields = [call.methodName, creator, first, args.recovery_public_key, args.expires_at_ms];
            if (args.creator_public_key !== first || !signed(first, args.signature, fields)
                || !signed(args.recovery_public_key, args.recovery_signature, fields)) return denied();
            authority = { creator_public_key: first, recovery_public_key: args.recovery_public_key, epoch: 0 };
        } else if (call.methodName === 'recover_studio' && authority?.epoch === 0) {
            if (Object.keys(args).sort().join() !== 'creator_id,epoch,expires_at_ms,new_public_key,new_signature,signature') return denied();
            const fields = [call.methodName, creator, '0', first, args.new_public_key, args.expires_at_ms];
            if (args.creator_id !== creator || args.epoch !== 0 || !signed(authority.recovery_public_key, args.signature, fields)
                || !signed(args.new_public_key, args.new_signature, fields)) return denied();
            authority = { ...authority, creator_public_key: args.new_public_key, epoch: 1 };
        } else return denied();
        calls.push(call.methodName);
        return result({ status: { SuccessValue: '' } });
    };
    const register = (actor, session) => post('studio/register', { device_session: session.device_session,
        creator_public_key: actor.getPublicKey().toString(), signature: approve(actor, ['register', creator, hex(session.device_session)]) });
    async function proof(session, device, intent, sub = 'artist', otherSession) {
        const step = await post('identity/challenge', { method: 'studio-google', device_key_hash: device,
            device_session: session.device_session, intent });
        if (step.status !== 200) return step;
        const response = { challenge: step.challenge, verifier: step.verifier, credential: idToken(sub, step),
            studio_google: true, device_session: session.device_session };
        if (otherSession) {
            expect((await post('identity/finish', { ...response, device_session: otherSession.device_session })).status).toBe(401);
        }
        const attempts = await Promise.all([post('identity/finish', response), post('identity/finish', response)]);
        const [grant, replay] = attempts.sort((a, b) => a.status - b.status);
        expect(replay.status).toBe(401);
        if (grant.status === 200) {
            expect(Object.keys(grant).sort()).toEqual(['account_id', 'creator_id', 'fingerprint', 'market',
                'recovery_public_key', 'signature', 'status', 'studio_google_verified']);
            expect(grant.account_id === session.account_id && grant.creator_id === creator && grant.studio_google_verified).toBe(true);
        }
        return grant;
    }
    try {
        const device = browser(), original = await google('artist', device);
        expect((await register(signer, original)).status).toBe(200);
        const expiry = String(Date.now() + 240_000);
        const enroll = { action: 'enroll_google_studio', creator_id: creator, creator_public_key: first, expires_at_ms: expiry };
        expect((await proof(original, browser(), enroll)).status).toBe(401);
        expect((await proof(original, device, enroll, 'other-subject-same-email')).status).toBe(401);
        const grant = await proof(original, device, enroll);
        expect(grant.status).toBe(200);
        const firstApproval = { device_session: original.device_session, creator_public_key: first,
            recovery_public_key: grant.recovery_public_key, expires_at_ms: expiry, recovery_signature: grant.signature,
            signature: approve(signer, [enroll.action, creator, first, grant.recovery_public_key, expiry]) };
        expect((await post('studio/enroll', firstApproval)).status).toBe(401);
        expect((await post('studio/enroll-google', firstApproval)).status).toBe(200);
        const fresh = browser(), second = await google('artist', fresh);
        const intent = { action: 'recover_studio', creator_id: creator, creator_public_key: first, epoch: 0,
            new_public_key: next.getPublicKey().toString(), recovery_public_key: grant.recovery_public_key, expires_at_ms: expiry };
        const move = await proof(second, fresh, intent, 'artist', original);
        expect(move.status).toBe(200);
        const args = { device_session: second.device_session, creator_id: creator, epoch: 0,
            new_public_key: intent.new_public_key, expires_at_ms: expiry, signature: move.signature,
            new_signature: approve(next, [intent.action, creator, '0', first, intent.new_public_key, expiry]) };
        expect((await post('studio/recover', args)).status).toBe(200);
        expect((await post('studio/recover', args)).status).toBe(409);
        expect((await register(signer, original)).status).toBe(409);
        expect((await register(next, second)).status).toBe(200);
        expect(calls).toEqual(['enroll_google_studio', 'recover_studio']);
    } finally { rpc = undefined; }
}, 15000);
