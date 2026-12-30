// Local D1 and ephemeral issuer and authenticator fixtures. No credential leaves this process.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sqliteD1 } from './test-support/sqlite-d1.mjs';
import { reviewerAuth } from './reviewer-auth';

const issuer = generateKeyPairSync('rsa', { modulusLength: 2048 });
const passkey = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const key = passkey();
const hash = value => createHash('sha256').update(value).digest();
const b64 = value => Buffer.from(value).toString('base64url');
const encode = value => b64(JSON.stringify(value));
const random = () => b64(randomBytes(32));
const { x, y } = key.publicKey.export({ format: 'jwk' });
const publicKey = b64(isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]])));
const origin = 'https://studio.test', service = 'https://pay.test', market = 'market.testnet';
const credentialId = random(), reviewer = '4'.repeat(64);
const scope = {
    action: { kind: 'approve', approval_id: '1'.repeat(32), creator: '2'.repeat(64), confirmed: true,
        amount_minor: 250, currency: 'GBP', beneficiary_ref: '3'.repeat(32) },
    after: '', historyPage: 0,
};
const env = {
    CARD_PAYOUT_REVIEWER_ID: reviewer, GOOGLE_CLIENT_ID: '123-fixture.apps.googleusercontent.com',
    PAYOUT_GOOGLE_SUBJECT_HASH: hash('youtick-relayer-identity|https://accounts.google.com|reviewer').toString('hex'),
    PAYOUT_PASSKEY_ID_HASH: hash(JSON.stringify(['passkey', credentialId])).toString('hex'),
    PAYOUT_PASSKEY_PUBLIC_KEY: publicKey, PAYOUT_REVIEW_ORIGIN: origin,
};
let db, unexpected;
beforeEach(() => {
    db = sqliteD1();
    unexpected = 0;
    vi.stubGlobal('fetch', async (url, options) => {
        if (String(url) !== 'https://www.googleapis.com/oauth2/v3/certs' || options?.redirect !== 'manual') {
            unexpected++;
            throw new Error('unexpected_endpoint');
        }
        return Response.json({ keys: [{ ...issuer.publicKey.export({ format: 'jwk' }), kid: 'local', alg: 'RS256', use: 'sig' }] });
    });
});
afterEach(() => {
    vi.unstubAllGlobals();
    expect(unexpected).toBe(0);
});

async function run(body, change = {}) {
    const request = new Request((change.service ?? service) + '/v1/payout-review', {
        method: 'POST', headers: { Origin: change.origin ?? origin },
    });
    const context = { db, nowMs: change.now ?? Date.now(), provider: { name: 'cleeng' },
        config: { marketContractId: change.market ?? market, network: change.network ?? 'testnet', allowedOrigins: [origin] } };
    const result = await reviewerAuth(request, body, { ...env, ...change.env }, context);
    if (typeof result === 'string') return result === reviewer ? 200 : 500;
    expect(result.headers.get('cache-control')).toBe('no-store');
    const data = await result.json();
    if (!result.ok) {
        expect(Object.keys(data)).toEqual(['error']);
        return result.status;
    }
    expect(Object.keys(data).sort()).toEqual(['challenge', 'market', 'verifier']);
    expect(data.market).toBe(market);
    expect([data.challenge, data.verifier].every(value => /^[\w-]{43}$/.test(value)) && data.challenge !== data.verifier).toBe(true);
    return { challenge: data.challenge, verifier: data.verifier };
}
const begin = (change = {}) => run({ step: 'challenge', ...scope }, change);

function proof(step, { claims, client, flags = 5, rp = 'studio.test', counter = 0,
    signer = key.privateKey, id = credentialId, jwtSigner = issuer.privateKey } = {}) {
    const iat = Math.floor(Date.now() / 1000);
    const payload = encode({ kid: 'local', alg: 'RS256' }) + '.' + encode({
        iss: 'https://accounts.google.com', sub: 'reviewer', aud: env.GOOGLE_CLIENT_ID, email: 'same@example.invalid',
        nonce: step.challenge, iat, exp: iat + 300, ...claims,
    });
    const clientData = JSON.stringify({ type: 'webauthn.get', origin, challenge: step.challenge, ...client });
    const authData = Buffer.concat([hash(rp), Buffer.from([flags, 0, 0, 0, counter])]);
    return { step: 'verify', ...scope, ...step, id_token: payload + '.' + b64(sign('sha256', Buffer.from(payload), jwtSigner)),
        credential: { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: {
            clientDataJSON: b64(clientData), authenticatorData: b64(authData), userHandle: random(),
            signature: b64(sign('sha256', Buffer.concat([authData, hash(clientData)]), signer)),
        } } };
}

it('consumes one two-factor grant even when finishes race, without persisting credentials or actions', async () => {
    const body = proof(await begin());
    const rows = (await db.prepare('SELECT * FROM payout_proofs').all()).results;
    expect(rows.length === 1 && Object.keys(rows[0]).sort().join() === 'digest,expires_at_ms'
        && /^[0-9a-f]{64}$/.test(rows[0].digest)).toBe(true);
    expect((await Promise.all([run(body), run(body)])).sort()).toEqual([200, 401]);
    expect(await run(body)).toBe(401);
    expect(await run(proof(await begin()))).toBe(200);
});

it('binds the action, amount, recipient, page, issuer pins, deployment and independent verifier', async () => {
    const body = proof(await begin());
    for (const change of [{ action: { kind: 'list' } }, { after: 'f'.repeat(64) }, { historyPage: 1 }, { verifier: random() },
        { action: { ...scope.action, amount_minor: 251 } }, { action: { ...scope.action, beneficiary_ref: '9'.repeat(32) } },
        { action: { ...scope.action, creator: '5'.repeat(64) } }]) {
        expect(await run({ ...body, ...change })).toBe(401);
    }
    for (const change of [{ market: 'other.testnet' }, { service: 'https://other.test' },
        { env: { PAYOUT_GOOGLE_SUBJECT_HASH: '6'.repeat(64) } }, { env: { CARD_PAYOUT_REVIEWER_ID: '7'.repeat(64) } }]) {
        expect(await run(body, change)).toBe(401);
    }
    expect(await run(body)).toBe(200);
});

it('rejects invalid or stale Google proof and the same email from a different subject', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const change of [{ sub: 'other' }, { iss: 'https://other.test' }, { nonce: random() }, { aud: 'other' },
        { azp: 'other' }, { exp: now }, { iat: now - 20 }, { iat: now + 90 }, { iat: undefined }, { fatxn: [1] }]) {
        const step = await begin();
        expect([401, 403]).toContain(await run(proof(step, { claims: change })));
        expect(await run(proof(step))).toBe(401);
    }
    expect(await run(proof(await begin(), { jwtSigner: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }))).toBe(401);
});

it('requires presence, verification, the pinned credential and the signed RP, origin and nonce', async () => {
    for (const change of [{ flags: 1 }, { flags: 4 }, { rp: 'other.test' }, { signer: passkey().privateKey },
        { id: random() }, { client: { crossOrigin: true } }, { client: { topOrigin: origin } },
        { client: { origin: 'https://other.test' } }, { client: { challenge: random() } }]) {
        const step = await begin();
        expect([401, 403]).toContain(await run(proof(step, change)));
        expect(await run(proof(step))).toBe(401);
    }
    const body = proof(await begin());
    for (const field of ['credential', 'id_token', 'verifier']) {
        const changed = { ...body };
        delete changed[field];
        expect([400, 401]).toContain(await run(changed));
    }
});

it('fails closed with stale approvals, invalid deployments or missing credential pins', async () => {
    const now = Date.now();
    const expired = proof(await begin({ now }));
    expect(await run(expired, { now: now + 180_000 })).toBe(401);
    for (const name of Object.keys(env)) expect(await begin({ env: { [name]: undefined } })).toBe(503);
    for (const change of [{ network: 'mainnet' }, { market: 'market.near' }, { env: { PAYOUT_PASSKEY_PUBLIC_KEY: random() } },
        { env: { PAYOUT_REVIEW_ORIGIN: origin + '/' } }, { env: { GOOGLE_CLIENT_ID: 'bad' } }]) {
        expect(await begin(change)).toBe(503);
    }
    expect(await begin({ origin: 'https://other.test' })).toBe(403);
});

it('preserves increasing counters and rejects a duplicate counter across concurrent challenges', async () => {
    const left = proof(await begin(), { counter: 4 });
    const right = proof(await begin(), { counter: 4 });
    expect((await Promise.all([run(left), run(right)])).sort()).toEqual([200, 401]);
    for (const counter of [4, 3, 0]) expect(await run(proof(await begin(), { counter }))).toBe(401);
    expect(await run(proof(await begin(), { counter: 5 }))).toBe(200);
});

it('denies review when the Google proof expires during the counter write', async () => {
    const start = Date.now();
    // Freeze before issuing the challenge so verification cannot run earlier than issuance.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
        const body = proof(await begin(), { claims: { exp: Math.floor(start / 1000) + 20 } });
        const prepare = db.prepare.bind(db);
        db.prepare = sql => {
            const statement = prepare(sql);
            if (sql.includes('INSERT INTO payout_passkey_counters')) clock.mockReturnValue(start + 21_000);
            return statement;
        };
        expect(await run(body)).toBe(401);
        expect((await prepare('SELECT count(*) AS n FROM payout_passkey_counters').first()).n).toBe(1);
    } finally { clock.mockRestore(); }
});

it('keeps Google and WebAuthn verification inside workerd and consumes a challenge once on local D1', async () => {
    const { build } = await import('esbuild');
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = await import('miniflare');
    const bundle = await build({ bundle: true, write: false, platform: 'browser', format: 'esm',
        stdin: { resolveDir: fileURLToPath(new URL('.', import.meta.url)), contents: `
            import { reviewerAuth } from './reviewer-auth';
            export default { async fetch(request, env, execution) {
                const context = { db: env.REFUNDS, nowMs: Date.now(), provider: { name: 'cleeng' },
                    config: { network: 'testnet', marketContractId: 'market.testnet' } };
                const result = await reviewerAuth(request, await request.json(), env, context, execution);
                if (typeof result !== 'string') return result;
                return new Response(null, { status: result === env.CARD_PAYOUT_REVIEWER_ID ? 204 : 403 });
            }};
        ` },
    });
    let reads = 0;
    const mf = new Miniflare({ ...convertV4MiniflareOptions({
        modules: true, script: bundle.outputFiles[0].text, cf: false, host: '127.0.0.1', port: 0, bindings: env,
        compatibilityDate: '2024-09-23', compatibilityFlags: ['nodejs_compat', 'handle_cross_request_promise_resolution'],
        log: new Log(LogLevel.ERROR), d1Databases: { REFUNDS: 'REVIEWER_TEST_ONLY' },
        outboundService: request => {
            if (request.url !== 'https://www.googleapis.com/oauth2/v3/certs' || request.method !== 'GET') {
                unexpected++;
                return new Response(null, { status: 403 });
            }
            reads++;
            return Response.json({ keys: [{ ...issuer.publicKey.export({ format: 'jwk' }), kid: 'local', alg: 'RS256', use: 'sig' }] });
        },
    }), enableDevRegistry: false });
    try {
        const local = await mf.getD1Database('REFUNDS');
        const sql = readFileSync(new URL('../migrations/0011_payout_proofs.sql', import.meta.url), 'utf8');
        await local.batch(sql.split(';').filter(s => s.trim()).map(s => local.prepare(s)));
        const post = body => mf.dispatchFetch(service + '/v1/payout-review', { method: 'POST',
            headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const start = await post({ ...scope, step: 'challenge' });
        expect(start.status).toBe(200);
        const { challenge, verifier } = await start.json();
        const body = proof({ challenge, verifier }, { counter: 1 });
        const results = await Promise.all([post(body), post(body)]);
        expect(results.map(result => result.status).sort()).toEqual([204, 401]);
        expect(await local.prepare('SELECT count(*) AS n FROM payout_proofs').first('n')).toBe(0);
        expect(await local.prepare('SELECT counter FROM payout_passkey_counters').first('counter')).toBe(1);
        expect(reads).toBe(1);
    } finally { await mf.dispose(); }
}, 20_000);
