import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, Log, LogLevel } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';

const rp = 'viewer.example.test', origin = 'https://' + rp;
const issuer = 'https://accounts.google.com', client = '123-local.apps.googleusercontent.com';
const random = () => randomBytes(32).toString('hex');
const b64 = value => Buffer.from(value).toString('base64url');
const encode = value => b64(JSON.stringify(value));
const hash = value => createHash('sha256').update(value).digest();
const device = random();
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const headers = { Origin: origin, 'X-Fingerprint': random(), 'X-Market': 'market.testnet', 'Content-Type': 'application/json' };
let mf, app, reads = 0, blocked = 0;
beforeAll(async () => {
    const built = await build({ bundle: true, write: false, platform: 'browser', format: 'esm',
        stdin: { resolveDir: fileURLToPath(new URL('.', import.meta.url)), contents: `
            import { directIdentity, DirectIdentity as Identity } from './direct-identity';
            export class DirectIdentity extends Identity {
                async fetch(request) {
                    if (!request.headers.has('X-Fixture-Expired')) return super.fetch(request);
                    const now = Date.now;
                    Date.now = () => now() + 180001;
                    try { return await super.fetch(request); } finally { Date.now = now; }
                }
            }
            export default { fetch(request, env) {
                const path = new URL(request.url).pathname;
                return directIdentity(new Request('https://recovery/v1/identity' + path, request), env);
            } };
        ` } });
    mf = new Miniflare({ ...convertV4MiniflareOptions({
        modules: true, script: built.outputFiles[0].text, cf: false, host: '127.0.0.1', port: 0,
        compatibilityDate: '2024-09-23', compatibilityFlags: ['handle_cross_request_promise_resolution'],
        log: new Log(LogLevel.ERROR), bindings: { GOOGLE_CLIENT_ID: client, PASSKEY_RP_ID: rp },
        durableObjects: { DIRECT_IDENTITY: { className: 'DirectIdentity', useSQLite: true } },
        outboundService: request => {
            if (request.url !== 'https://www.googleapis.com/oauth2/v3/certs') {
                blocked++;
                return new Response(null, { status: 403 });
            }
            reads++;
            return Response.json({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' }] });
        },
    }), enableDevRegistry: false });
    app = await mf.ready;
}, 20_000);
afterAll(async () => { await mf?.dispose(); });

async function post(path, body, extra = {}) {
    const response = await fetch(new URL(path, app), { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
    expect(response.headers.get('cache-control')).toBe('no-store');
    return { status: response.status, ...await response.json() };
}
const start = (method, data = {}, extra) => post('challenge', { method, device_key_hash: device, ...data }, extra);
const finish = ({ challenge, verifier }, credential, extra) => post('finish', { challenge, verifier, credential }, extra);
function token({ challenge }, claims = {}, key = pair.privateKey) {
    const iat = Math.floor(Date.now() / 1000);
    const payload = encode({ alg: 'RS256', kid: 'fixture' }) + '.' + encode({
        iss: issuer, aud: client, sub: 'one', email: 'same@example.invalid', nonce: challenge, iat, exp: iat + 600, ...claims,
    });
    return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), key).toString('base64url');
}
async function google(sub, browser = device) {
    const request = await start('google', { device_key_hash: browser });
    return finish(request, token(request, { sub }));
}

// Generate ephemeral WebAuthn ES256 credentials and real signatures. No provider or device is contacted.
function authenticator(pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), reordered = false) {
    const { publicKey, privateKey } = pair;
    const { x, y } = publicKey.export({ format: 'jwk' });
    const id = randomBytes(32);
    const fields = [[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]];
    const key = isoCBOR.encode(new Map(reordered ? fields.reverse() : fields));
    const common = { type: 'public-key', id: b64(id), rawId: b64(id), clientExtensionResults: {} };
    function registration({ challenge }) {
        const authData = Buffer.concat([hash(rp), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, id.length]), id, key]);
        const object = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
        return { ...common, response: { clientDataJSON: encode({ type: 'webauthn.create', origin, challenge }), attestationObject: b64(object) } };
    }
    function assertion({ challenge }, userHandle, count = 1, flags = 5, change = {}) {
        const data = JSON.stringify({ type: 'webauthn.get', origin, challenge, ...change });
        const auth = Buffer.concat([hash(rp), Buffer.from([flags, 0, 0, 0, count])]);
        const signature = sign('sha256', Buffer.concat([auth, hash(data)]), privateKey);
        return { ...common, response: { clientDataJSON: b64(data), authenticatorData: b64(auth), signature: b64(signature), userHandle } };
    }
    return { registration, assertion };
}

it('checks Google signature, nonce, verifier, exact scope, one-use and stable account independent of email and browser', async () => {
    const pending = await start('google');
    expect(pending.status).toBe(200);
    const jwt = token(pending);
    expect((await finish({ ...pending, verifier: pending.challenge }, jwt)).status).toBe(401);
    expect((await finish(pending, jwt, { 'X-Fingerprint': random() })).status).toBe(401);
    const same = await Promise.all([finish(pending, jwt), finish(pending, jwt)]);
    expect(same.map(entry => entry.status).sort()).toEqual([200, 401]);
    const first = same.find(entry => entry.status === 200);
    const next = await google('one', random());
    expect(first.accountId === next.accountId && first.device !== next.device).toBe(true);
    expect((await google('two')).accountId === first.accountId).toBe(false);
    for (const change of [{ iss: 'https://wrong.test' }, { nonce: 'bad' }, { aud: 'wrong' }, { azp: 'wrong' },
        { exp: 1 }, { iat: 1 }, { iat: undefined }, { fatxn: [1] }]) {
        const item = await start('google');
        expect((await finish(item, token(item, change))).status).toBe(401);
    }
    const item = await start('google');
    expect((await finish(item, token(item, {}, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey))).status).toBe(401);
    expect(reads).toBe(1);
    expect(blocked).toBe(0);
});

it('requires signed possession before registering a discoverable passkey and checks user handle, UV, counter and origin', async () => {
    const key = authenticator();
    const registration = await start('register');
    expect(registration.options.authenticatorSelection.residentKey).toBe('required');
    const user = registration.options.user.id;
    const intermediate = await finish(registration, key.registration(registration));
    expect(intermediate.status).toBe(202);
    expect(intermediate.accountId).toBeUndefined();
    const claim = await finish(intermediate, key.assertion(intermediate, user));
    expect(claim.status).toBe(200);
    expect(claim.link_token).toBeNull();
    for (const args of [[user, 1], [user, 2, 1], [b64(randomBytes(32)), 2], [user, 2, 5, { origin: 'https://other.test' }],
        [user, 2, 5, { crossOrigin: true }]]) {
        const bad = await start('passkey');
        expect((await finish(bad, key.assertion(bad, ...args))).status).toBe(401);
    }
    const login = await start('passkey', { device_key_hash: random() });
    const answer = key.assertion(login, user, 2);
    const recovered = await finish(login, answer);
    expect(recovered.status === 200 && claim.accountId === recovered.accountId && recovered.device !== device).toBe(true);
    expect((await finish(login, answer)).status).toBe(401);
});

it('binds an enrollment once to the Google account, device and active relayer session', async () => {
    const account = await google('link-test');
    const session = { 'X-Session-Hash': random(), 'X-Session-Account': account.accountId };
    const data = { link_token: account.link_token };
    expect((await start('link', data)).status).not.toBe(200);
    expect((await start('link', data, { ...session, 'X-Session-Account': random() })).status).not.toBe(200);
    expect((await start('link', { ...data, device_key_hash: random() }, session)).status).not.toBe(200);
    const registration = await start('link', data, session);
    expect(registration.status).toBe(200);
    expect((await start('link', data, session)).status).toBe(401);
    const key = authenticator(), user = registration.options.user.id;
    const proof = key.registration(registration);
    expect((await finish(registration, proof)).status).toBe(401);
    const intermediate = await finish(registration, proof, session);
    expect(intermediate.status).toBe(202);
    const answer = key.assertion(intermediate, user);
    expect((await finish(intermediate, answer, { ...session, 'X-Session-Hash': random() })).status).toBe(401);
    const linked = await finish(intermediate, answer, session);
    expect(linked.status).toBe(200);
    expect(linked.accountId === account.accountId && linked.issuedAtMs === account.issuedAtMs).toBe(true);
    expect((await google('link-test')).link_token).toBeNull();
    const login = await start('passkey');
    expect((await finish(login, key.assertion(login, user, 2))).accountId === account.accountId).toBe(true);
    const another = await start('register');
    expect((await finish(another, key.registration(another))).status).not.toBe(202);
});

it('expires outstanding proof challenges and declines unbound or cross-site requests', async () => {
    const step = await start('google');
    expect((await finish(step, token(step), { 'X-Fixture-Expired': 'yes' })).status).toBe(401);
    expect((await start('google', {}, { Origin: 'https://elsewhere.test' })).status).toBe(403);
    expect((await start('passkey', {}, { 'X-Market': 'other.near' })).status).toBe(503);
    expect((await start('register', { accountId: random() })).status).toBe(400);
    expect((await start('link', { link_token: random() })).status).not.toBe(200);
});

it('rejects an already enrolled public key even when its credential ID and COSE encoding differ', async () => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    for (const changed of [false, true]) {
        const key = authenticator(pair, changed);
        const create = await start('register');
        const pending = await finish(create, key.registration(create));
        const result = pending.status === 202 ? await finish(pending, key.assertion(pending, create.options.user.id)) : pending;
        expect(result.status).toBe(changed ? 401 : 200);
    }
});

it('serializes concurrent enrollment and sign counter updates without replacing the first credential', async () => {
    const enroll = async () => {
        const account = await google('race');
        const session = { 'X-Session-Hash': random(), 'X-Session-Account': account.accountId };
        const create = await start('link', { link_token: account.link_token }, session);
        const key = authenticator();
        const user = create.options.user.id;
        const pending = await finish(create, key.registration(create), session);
        expect(pending.status).toBe(202);
        return { key, user, pending, session };
    };
    const devices = await Promise.all([enroll(), enroll()]);
    const results = await Promise.all(devices.map(d => finish(d.pending, d.key.assertion(d.pending, d.user), d.session)));
    expect(results.map(r => r.status).sort()).toEqual([200, 401]);
    const accepted = devices[results.findIndex(r => r.status === 200)];
    const repeat = await Promise.all([1, 2].map(async () => {
        const step = await start('passkey');
        return finish(step, accepted.key.assertion(step, accepted.user, 2));
    }));
    expect(repeat.map(r => r.status).sort()).toEqual([200, 401]);
    expect(blocked).toBe(0);
});
