// Real local Workers boundary, SQLite identity registry and ephemeral issuer. No external I/O.
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519.js';
import { baseEncode, PublicKey, KeyPair } from 'near-api-js';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, Log, LogLevel } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { handleRecovery } from './managed-recovery';

const origin = 'https://studio.test', market = 'market.testnet', client = '123-app.apps.googleusercontent.com';
const hash = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('hex');
const key = () => KeyPair.fromRandom('ed25519').getPublicKey().toString();
const root = randomBytes(32), cards = randomBytes(32);
const creatorKey = key(), creator = hash('youtick.studio.v1|' + creatorKey);
const pin = hash(cards);
const config = {
    NEAR_NETWORK: 'testnet', DIRECT_LOGIN_ENABLED: 'true', MARKET_V2_CONTRACT_ID: market,
    ALLOWED_ORIGINS: origin, GOOGLE_CLIENT_ID: client, PASSKEY_RP_ID: 'studio.test',
    PRIVATE_TICKET_FINGERPRINT: pin, PRIVATE_TICKET_KEY_V1: cards.toString('hex'),
    GOOGLE_STUDIO_RECOVERY_ENABLED: 'true', GOOGLE_STUDIO_RECOVERY_KEY_V1: root.toString('hex'),
    GOOGLE_STUDIO_RECOVERY_FINGERPRINT: hash(root),
};
const common = {
    Origin: origin, 'X-Market': market, 'X-Client': client, 'X-Fingerprint': pin, 'Content-Type': 'application/json',
};
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url');
function token(challenge, sub, claims = {}) {
    const iat = Math.floor(Date.now() / 1000);
    const payload = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode({
        iss: 'https://accounts.google.com', aud: client, sub, nonce: challenge, iat, exp: iat + 600,
        email: 'same@example.invalid', ...claims,
    });
    return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), pair.privateKey).toString('base64url');
}
let mf, app, reads = 0, unexpected = 0;
beforeAll(async () => {
    const bundle = await build({ bundle: true, write: false, platform: 'browser', format: 'esm',
        stdin: { resolveDir: fileURLToPath(new URL('.', import.meta.url)), contents: `
            import { handleRecovery, DirectIdentity as Registry } from './managed-recovery';
            export class DirectIdentity extends Registry {
                async fetch(request) {
                    if (!request.headers.has('X-Test-Expired')) return super.fetch(request);
                    const now = Date.now;
                    Date.now = () => now() + 180001;
                    try { return await super.fetch(request); } finally { Date.now = now; }
                }
            }
            export default {fetch(request,env) {
                const endpoint = 'https://recovery/v1/identity' + new URL(request.url).pathname;
                return handleRecovery(new Request(endpoint,request),env);
            }};
        ` },
    });
    expect(bundle.outputFiles[0].text).not.toMatch(/RELAYER_PRIVATE_KEY|PAYMENT_OPERATOR|ft_transfer|request_key|signTransaction/);
    mf = new Miniflare({ ...convertV4MiniflareOptions({
        modules: true, script: bundle.outputFiles[0].text, cf: false, host: '127.0.0.1', port: 0,
        bindings: config, compatibilityDate: '2024-09-23', compatibilityFlags: ['handle_cross_request_promise_resolution'],
        log: new Log(LogLevel.ERROR), durableObjects: { DIRECT_IDENTITY: { className: 'DirectIdentity', useSQLite: true } },
        outboundService: request => {
            if (request.url !== 'https://www.googleapis.com/oauth2/v3/certs') {
                unexpected++;
                return new Response(null, { status: 403 });
            }
            reads++;
            return Response.json({ keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' }] });
        },
    }), enableDevRegistry: false });
    app = await mf.ready;
}, 20_000);
afterAll(async () => {
    root.fill(0);
    cards.fill(0);
    await mf?.dispose();
    expect(unexpected).toBe(0);
});

async function post(path, body, headers = {}) {
    const response = await fetch(new URL(path, app), {
        method: 'POST', headers: { ...common, ...headers }, body: JSON.stringify(body),
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    const value = await response.json();
    if (!response.ok) expect(Object.keys(value).every(field => field === 'error')).toBe(true);
    return { status: response.status, ...value };
}
async function owner(sub) {
    const step = await post('/challenge', { method: 'google', device_key_hash: random() });
    const result = await post('/finish', { challenge: step.challenge, verifier: step.verifier, credential: token(step.challenge, sub) });
    expect(result.status === 200 && result.ticket_key && !result.studio_google_verified).toBe(true);
    return { 'X-Studio-Creator': creator, 'X-Session-Account': result.accountId, 'X-Session-Hash': random() };
}
const enroll = () => ({ action: 'enroll_google_studio', creator_id: creator, creator_public_key: creatorKey,
    expires_at_ms: String(Date.now() + 270000) });
const start = (scope, intent = enroll()) => post('/challenge', { method: 'studio-google', device_key_hash: random(), intent }, scope);
const finish = (step, scope, sub, claims, extra) => post('/finish', {
    challenge: step.challenge, verifier: step.verifier, credential: token(step.challenge, sub, claims), ...extra,
}, scope);
const expectedKey = scope => {
    const seed = createHmac('sha256', root).update(JSON.stringify(['youtick.google.studio.v1', 'testnet', market,
        scope['X-Session-Account'], scope['X-Studio-Creator']])).digest();
    try { return 'ed25519:' + baseEncode(ed25519.getPublicKey(seed)); }
    finally { seed.fill(0); }
};
const recover = scope => ({ ...enroll(), action: 'recover_studio', recovery_public_key: expectedKey(scope), new_public_key: key(), epoch: 0 });

it('signs only the two exact Studio operations, preserving the enrolled key across sessions', async () => {
    const a = await owner('first'), b = await owner('first');
    expect(expectedKey(a) === expectedKey(b)).toBe(true);
    const expected = PublicKey.fromString(expectedKey(a));
    const firstMove = recover(b);
    const nextMove = { ...recover(a), epoch: 1, creator_public_key: firstMove.new_public_key };
    for (const [scope, intent] of [[a, enroll()], [b, firstMove], [a, nextMove]]) {
        const challenge = await start(scope, intent);
        expect(challenge.status).toBe(200);
        expect(Object.keys(challenge).sort()).toEqual(['challenge', 'status', 'verifier']);
        const results = await Promise.all([finish(challenge, scope, 'first'), finish(challenge, scope, 'first')]);
        expect(results.map(r => r.status).sort()).toEqual([200, 401]);
        const proof = results.find(r => r.status === 200);
        expect(Object.keys(proof).sort()).toEqual(['accountId', 'creator_id', 'recovery_public_key', 'signature', 'status', 'studio_google_verified']);
        expect(proof.accountId === scope['X-Session-Account'] && proof.creator_id === creator
            && proof.studio_google_verified && proof.recovery_public_key === expected.toString()).toBe(true);
        const fields = intent.action === 'recover_studio' ? [String(intent.epoch), intent.creator_public_key, intent.new_public_key]
            : [creatorKey, expected.toString()];
        const message = ['youtick.studio.v1', 'testnet', market, intent.action, creator, ...fields, intent.expires_at_ms].join('\n');
        const valid = text => expected.verify(Buffer.from(text), Buffer.from(proof.signature, 'base64'));
        expect(valid(message)).toBe(true);
        expect(valid(message.replace(intent.action, 'enroll_studio_recovery'))).toBe(false);
        expect(valid(message.replace(intent.action, 'bind_creator_wallet'))).toBe(false);
        expect(valid(message.replace(market, 'other.testnet'))).toBe(false);
    }
    expect(reads).toBe(1);
});

it('requires a fresh challenge, the signed Google subject and the exact account/session/creator scope', async () => {
    const scope = await owner('artist'), other = await owner('other');
    const step = await start(scope);
    expect(step.status).toBe(200);
    for (const headers of [{}, other, { ...scope, 'X-Session-Hash': random() }, { ...scope, 'X-Studio-Creator': random() },
        { 'X-Session-Hash': scope['X-Session-Hash'], 'X-Session-Account': scope['X-Session-Account'] }]) {
        expect((await finish(step, headers, 'artist')).status).toBe(401);
    }
    expect((await finish(step, scope, 'other')).status).toBe(401);
    expect((await finish(step, scope, 'artist')).status).toBe(401);
    for (const changes of [{ iat: 1 }, { aud: 'other' }, { sub: 'not-enrolled' }, { nonce: random() }, { fatxn: [0] }]) {
        expect((await finish(await start(scope), scope, 'artist', changes)).status).toBe(401);
    }
    expect((await finish(await start(scope), { ...scope, 'X-Test-Expired': '1' }, 'artist')).status).toBe(401);
    const ordinary = await post('/challenge', { method: 'google', device_key_hash: random() });
    expect((await finish(ordinary, scope, 'artist')).status).toBe(401);
    expect((await finish(await start(scope), scope, 'artist', {}, { intent: recover(scope) })).status).toBe(400);
});

it('rejects wrong roots and malformed, stale or mixed intents without signing', async () => {
    const scope = await owner('strict');
    const other = await owner('stranger');
    for (const change of [{ creator_id: random() }, { creator_public_key: key() }, { action: 'bind_creator_wallet' },
        { message: 'arbitrary' }, { epoch: 0 }, { expires_at_ms: '0' }, { expires_at_ms: String(Date.now() + 900000) }]) {
        expect((await start(scope, { ...enroll(), ...change })).status).toBe(400);
    }
    for (const change of [{ epoch: 32 }, { epoch: '1' }, { new_public_key: creatorKey },
        { creator_public_key: 'ed25519:' + '1'.repeat(32) }, { new_public_key: 'a\nb' }]) {
        expect((await start(scope, { ...recover(scope), ...change })).status).toBe(400);
    }
    expect((await start({})).status).toBe(400);
    for (const method of ['google', 'passkey', 'link', 'register', 'studio']) {
        expect((await post('/challenge', { method, device_key_hash: random() }, scope)).status).toBe(400);
    }
    const wrong = await start(scope, { ...recover(scope), recovery_public_key: expectedKey(other) });
    expect((await finish(wrong, scope, 'strict')).status).toBe(401);
    const alt = key();
    const altId = hash('youtick.studio.v1|' + alt);
    const altScope = { ...scope, 'X-Studio-Creator': altId };
    const alternate = await start(altScope, { ...enroll(), creator_id: altId, creator_public_key: alt });
    const approval = await finish(alternate, altScope, 'strict');
    expect(approval.status).toBe(200);
    expect(approval.recovery_public_key === expectedKey(altScope) && approval.recovery_public_key !== expectedKey(scope)).toBe(true);
});

it('keeps the feature closed on disabled, missing, repeated or incorrectly pinned secrets', async () => {
    const scope = await owner('pins');
    for (const change of [{ GOOGLE_STUDIO_RECOVERY_ENABLED: 'false' }, { GOOGLE_STUDIO_RECOVERY_KEY_V1: undefined },
        { GOOGLE_STUDIO_RECOVERY_FINGERPRINT: random() }, { GOOGLE_STUDIO_RECOVERY_KEY_V1: cards.toString('hex'),
            GOOGLE_STUDIO_RECOVERY_FINGERPRINT: pin }, { PRIVATE_TICKET_KEY_V2: root.toString('hex') },
        { NEAR_NETWORK: 'mainnet' }, { GOOGLE_STUDIO_RECOVERY_KEY_V1: 'ab'.repeat(32),
            GOOGLE_STUDIO_RECOVERY_FINGERPRINT: hash(Buffer.alloc(32, 0xab)) }, { GOOGLE_STUDIO_RECOVERY_KEY_V1: '0'.repeat(64),
            GOOGLE_STUDIO_RECOVERY_FINGERPRINT: hash(Buffer.alloc(32)) }]) {
        for (const path of ['challenge', 'finish']) {
            const req = new Request('https://recovery/v1/identity/' + path, { method: 'POST', headers: { ...common, ...scope }, body: '{}' });
            const result = await handleRecovery(req, { ...config, ...change, DIRECT_IDENTITY: {
                idFromName: name => name, get: () => ({ fetch: () => Response.json({}) }),
            } });
            expect(result.status).toBe(503);
        }
    }
});
