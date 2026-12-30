import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
    ACCEPTANCE_ORIGIN, CLEENG_SANDBOX_PUBLISHER_ID, COMPONENTS, MEDIA_ACCOUNT, PAYMENT_OPERATOR, READ_MODEL_D1_NAME, READ_MODEL_START_BLOCK_HEIGHT,
    base58Decode, base58Encode, componentHost, deployRelease, mediaAccount, nearPublicKey, paymentsD1Id, preflight, readModelD1Id, releaseSecrets,
    releaseVars, sanitizeWranglerConfig, smoke, setMediaAccountOverride, uploadProfileHashAllowlist, validateRpcUrl, workersDevHost, wranglerArgs,
} from './v2-testnet-release.mjs';

const SHA = 'a'.repeat(40);
const D1_ID = '0123abcd-4567-89ef-0123-456789abcdef';
const MARKET_V2 = COMPONENTS['read-model'].vars.READ_MODEL_CONTRACT_ID;
// The committed MEDIA_ACCOUNT carries the unregistered-subdomain sentinel until the owner's M1.5-G2 commit;
// these tests stand in a registered subdomain and check the sentinel on its own.
const MEDIA_SUBDOMAIN = 'youtick-media-test';
const READ_MODEL_HOST = `youtick-market-read-model-v2-testnet.${MEDIA_SUBDOMAIN}.workers.dev`;
setMediaAccountOverride({ workersSubdomain: MEDIA_SUBDOMAIN });

function nearKeyPair() {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
    const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
    return { secret: `ed25519:${base58Encode(Buffer.concat([seed, pub]))}`, public: `ed25519:${base58Encode(pub)}`, seed, pub };
}

const relayerKey = nearKeyPair();
const vatKey = nearKeyPair();
const cardKey = nearKeyPair();
const CARD_SECRETS = {
    PAYMENT_OPERATOR_PRIVATE_KEY: cardKey.secret, CARD_REFERENCE_SECRET: 'f'.repeat(64),
    CLEENG_PUBLISHER_TOKEN: 'cleeng-publisher-token-value', CLEENG_WEBHOOK_SECRET: 'whsec_PkPHH0UXY0ynbFB8jcyBjgI6VwN/y2vh+JdxD7QZtSA=',
};
const CARD_KEY_SCOPE = { FunctionCall: { allowance: '1000000000000000000000000', receiver_id: 'v2-market-261215.youtick-dev-v3.testnet', method_names: ['issue_card_ticket', 'void_card_ticket'] } };

function env(overrides = {}) {
    return {
        CLOUDFLARE_ACCOUNT_ID: 'c'.repeat(32), CLOUDFLARE_API_TOKEN: 'cf-token',
        MEDIA_CLOUDFLARE_ACCOUNT_ID: MEDIA_ACCOUNT.accountId, MEDIA_CLOUDFLARE_API_TOKEN: 'media-cf-token',
        NEAR_RPC_URL: 'https://rpc.testnet.example-provider.net/key',
        RELAYER_PRIVATE_KEY: relayerKey.secret, RELAYER_ADMIN_TOKEN: 'A'.repeat(48), REFUND_ADMIN_TOKEN: 'B'.repeat(48), VAT_SIGNER_PRIVATE_KEY: vatKey.secret,
        ...overrides,
    };
}

function jsonResponse(status, body, headers = {}) {
    return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
}

/** A chain and three deployed Workers; `workers` decides how each host answers. */
function fakeFetch({
    vatOnChain = vatKey.public, relayerKeyOnChain = true, chainId = 'testnet', workers = 'acceptance', card = 'off', cardPermission = CARD_KEY_SCOPE,
    devices = 'on', privateLogin = false,
} = {}) {
    const calls = [];
    const impl = async (url, init = {}) => {
        calls.push({ url, init });
        if (url.startsWith('https://rpc.')) {
            const body = JSON.parse(init.body);
            if (body.method === 'status') return jsonResponse(200, { result: { chain_id: chainId } });
            if (body.params.request_type === 'view_access_key' && body.params.account_id === PAYMENT_OPERATOR) {
                return jsonResponse(200, cardPermission && body.params.public_key === cardKey.public
                    ? { result: { permission: cardPermission } } : { error: { cause: { name: 'UNKNOWN_ACCESS_KEY' } } });
            }
            if (body.params.request_type === 'view_access_key') {
                return jsonResponse(200, relayerKeyOnChain && body.params.public_key === relayerKey.public
                    ? { result: { permission: 'FullAccess' } } : { error: { cause: { name: 'UNKNOWN_ACCESS_KEY' } } });
            }
            return jsonResponse(200, { result: { result: [...Buffer.from(JSON.stringify(vatOnChain))] } });
        }
        const { hostname } = new URL(url);
        const component = Object.keys(COMPONENTS).find((name) => componentHost(COMPONENTS[name]) === hostname);
        if (!component) throw new TypeError(`fetch failed: unknown host ${hostname}`);
        if (component === 'read-model') {
            return jsonResponse(200, workers === 'closed' ? { status: 'ok', stage: 'DISABLED' } : {
                status: 'ok', stage: 'ENABLED', versionId: 'v-3', network: 'testnet', contractId: MARKET_V2,
                startBlockHeight: READ_MODEL_START_BLOCK_HEIGHT, ingestionEnabled: true, backfillEnabled: false,
            });
        }
        if (workers === 'closed') return jsonResponse(503, { error: COMPONENTS[component].disabledError });
        if (new URL(url).pathname === '/webhooks/card') {
            return card === 'sandbox' ? jsonResponse(401, { error: 'invalid_webhook' }) : jsonResponse(503, { error: 'card_path_disabled' });
        }
        if (new URL(url).pathname === '/v1/payout-review') return jsonResponse(503, { error: 'review_unavailable' });
        const origin = init.headers?.Origin;
        if (origin !== ACCEPTANCE_ORIGIN && !(workers === 'preview' && origin === 'https://preview.youtick.net')) return jsonResponse(403, { error: 'origin_denied' });
        if (init.method === 'OPTIONS') return jsonResponse(204, undefined, { 'Access-Control-Allow-Origin': origin });
        if (component === 'relayer' && privateLogin) {
            if (url.endsWith('/v1/ckd')) return jsonResponse(503, { error: 'public_login_disabled' });
            if (url.endsWith('/v1/purchases')) return jsonResponse(503, { error: 'crypto_tickets_disabled' });
            if (url.endsWith('/v1/private-login')) return jsonResponse(400, { error: 'invalid_request' });
        }
        if (component === 'relayer' && new URL(url).pathname === '/v1/devices/status') {
            return devices === 'on' ? jsonResponse(404, { error: 'device_request_not_found' }) : jsonResponse(503, { error: 'devices_disabled' });
        }
        return jsonResponse(404, { error: 'publication_not_found' }, { 'Access-Control-Allow-Origin': origin });
    };
    return { impl, calls };
}

function fakeRunner(record) {
    return (cloudflare, tempRoot) => async (args) => {
        const secretsFile = args[args.indexOf('--secrets-file') + 1];
        record.push({ args, secrets: JSON.parse(await readFile(secretsFile, 'utf8')), tempRoot, cloudflare });
        return { type: 'deploy', worker_name: args[args.indexOf('--name') + 1], version_id: `v-${record.length}` };
    };
}

test('the repository wrangler configs sanitize to index.js, workers.dev only for the read model and no RPC URL var', async () => {
    for (const [component, spec] of Object.entries(COMPONENTS)) {
        const source = await readFile(new URL(`../${spec.dir}/wrangler.toml`, import.meta.url), 'utf8');
        const config = sanitizeWranglerConfig(source, component, { d1Id: D1_ID });
        // M1.5: the read model serves from the media account's workers.dev host; the others from their domain.
        const workersDev = component === 'read-model' ? 'true' : 'false';
        assert.match(config, new RegExp(`^main = "index\\.js"\\nworkers_dev = ${workersDev}\\npreview_urls = false$`, 'm'));
        assert.equal(config.match(/^workers_dev\s*=/gm).length, 1);
        assert.equal(config.match(/^preview_urls\s*=/gm).length, 1);
        assert.doesNotMatch(config, /^routes?\s*=/m);
        assert.doesNotMatch(config, /^NEAR_RPC_URL\s*=/m);
        assert.doesNotMatch(config, /src\/index\.ts|worker\.mjs/);
        // Every remaining placeholder is replaced by a release var.
        for (const [, key] of config.matchAll(/^([A-Z0-9_]+)\s*=\s*"[^"]*<[^"]*"$/gm)) assert.ok(Object.hasOwn(spec.vars, key), key);
        if (component === 'read-model') {
            // The V2 instance keeps the one-minute cron and gets its own database, never the V1 testnet one.
            assert.match(config, /^crons = \["\* \* \* \* \*"\]$/m);
            assert.match(config, /^binding = "MARKET_READ_MODEL"$/m);
            assert.match(config, new RegExp(`^database_name = "${READ_MODEL_D1_NAME}"$`, 'm'));
            assert.match(config, new RegExp(`^database_id = "${D1_ID}"$`, 'm'));
            assert.doesNotMatch(config, /50b1e14f|read-model-v1-testnet/);
        } else if (component === 'payment-service') {
            // The refund inbox gets the V2 payments database; the all-zero placeholder never ships.
            assert.match(config, /^binding = "REFUNDS"$/m);
            assert.match(config, /^database_name = "youtick-payments-v2-testnet"$/m);
            assert.match(config, new RegExp(`^database_id = "${D1_ID}"$`, 'm'));
            assert.match(config, /^migrations_dir = "migrations"$/m);
            // The card operator ships with every release; it does nothing until the card path is on.
            assert.match(config, /^\[\[durable_objects\.bindings\]\]\nname = "CARD_OPERATOR"\nclass_name = "CardOperator"$/m);
            assert.match(config, /^new_sqlite_classes = \["CardOperator"\]$/m);
            assert.match(config, /^crons = \["\*\/5 \* \* \* \*"\]$/m);
            assert.doesNotMatch(config, /00000000-0000/);
        } else {
            assert.doesNotMatch(config, /d1_databases/);
        }
    }
    const readModel = await readFile(new URL('../read-model/wrangler.toml', import.meta.url), 'utf8');
    assert.throws(() => sanitizeWranglerConfig(readModel, 'read-model'), /read_model_d1_id_invalid/);
    assert.throws(() => sanitizeWranglerConfig(readModel, 'read-model', { d1Id: '50b1e14f-2b06-444b-98cf-b828f11277ef' }), /read_model_d1_is_v1/);
    assert.throws(() => sanitizeWranglerConfig('main = "x"\n[[d1_databases]]\nbinding = "X"\n', 'relayer'), /config_binding_unexpected/);
    assert.throws(() => sanitizeWranglerConfig('main = "x"\n[vars]\n', 'read-model', { d1Id: D1_ID }), /config_d1_missing/);
    assert.equal(readModelD1Id(D1_ID), D1_ID);
    const payments = await readFile(new URL('../workers/payment-service/wrangler.toml', import.meta.url), 'utf8');
    assert.throws(() => sanitizeWranglerConfig(payments, 'payment-service'), /payments_d1_id_invalid/);
    assert.throws(() => sanitizeWranglerConfig(payments, 'payment-service', { d1Id: '00000000-0000-0000-0000-000000000000' }), /payments_d1_id_invalid/);
    assert.throws(() => paymentsD1Id('50b1e14f-2b06-444b-98cf-b828f11277ef'), /payments_d1_is_v1_read_model/);
    assert.equal(paymentsD1Id(D1_ID), D1_ID);
    assert.throws(() => sanitizeWranglerConfig('main = "x"\n[vars]\nNEW_ID = "<replace-me>"\n', 'relayer'), /config_placeholder_NEW_ID/);
    assert.throws(() => sanitizeWranglerConfig('main = "x"\n[vars]\nRELAYER_PRIVATE_KEY = "ed25519:x"\n', 'relayer'), /config_secret_in_vars/);
    assert.throws(() => sanitizeWranglerConfig('main = "x"\nworkers_dev = true\n', 'relayer'), /config_routing_unexpected/);
    assert.throws(() => sanitizeWranglerConfig('main = "x"\nworkers_dev = true\n', 'payment-service', { d1Id: D1_ID }), /config_routing_unexpected/);
    assert.throws(() => sanitizeWranglerConfig('main = "x"\npreview_urls = true\n', 'read-model', { d1Id: D1_ID }), /config_routing_unexpected/);
    assert.throws(() => sanitizeWranglerConfig('main = "x"\nroutes = []\n', 'read-model', { d1Id: D1_ID }), /config_routing_unexpected/);
    assert.throws(() => sanitizeWranglerConfig('[vars]\n', 'relayer'), /config_main_missing/);
});

test('closed mode turns every Worker flag off and acceptance turns it on; public vars are fixed', () => {
    assert.deepEqual(releaseVars('relayer', 'closed'), {
        ...COMPONENTS.relayer.vars, RELAYER_ENABLED: 'false', RELAYER_MUTATIONS_ENABLED: 'false',
    });
    assert.equal(releaseVars('payment-service', 'acceptance').PAYMENT_SERVICE_ENABLED, 'true');
    assert.deepEqual(releaseVars('read-model', 'acceptance'), {
        ...COMPONENTS['read-model'].vars, READ_MODEL_ENABLED: 'true', READ_MODEL_INGESTION_ENABLED: 'true',
    });
    assert.equal(releaseVars('read-model', 'closed').READ_MODEL_INGESTION_ENABLED, 'false');
    assert.equal(COMPONENTS['read-model'].vars.READ_MODEL_WEB_ORIGIN, ACCEPTANCE_ORIGIN);
    assert.equal(MARKET_V2, 'v2-market-261215.youtick-dev-v3.testnet');
    assert.equal(COMPONENTS.relayer.vars.RELAYER_ACCOUNT_ID, 'v2-relayer-261215.youtick-dev-v3.testnet');
    assert.equal(COMPONENTS.relayer.vars.MARKET_V2_CONTRACT_ID, MARKET_V2);
    assert.equal(COMPONENTS['payment-service'].vars.MARKET_V2_CONTRACT_ID, MARKET_V2);
    assert.equal(COMPONENTS.relayer.vars.CKD_GATE_ACCOUNT_IDS, 'v2-ckd-gate-261215.youtick-dev-v3.testnet');
    // Device links (O12) are on in both modes' config; `closed` still turns the whole relayer off.
    assert.deepEqual([COMPONENTS.relayer.vars.DAILY_DEVICE_LIMIT, COMPONENTS.relayer.vars.TICKET_DAILY_DEVICE_LIMIT], ['1000', '6']);
    assert.throws(() => releaseVars('relayer', 'open'), /mode_invalid/);
    const args = wranglerArgs('relayer', '/r', SHA, 'acceptance');
    assert.deepEqual(args.slice(0, 9), ['deploy', '/r/relayer/index.js', '--no-bundle', '--config', '/r/relayer/wrangler.toml',
        '--name', 'youtick-relayer-v2-testnet', '--domain', 'relayer-v2-testnet.youtick.net']);
    assert.ok(args.includes(`ALLOWED_ORIGINS:${ACCEPTANCE_ORIGIN}`));
    assert.ok(!args.some((arg) => /PRIVATE_KEY|ADMIN_TOKEN|NEAR_RPC_URL/.test(arg)));
    assert.deepEqual(wranglerArgs('payment-service', '/r', SHA, 'closed').slice(5, 9),
        ['--name', 'youtick-payment-service-v2-testnet', '--domain', 'pay-v2-testnet.youtick.net']);
    // The read model has no custom domain: its config's workers_dev = true is where it serves.
    const readModel = wranglerArgs('read-model', '/r', SHA, 'acceptance');
    assert.deepEqual(readModel.slice(0, 8), ['deploy', '/r/read-model/index.js', '--no-bundle', '--config', '/r/read-model/wrangler.toml',
        '--name', 'youtick-market-read-model-v2-testnet', '--var']);
    assert.ok(!readModel.includes('--domain'));
});

test('media account: the read model, and only it, lives there; the sentinel subdomain refuses every media host', () => {
    assert.deepEqual(Object.entries(COMPONENTS).filter(([, spec]) => spec.account === 'media').map(([name]) => name), ['read-model']);
    assert.equal(COMPONENTS['read-model'].domain, undefined);
    assert.equal(COMPONENTS.relayer.domain, 'relayer-v2-testnet.youtick.net');
    assert.equal(COMPONENTS['payment-service'].domain, 'pay-v2-testnet.youtick.net');
    assert.equal(MEDIA_ACCOUNT.accountId, '6caaaf27c430b5da0ce18f68f35c1dcb');
    assert.equal(componentHost(COMPONENTS['read-model']), READ_MODEL_HOST);
    assert.equal(componentHost(COMPONENTS.relayer), 'relayer-v2-testnet.youtick.net');
    try {
        setMediaAccountOverride(null);
        if (MEDIA_ACCOUNT.workersSubdomain === '<register-on-the-media-account>') {
            assert.throws(() => mediaAccount(), /media_account_unconfigured/);
            assert.throws(() => componentHost(COMPONENTS['read-model']), /media_account_unconfigured/);
        } else {
            assert.equal(mediaAccount(), MEDIA_ACCOUNT);
        }
        // The custom-domain components never need the media account.
        assert.equal(componentHost(COMPONENTS.relayer), 'relayer-v2-testnet.youtick.net');
        for (const fields of [
            { workersSubdomain: 'Upper' }, { workersSubdomain: '-edge' }, { workersSubdomain: 'a.b' }, { workersSubdomain: '' },
            { accountId: '0'.repeat(32) }, { accountId: 'x'.repeat(32) }, { accountId: 'a'.repeat(31) },
        ]) {
            setMediaAccountOverride({ workersSubdomain: MEDIA_SUBDOMAIN, ...fields });
            assert.throws(() => workersDevHost('w'), /media_account_unconfigured/, JSON.stringify(fields));
        }
    } finally {
        setMediaAccountOverride({ workersSubdomain: MEDIA_SUBDOMAIN });
    }
});

test('NEAR keys: base58 round trip, public key derived from the seed, mismatched halves refused', () => {
    assert.deepEqual([...base58Decode(base58Encode(Uint8Array.from([0, 0, 1, 255])))], [0, 0, 1, 255]);
    assert.equal(nearPublicKey(relayerKey.secret), relayerKey.public);
    const forged = `ed25519:${base58Encode(Buffer.concat([relayerKey.seed, vatKey.pub]))}`;
    assert.throws(() => nearPublicKey(forged), /near_secret_key_mismatch/);
    assert.throws(() => nearPublicKey('ed25519:short'), /near_secret_key_invalid/);
});

test('secrets: Cloudflare, admin token and RPC URL are validated', () => {
    assert.equal(releaseSecrets(env()).relayerPublicKey, relayerKey.public);
    assert.throws(() => releaseSecrets(env({ CLOUDFLARE_ACCOUNT_ID: 'x' })), /cloudflare_credentials_invalid/);
    // The default pair must not be the media account: the relayer and the payment service stay where they are.
    assert.throws(() => releaseSecrets(env({ CLOUDFLARE_ACCOUNT_ID: MEDIA_ACCOUNT.accountId })), /cloudflare_default_account_is_media/);
    // The media pair is only read here; deployRelease checks it when it reaches the read model.
    assert.deepEqual(releaseSecrets(env({ MEDIA_CLOUDFLARE_ACCOUNT_ID: undefined, MEDIA_CLOUDFLARE_API_TOKEN: undefined })).mediaCloudflare,
        { accountId: undefined, apiToken: undefined });
    assert.throws(() => releaseSecrets(env({ RELAYER_ADMIN_TOKEN: 'short' })), /relayer_admin_token_invalid/);
    assert.throws(() => releaseSecrets(env({ REFUND_ADMIN_TOKEN: undefined })), /refund_admin_token_invalid/);
    assert.throws(() => releaseSecrets(env({ REFUND_ADMIN_TOKEN: 'A'.repeat(48) })), /admin_tokens_must_differ/);
    for (const url of ['http://rpc.example.net', 'https://<replace-with-rpc>', 'https://rpc.testnet.near.org', 'https://u:p@rpc.x.net']) {
        assert.throws(() => validateRpcUrl(url), /near_rpc_url_invalid/, url);
    }
});

test('acceptance deploy: preflight, one deploy per Worker with its own secrets, smoke and a PASS receipt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'v2-release-test-'));
    const receiptPath = join(dir, 'receipt.json');
    const record = [];
    const { impl } = fakeFetch();
    const receipt = await deployRelease({
        sha: SHA, releaseDir: '/r', receiptPath, mode: 'acceptance', env: env(), fetchImpl: impl,
        sleep: async () => {}, makeRunner: fakeRunner(record),
    });
    assert.equal(receipt.status, 'PASS');
    assert.deepEqual(receipt.workers.map((w) => [w.worker, w.status, w.version_id]), [
        ['youtick-relayer-v2-testnet', 'VERIFIED', 'v-1'], ['youtick-payment-service-v2-testnet', 'VERIFIED', 'v-2'],
        ['youtick-market-read-model-v2-testnet', 'VERIFIED', 'v-3'],
    ]);
    assert.equal(receipt.workers[0].smoke.unknown_device_request_status, 404);
    assert.equal(receipt.workers[1].smoke.unknown_publication_status, 404);
    assert.equal(receipt.workers[1].smoke.card_webhook_status, 503);
    assert.equal(receipt.card, 'off');
    assert.deepEqual(receipt.workers[2].smoke, { health_status: 200, stage: 'ENABLED', ingestion_enabled: true });
    assert.deepEqual(Object.keys(record[0].secrets).sort(), ['NEAR_RPC_URL', 'PRIVATE_TICKET_KEY_V1', 'RELAYER_ADMIN_TOKEN', 'RELAYER_PRIVATE_KEY']);
    assert.equal(record[0].secrets.PRIVATE_TICKET_KEY_V1, 'disabled');
    assert.deepEqual(Object.keys(record[1].secrets).sort(), ['NEAR_RPC_URL', 'REFUND_ADMIN_TOKEN', 'VAT_SIGNER_PRIVATE_KEY']);
    assert.deepEqual(record[2].secrets, { READ_MODEL_NEAR_RPC_URL: 'https://rpc.testnet.example-provider.net/key' });
    // The relayer and the payment service deploy with the default account, the read model with the media one.
    assert.deepEqual(record.map((r) => r.cloudflare), [
        { accountId: 'c'.repeat(32), apiToken: 'cf-token' }, { accountId: 'c'.repeat(32), apiToken: 'cf-token' },
        { accountId: MEDIA_ACCOUNT.accountId, apiToken: 'media-cf-token' },
    ]);
    assert.equal(record[0].tempRoot, record[1].tempRoot);
    assert.notEqual(record[0].tempRoot, record[2].tempRoot);
    assert.deepEqual(receipt.workers.map((w) => [w.account, w.host]), [
        ['default', 'relayer-v2-testnet.youtick.net'], ['default', 'pay-v2-testnet.youtick.net'], ['media', READ_MODEL_HOST],
    ]);
    const written = await readFile(receiptPath, 'utf8');
    for (const secret of [relayerKey.secret, vatKey.secret, 'A'.repeat(48), 'B'.repeat(48), 'cf-token', 'example-provider']) assert.ok(!written.includes(secret));
    for (const r of record) await assert.rejects(readdir(r.tempRoot), /ENOENT/);
});

test('a missing or wrong media pair stops the release before the preflight and any wrangler call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'v2-release-test-'));
    for (const [overrides, error] of [
        [{ MEDIA_CLOUDFLARE_ACCOUNT_ID: undefined, MEDIA_CLOUDFLARE_API_TOKEN: undefined }, /media_credentials_missing/],
        [{ MEDIA_CLOUDFLARE_API_TOKEN: ' ' }, /media_credentials_missing/],
        [{ MEDIA_CLOUDFLARE_ACCOUNT_ID: 'c'.repeat(32) }, /cloudflare_account_not_media/],
        [{ MEDIA_CLOUDFLARE_ACCOUNT_ID: 'd'.repeat(32) }, /cloudflare_account_not_media/],
    ]) {
        const receiptPath = join(dir, `r-${Object.values(overrides).join('-')}.json`);
        const record = [];
        const { impl, calls } = fakeFetch();
        await assert.rejects(deployRelease({
            sha: SHA, releaseDir: '/r', receiptPath, mode: 'acceptance', env: env(overrides), fetchImpl: impl,
            sleep: async () => {}, makeRunner: fakeRunner(record),
        }), error, JSON.stringify(overrides));
        assert.equal(record.length, 0);
        assert.equal(calls.length, 0);
        await assert.rejects(readFile(receiptPath, 'utf8'), /ENOENT/);
    }
});

test('the sentinel subdomain stops the release before the preflight and any wrangler call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'v2-release-test-'));
    const record = [];
    const { impl, calls } = fakeFetch({ workers: 'closed' });
    try {
        setMediaAccountOverride({ workersSubdomain: '<register-on-the-media-account>' });
        await assert.rejects(deployRelease({
            sha: SHA, releaseDir: '/r', receiptPath: join(dir, 'r.json'), mode: 'closed', env: env(), fetchImpl: impl,
            sleep: async () => {}, makeRunner: fakeRunner(record),
        }), /media_account_unconfigured/);
        // The account id alone does not need the subdomain: the default-account guard still works.
        assert.throws(() => releaseSecrets(env({ CLOUDFLARE_ACCOUNT_ID: MEDIA_ACCOUNT.accountId })), /cloudflare_default_account_is_media/);
    } finally {
        setMediaAccountOverride({ workersSubdomain: MEDIA_SUBDOMAIN });
    }
    assert.equal(record.length, 0);
    assert.equal(calls.length, 0);
});

test('closed deploy expects 503 from both Workers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'v2-release-test-'));
    const { impl } = fakeFetch({ workers: 'closed' });
    const receipt = await deployRelease({
        sha: SHA, releaseDir: '/r', receiptPath: join(dir, 'r.json'), mode: 'closed', env: env(), fetchImpl: impl,
        sleep: async () => {}, makeRunner: fakeRunner([]),
    });
    assert.deepEqual(receipt.workers.map((w) => w.smoke.closed_status), [503, 503, 200]);
    assert.equal(receipt.workers[2].smoke.stage, 'DISABLED');
});

test('preflight refuses keys the chain does not hold, before any wrangler call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'v2-release-test-'));
    for (const [options, error] of [
        [{ vatOnChain: nearKeyPair().public }, /vat_key_not_registered/],
        [{ relayerKeyOnChain: false }, /relayer_key_not_on_chain/],
        [{ chainId: 'mainnet' }, /rpc_network/],
    ]) {
        const record = [];
        await assert.rejects(deployRelease({
            sha: SHA, releaseDir: '/r', receiptPath: join(dir, 'r.json'), mode: 'acceptance', env: env(),
            fetchImpl: fakeFetch(options).impl, sleep: async () => {}, makeRunner: fakeRunner(record),
        }), error);
        assert.equal(record.length, 0);
    }
});

test('a failing smoke marks the receipt FAILED and stops before the next Worker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'v2-release-test-'));
    const receiptPath = join(dir, 'r.json');
    const record = [];
    await assert.rejects(deployRelease({
        sha: SHA, releaseDir: '/r', receiptPath, mode: 'acceptance', env: env(),
        fetchImpl: fakeFetch({ workers: 'closed' }).impl, sleep: async () => {}, makeRunner: fakeRunner(record),
    }), /relayer_smoke_cors_503/);
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
    assert.equal(receipt.status, 'FAILED');
    assert.deepEqual(receipt.workers.map((w) => w.status), ['DEPLOYED']);
    assert.equal(record.length, 1);
});

test('an acceptance relayer without the device routes fails its smoke', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'v2-release-test-'));
    const record = [];
    await assert.rejects(deployRelease({
        sha: SHA, releaseDir: '/r', receiptPath: join(dir, 'r.json'), mode: 'acceptance', env: env(),
        fetchImpl: fakeFetch({ devices: 'off' }).impl, sleep: async () => {}, makeRunner: fakeRunner(record),
    }), /relayer_smoke_devices_503/);
    assert.equal(record.length, 1);
});

test('the card path is its own switch, acceptance only, with the sandbox publisher and the operator', () => {
    assert.equal(releaseVars('payment-service', 'acceptance').CARD_PATH_ENABLED, 'false');
    assert.equal(releaseVars('payment-service', 'closed').CARD_PATH_ENABLED, 'false');
    assert.deepEqual(releaseVars('payment-service', 'acceptance', 'sandbox'), {
        ...COMPONENTS['payment-service'].vars, PAYMENT_SERVICE_ENABLED: 'true', CARD_PATH_ENABLED: 'true',
        CARD_PAYOUTS_ENABLED: 'false',
        PAYMENT_OPERATOR_ID: 'v2-payments-261215.youtick-dev-v3.testnet', CLEENG_ENVIRONMENT: 'sandbox', CLEENG_PUBLISHER_ID: CLEENG_SANDBOX_PUBLISHER_ID,
    });
    assert.equal(releaseVars('relayer', 'acceptance', 'sandbox').CARD_PATH_ENABLED, undefined);
    assert.throws(() => releaseVars('payment-service', 'closed', 'sandbox'), /card_path_requires_acceptance/);
    assert.throws(() => releaseVars('payment-service', 'acceptance', 'production'), /card_path_invalid/);
    const args = wranglerArgs('payment-service', '/r', SHA, 'acceptance', 'sandbox');
    assert.ok(args.includes('CARD_PATH_ENABLED:true'));
    assert.ok(!args.some((arg) => /whsec_|cleeng-publisher-token|PRIVATE_KEY:/.test(arg)));
    // Card secrets are required only with the card path, and checked.
    assert.deepEqual(releaseSecrets(env()).cardOperatorPublicKeys, []);
    assert.deepEqual(releaseSecrets(env(CARD_SECRETS), 'sandbox').cardOperatorPublicKeys, [cardKey.public]);
    assert.throws(() => releaseSecrets(env(), 'sandbox'), /near_secret_key_invalid/);
    for (const [key, value, error] of [
        ['CARD_REFERENCE_SECRET', 'F'.repeat(64), /card_reference_secret_invalid/],
        ['CLEENG_PUBLISHER_TOKEN', 'short', /cleeng_publisher_token_invalid/],
        ['CLEENG_WEBHOOK_SECRET', 'not-a-whsec-value-at-all', /cleeng_webhook_secret_invalid/],
    ]) assert.throws(() => releaseSecrets(env({ ...CARD_SECRETS, [key]: value }), 'sandbox'), error, key);
});

test('private ticket login is isolated to an explicitly requested localhost Sandbox release', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'v2-release-test-'));
    const record = [];
    const pin = '1a'.repeat(32);
    const template = 'main = "src/index.ts"\n[vars]\n';
    const config = sanitizeWranglerConfig(template, 'relayer', { privateLogin: true });
    assert.match(config, /binding = "PRIVATE_TICKET_RECOVERY"\nservice = "youtick-card-recovery-v2-testnet"/);
    assert.doesNotMatch(sanitizeWranglerConfig(template, 'relayer'), /PRIVATE_TICKET_RECOVERY/);
    assert.throws(() => sanitizeWranglerConfig(config, 'relayer'), /config_binding_unexpected/);
    const input = { sha: SHA, releaseDir: '/r', receiptPath: join(dir, 'private.json'), mode: 'acceptance', card: 'sandbox',
        privateLogin: true, env: env({ ...CARD_SECRETS, PRIVATE_TICKET_FINGERPRINT: pin }),
        fetchImpl: fakeFetch({ card: 'sandbox', privateLogin: true }).impl, sleep: async () => {}, makeRunner: fakeRunner(record) };
    for (const mode of ['closed', 'preview', 'acceptance']) {
        await assert.rejects(deployRelease({ ...input, mode, card: 'off' }), /private_login_requires_sandbox/);
    }
    for (const invalid of ['', 'short', '0'.repeat(64), CARD_SECRETS.CARD_REFERENCE_SECRET]) {
        await assert.rejects(deployRelease({ ...input, env: { ...input.env, PRIVATE_TICKET_FINGERPRINT: invalid } }), /private_ticket_key_invalid/);
    }
    assert.equal(record.length, 0);
    const receipt = await deployRelease(input);
    assert.equal(receipt.private_login, true);
    assert.equal(receipt.private_key_fingerprint, pin);
    assert.equal(record[0].secrets.PRIVATE_TICKET_FINGERPRINT, pin);
    assert.throws(() => releaseSecrets({ ...input.env, PRIVATE_TICKET_KEY_V1: 'a'.repeat(64) }, 'sandbox', true), /private_ticket_key_invalid/);
    assert.equal(receipt.workers[0].smoke.private_login_status, 400);
    assert.equal(record[0].secrets.PRIVATE_TICKET_KEY_V1, 'disabled');
    assert.ok(record[0].args.includes('PRIVATE_LOGIN_ENABLED:true'));
    for (const entry of record.slice(1)) {
        assert.ok(!('PRIVATE_TICKET_KEY_V1' in entry.secrets));
        assert.ok(!entry.args.includes('PRIVATE_LOGIN_ENABLED:true'));
    }
    assert.ok(record[0].args.includes('CKD_GATE_ACCOUNT_IDS:'));
    await assert.rejects(smoke('relayer', 'acceptance', fakeFetch().impl, 'sandbox', false, true), /relayer_smoke_private/);
    assert.throws(() => sanitizeWranglerConfig('main = "x"\n[vars]\nPRIVATE_TICKET_KEY_V1 = "x"\n', 'relayer'), /secret_in_vars/);
});

test('card reporting and reviewer access are optional, isolated and cleared when omitted', () => {
    const reader = 'R'.repeat(48);
    const reviewer = 'a'.repeat(64);
    const input = env({ ...CARD_SECRETS, CARD_EARNINGS_TOKEN: reader, CARD_PAYOUT_REVIEWER_ID: reviewer });
    const release = releaseSecrets(input, 'sandbox');
    assert.equal(release['payment-service'].CARD_EARNINGS_TOKEN, reader);
    assert.equal(release['payment-service'].CARD_PAYOUT_REVIEWER_ID, reviewer);
    for (const service of [release.relayer, release['read-model'], releaseSecrets(input)['payment-service']]) {
        assert.ok(!service.CARD_EARNINGS_TOKEN && !service.CARD_PAYOUT_REVIEWER_ID);
    }
    const disabled = releaseSecrets(env(CARD_SECRETS), 'sandbox')['payment-service'];
    assert.equal(disabled.CARD_EARNINGS_TOKEN, 'disabled');
    assert.equal(disabled.CARD_PAYOUT_REVIEWER_ID, 'disabled');
    for (const token of ['short', input.REFUND_ADMIN_TOKEN, input.RELAYER_ADMIN_TOKEN, input.CARD_REFERENCE_SECRET,
        input.PAYMENT_OPERATOR_PRIVATE_KEY, input.NEAR_RPC_URL]) {
        assert.throws(() => releaseSecrets({ ...input, CARD_EARNINGS_TOKEN: token }, 'sandbox'), /card_earnings_token_invalid/);
    }
    assert.throws(() => releaseSecrets({ ...input, CARD_PAYOUT_REVIEWER_ID: 'other' }, 'sandbox'), /card_reviewer_invalid/);
});

test('parallel card keys must be distinct, bounded and restricted to tickets on the same Market', async () => {
    const extra = nearKeyPair();
    const secrets = (...keys) => releaseSecrets(env({ ...CARD_SECRETS,
        PAYMENT_OPERATOR_PRIVATE_KEY: [cardKey, ...keys].map(key => key.secret).join(',') }), 'sandbox');
    for (const key of [cardKey, vatKey, relayerKey]) assert.throws(() => secrets(key), /card_operator_key_reused/);
    assert.throws(() => secrets(extra, extra, extra, extra), /card_operator_key_count/);
    assert.throws(() => secrets({ secret: '' }), /near_secret_key_invalid/);
    const pair = secrets(extra);
    await assert.rejects(preflight(pair, fakeFetch().impl), /card_operator_key_not_on_chain/);
    const fixture = fakeFetch();
    const check = permission => preflight(pair, (url, init) => {
        const { params } = JSON.parse(init.body);
        if (params.public_key !== extra.public) return fixture.impl(url, init);
        assert.equal(params.account_id, PAYMENT_OPERATOR);
        return jsonResponse(200, { result: { permission } });
    });
    await check(CARD_KEY_SCOPE);
    await assert.rejects(check('FullAccess'), /card_operator_key_full_access/);
    for (const change of [{ allowance: null }, { allowance: '0' }, { receiver_id: 'other.testnet' },
        { method_names: [...CARD_KEY_SCOPE.FunctionCall.method_names, 'issue_card_upload', 'void_card_upload'] }]) {
        await assert.rejects(check({ FunctionCall: { ...CARD_KEY_SCOPE.FunctionCall, ...change } }), /card_operator_key_scope/);
    }
});

test('card deploy: the operator key must be the function-call key, and the webhook answers 401 unsigned', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'v2-release-test-'));
    const record = [];
    const receipt = await deployRelease({
        sha: SHA, releaseDir: '/r', receiptPath: join(dir, 'r.json'), mode: 'acceptance', card: 'sandbox',
        env: env({ ...CARD_SECRETS, CARD_PAYOUT_REVIEWER_ID: 'a'.repeat(64), CARD_EARNINGS_TOKEN: 'R'.repeat(48) }),
        fetchImpl: fakeFetch({ card: 'sandbox' }).impl, sleep: async () => {}, makeRunner: fakeRunner(record),
    });
    assert.equal(receipt.status, 'PASS');
    assert.equal(receipt.workers[1].smoke.card_webhook_status, 401);
    assert.equal(receipt.workers[1].smoke.payout_review_status, 503);
    assert.deepEqual(Object.keys(record[1].secrets).sort(), [
        'CARD_EARNINGS_TOKEN', 'CARD_PAYOUT_REVIEWER_ID',
        'CARD_REFERENCE_SECRET', 'CLEENG_PUBLISHER_TOKEN', 'CLEENG_WEBHOOK_SECRET', 'NEAR_RPC_URL', 'PAYMENT_OPERATOR_PRIVATE_KEY',
        'REFUND_ADMIN_TOKEN', 'VAT_SIGNER_PRIVATE_KEY',
    ]);
    assert.ok(!Object.hasOwn(record[0].secrets, 'CLEENG_PUBLISHER_TOKEN'));
    const written = await readFile(join(dir, 'r.json'), 'utf8');
    for (const secret of [...Object.values(CARD_SECRETS), 'a'.repeat(64), 'R'.repeat(48)]) assert.ok(!written.includes(secret));

    const withUploads = { FunctionCall: { ...CARD_KEY_SCOPE.FunctionCall,
        method_names: ['issue_card_upload', 'issue_card_ticket', 'void_card_upload', 'void_card_ticket'] } };
    await deployRelease({
        sha: SHA, releaseDir: '/r', receiptPath: join(dir, 'uploads.json'), mode: 'acceptance', card: 'sandbox', env: env(CARD_SECRETS),
        fetchImpl: fakeFetch({ card: 'sandbox', cardPermission: withUploads }).impl, sleep: async () => {}, makeRunner: fakeRunner([]),
    });
    for (const [cardPermission, error] of [
        ['FullAccess', /card_operator_key_full_access/],
        [{ FunctionCall: { ...CARD_KEY_SCOPE.FunctionCall, method_names: [...CARD_KEY_SCOPE.FunctionCall.method_names, 'issue_card_upload'] } }, /card_operator_key_scope/],
        [null, /card_operator_key_not_on_chain/],
        [{ FunctionCall: { ...CARD_KEY_SCOPE.FunctionCall, method_names: ['issue_card_ticket', 'void_card_ticket', 'refund_ticket'] } }, /card_operator_key_scope/],
        [{ FunctionCall: { ...CARD_KEY_SCOPE.FunctionCall, receiver_id: 'other.testnet' } }, /card_operator_key_scope/],
    ]) {
        const none = [];
        await assert.rejects(deployRelease({
            sha: SHA, releaseDir: '/r', receiptPath: join(dir, 'r2.json'), mode: 'acceptance', card: 'sandbox', env: env(CARD_SECRETS),
            fetchImpl: fakeFetch({ card: 'sandbox', cardPermission }).impl, sleep: async () => {}, makeRunner: fakeRunner(none),
        }), error);
        assert.equal(none.length, 0);
    }
    await assert.rejects(deployRelease({
        sha: SHA, releaseDir: '/r', receiptPath: join(dir, 'r3.json'), mode: 'closed', card: 'sandbox', env: env(CARD_SECRETS),
        fetchImpl: fakeFetch().impl, sleep: async () => {}, makeRunner: fakeRunner([]),
    }), /card_path_requires_acceptance/);
});

test('relayer profile hash allowlist (M2-G7, filled in M3): exactly the committed Stream descriptor hash', () => {
    const value = COMPONENTS.relayer.vars.UPLOAD_PROFILE_HASH_ALLOWLIST;
    assert.equal(typeof value, 'string');
    assert.equal(uploadProfileHashAllowlist(value), value);
    assert.equal(releaseVars('relayer', 'acceptance').UPLOAD_PROFILE_HASH_ALLOWLIST, value);
    assert.ok(wranglerArgs('relayer', '/r', SHA, 'acceptance').includes(`UPLOAD_PROFILE_HASH_ALLOWLIST:${value}`));
    // Only the relayer carries it; the payment service and the read model are unchanged.
    for (const component of ['payment-service', 'read-model']) assert.equal(releaseVars(component, 'acceptance').UPLOAD_PROFILE_HASH_ALLOWLIST, undefined, component);
    assert.equal(uploadProfileHashAllowlist(''), '');
    assert.equal(uploadProfileHashAllowlist(`${'a'.repeat(64)},${'b'.repeat(64)}`), `${'a'.repeat(64)},${'b'.repeat(64)}`);
    for (const bad of ['a'.repeat(63), 'A'.repeat(64), ` ${'a'.repeat(64)}`, `${'a'.repeat(64)},`, `${'a'.repeat(64)},${'a'.repeat(64)}`]) {
        assert.throws(() => uploadProfileHashAllowlist(bad), /upload_profile_hash_allowlist_invalid/, bad);
    }
    // Filled on 2026-10-22 (M3): the list is the committed Stream descriptor's hash and nothing else.
    const descriptor = new URL('../protocol/paid-media-v1/stream-profile.json', import.meta.url);
    assert.ok(existsSync(descriptor));
    assert.equal(value, JSON.parse(readFileSync(descriptor, 'utf8')).stream.hash);
    assert.equal(value, '1128da32be3187c804326ef68a3c4c5344b47fc956a09ee88f8c0779ea5f4c64');
});

test('Preview adds only its own origin to the two browser services, keeping cards off', async () => {
    for (const component of ['relayer', 'payment-service']) {
        const vars = releaseVars(component, 'preview');
        assert.equal(vars.ALLOWED_ORIGINS, 'http://localhost:3000,https://preview.youtick.net');
        assert.equal(vars[COMPONENTS[component].flags[0]], 'true');
        assert.equal(releaseVars(component, 'acceptance').ALLOWED_ORIGINS, ACCEPTANCE_ORIGIN);
        await assert.rejects(smoke(component, 'preview', fakeFetch().impl), /preview_cors/);
        await smoke(component, 'preview', fakeFetch({ workers: 'preview' }).impl);
    }
    assert.equal(releaseVars('payment-service', 'preview').CARD_PATH_ENABLED, 'false');
    assert.throws(() => releaseVars('payment-service', 'preview', 'sandbox'), /card_path_requires_acceptance/);
    assert.deepEqual(releaseVars('read-model', 'preview'), releaseVars('read-model', 'acceptance'));
});
