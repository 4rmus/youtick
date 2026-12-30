import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions, Log, LogLevel } from 'miniflare';
import { expect, it } from 'vitest';
import { sealRoot, restoreRoot } from '../scripts/managed-backup.mjs';
import { handleRecovery } from './managed-recovery';
import { privateNonce } from '../../../protocol/youtick-market-v2/private-login';

// Run both entry points and the real SQLite-backed Durable Object entirely inside workerd.
it('recovers existing Google and passkey cards through a private binding without RPC or cross-account access', async () => {
    const template = readFileSync(new URL('../wrangler.managed.toml', import.meta.url), 'utf8');
    expect(template).toMatch(/workers_dev = false\npreview_urls = false/);
    expect(template).toMatch(/\[observability\]\nenabled = false/);
    expect(template).toContain('PRIVATE_LOGIN_ENABLED = "false"');
    expect(template).not.toMatch(/routes?\s*=|RELAYER_PRIVATE_KEY|ACCOUNT_ID|OPERATOR|\[\[services\]\]/);
    const buildWorker = async (name, node = false) => {
        const result = await build({ entryPoints: [fileURLToPath(new URL('./' + name + '.ts', import.meta.url))],
            bundle: true, write: false, platform: 'browser', format: 'esm',
            banner: node ? { js: "import {createRequire} from 'node:module'; const require=createRequire('file:///index.js');" } : {},
            external: ['cloudflare:workers', 'node:*'], alias: { util: 'node:util' } });
        return result.outputFiles[0].text;
    };
    const [relayer, recovery] = await Promise.all([buildWorker('index', true), buildWorker('managed-recovery')]);
    expect(recovery).not.toMatch(/RELAYER_PRIVATE_KEY|PAYMENT_OPERATOR|ft_transfer|request_key|viewer-gate/);
    expect(relayer).not.toContain('PRIVATE_TICKET_KEY_V1');
    const sha = value => createHash('sha256').update(value).digest('hex');
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const root = randomBytes(32);
    const fingerprint = sha(root);
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const issuer = 'https://login.testnet.fast-auth.com/';
    const origin = 'https://viewer.test';
    const market = 'market.testnet';
    const shared = { PRIVATE_LOGIN_ENABLED: 'true', NEAR_NETWORK: 'testnet', MARKET_V2_CONTRACT_ID: market,
        NEAR_AUTH_CLIENT_ID: 'test', PRIVATE_TICKET_FINGERPRINT: fingerprint, ALLOWED_ORIGINS: origin };
    let reads = 0, unexpected = 0;
    const blocked = () => { unexpected++; return new Response(null, { status: 403 }); };
    const defaults = { modules: true, compatibilityDate: '2024-09-23' };
    const { KeyPair } = await import('near-api-js');
    const workers = [
        { ...defaults, name: 'relayer', script: relayer, compatibilityFlags: ['nodejs_compat', 'handle_cross_request_promise_resolution'],
            bindings: { ...shared, RELAYER_ENABLED: 'true', RELAYER_MUTATIONS_ENABLED: 'true', NEAR_RPC_URL: 'https://rpc.invalid',
                RELAYER_ACCOUNT_ID: 'relay.testnet', RELAYER_PRIVATE_KEY: KeyPair.fromRandom('ed25519').toString(),
                USDC_CONTRACT_ID: 'usdc.testnet', RELAYER_ADMIN_TOKEN: randomBytes(32).toString('hex'),
                DAILY_DEVICE_LIMIT: '10', TICKET_DAILY_DEVICE_LIMIT: '6', ACCOUNT_FUNDING_YOCTO: '1', MAX_STORAGE_DEPOSIT_YOCTO: '1',
                DAILY_ACCOUNT_LIMIT: '1', DAILY_CKD_LIMIT: '1', IDENTITY_DAILY_CKD_LIMIT: '1', DAILY_INVITE_USDC_MICRO_LIMIT: '1',
                DAILY_PURCHASE_LIMIT: '1', IDENTITY_DAILY_PURCHASE_LIMIT: '1', DAILY_UPLOAD_LIMIT: '1',
                IDENTITY_DAILY_UPLOAD_LIMIT: '1', INVITE_AMOUNTS_USDC_MICRO: '1', INVITE_TTL_DAYS: '1' },
            durableObjects: { RELAYER_CONTROL: { className: 'RelayerControl', useSQLite: true } },
            serviceBindings: { PRIVATE_TICKET_RECOVERY: 'recovery' }, outboundService: blocked },
        { ...defaults, name: 'recovery', script: recovery, compatibilityFlags: ['handle_cross_request_promise_resolution'],
            bindings: { ...shared, PRIVATE_TICKET_KEY_V1: root.toString('hex') },
            outboundService: request => {
                if (request.url !== issuer + '.well-known/jwks.json') return blocked();
                reads++;
                return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' }] });
            } },
    ];
    const mf = new Miniflare({ ...convertV4MiniflareOptions({ workers, cf: false, host: '127.0.0.1', port: 0,
        log: new Log(LogLevel.ERROR) }), enableDevRegistry: false });
    try {
        const app = await mf.ready;
        const post = body => fetch(new URL('/v1/private-login', app), { method: 'POST', headers: {
            Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        expect((await post({})).status).toBe(400);
        async function request(sub, claims = {}) {
            const verifier = randomBytes(32).toString('hex');
            const device = randomBytes(32).toString('hex');
            const nonce = await privateNonce({ network: 'testnet', market, origin, verifier, fingerprint, device });
            const iat = Math.floor(Date.now() / 1000);
            const payload = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode({
                iss: issuer, aud: 'test', sub, nonce, iat, auth_time: iat, exp: iat + 600, ...claims,
            });
            const token = payload + '.' + sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url');
            return { id_token: token, verifier, fingerprint, device_key_hash: device, invite: false };
        }
        const ids = new Set();
        for (const sub of ['google-oauth2|fixture', 'webauthn|fixture']) {
            const legacy = createHmac('sha256', root).update(JSON.stringify(['youtick.private.ticket.v1', 'testnet',
                market, sha('youtick-relayer-identity|' + issuer + '|' + sub)])).digest('hex');
            for (let browser = 0; browser < 2; browser++) {
                const body = await request(sub);
                const replies = await Promise.all([post(body), post(body)]);
                expect(replies.map(r => r.status).sort()).toEqual([200, 401]);
                const success = replies.find(r => r.ok);
                expect(success.headers.get('cache-control')).toBe('no-store');
                const grant = await success.json();
                expect(Object.keys(grant).sort()).toEqual(['device_session', 'ticket_key']);
                expect(grant.ticket_key === legacy).toBe(true);
                ids.add(sha(grant.ticket_key));
                expect(Object.keys(await replies.find(r => !r.ok).json())).toEqual(['error']);
            }
        }
        expect(ids.size).toBe(2);
        for (const claims of [{ aud: 'other' }, { iss: 'https://accounts.google.com' }, { auth_time: undefined },
            { auth_time: 1 }, { fatxn: [1] }, { nonce: 'other' }]) {
            expect((await post(await request('viewer', claims))).status).toBe(401);
        }
        expect(reads).toBe(1);
        expect(unexpected).toBe(0);
    } finally {
        root.fill(0);
        await mf.dispose();
    }
}, 20_000);

it('restores both pinned generations without silently changing the original card library', async () => {
    const issuer = 'https://login.testnet.fast-auth.com/', clientId = 'test', origin = 'https://app.test';
    const market = 'market.testnet', network = 'testnet', sub = 'webauthn|test';
    const hash = input => createHash('sha256').update(input).digest('hex');
    const original = [randomBytes(32), randomBytes(32)];
    const records = original.map(root => ({ issuer, clientId, market, network, fingerprint: hash(root) }));
    const pin = hash(JSON.stringify(['youtick.private.roots.v2', ...records.map(row => row.fingerprint)]));
    const wrapping = [randomBytes(32), randomBytes(32)];
    const saved = await Promise.all(original.map((root, i) => sealRoot(root, wrapping[i], records[i])));
    const expected = original.map((root, i) => createHmac('sha256', root).update(JSON.stringify([
        'youtick.private.ticket.v' + (i + 1), network, market, hash('youtick-relayer-identity|' + issuer + '|' + sub),
    ])).digest('hex'));
    original.forEach(key => key.fill(0));
    const restored = await Promise.all(saved.map((entry, i) => restoreRoot(entry, wrapping[i], records[i])));
    const run = async (first, second) => {
        const verifier = randomBytes(32).toString('hex');
        const nonce = await privateNonce({ network, market, origin, verifier, fingerprint: pin });
        const now = Math.floor(Date.now() / 1000);
        return handleRecovery(new Request('https://recovery/private-login', {
            method: 'POST', headers: { Origin: origin, 'X-Client': clientId, 'X-Market': market, 'X-Fingerprint': pin },
            body: JSON.stringify({ verifier, fingerprint: pin, invite: false, id_token: 'fixture' }),
        }), {
            PRIVATE_LOGIN_ENABLED: 'true', NEAR_NETWORK: network, NEAR_AUTH_CLIENT_ID: clientId,
            MARKET_V2_CONTRACT_ID: market, ALLOWED_ORIGINS: origin, PRIVATE_TICKET_FINGERPRINT: pin,
            PRIVATE_TICKET_KEY_V1: first?.toString('hex'), PRIVATE_TICKET_KEY_V2: second?.toString('hex'),
        }, { verify: async () => ({ iss: issuer, sub, iat: now, authTime: now, exp: now + 300, nonce, fatxn: null }) });
    };
    try {
        const grant = await (await run(...restored)).json();
        expect(grant.ticket_key_v1 === expected[0] && grant.ticket_key_v2 === expected[1]).toBe(true);
        expect((await run(restored[0])).status).toBe(503);
        expect((await run(undefined, restored[1])).status).toBe(503);
        expect((await run(restored[1], restored[0])).status).toBe(503);
    } finally {
        for (const key of [...wrapping, ...restored]) key.fill(0);
    }
});
