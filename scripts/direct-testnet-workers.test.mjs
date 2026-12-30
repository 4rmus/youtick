import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { DIRECT_GOOGLE_CLIENT_ID, directWorkerConfigs } from './direct-testnet-workers.mjs';
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { MEDIA_ACCOUNT, MARKET_V2 } from './v2-testnet-release.mjs';
import { STREAM } from './v2-testnet-bridge-release.mjs';

const resources = {
    payments: '11111111-1111-4111-a111-111111111111', catalog: '22222222-2222-4222-b222-222222222222',
    queue: 'a'.repeat(32), dlq: 'b'.repeat(32), subscription: 'c'.repeat(32),
};
const login = {
    googleClientId: DIRECT_GOOGLE_CLIENT_ID, ticketFingerprint: '7'.repeat(64), streamCustomerCode: STREAM.customerCode,
};
const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
const settings = {
    ...login, streamSigningKeyId: 'd'.repeat(32), streamSigningPublicKey: Buffer.from(signingKey).toString('base64'),
    startBlockHeight: '12345', cleengPublisherId: '1089294', creatorIds: ['e'.repeat(64)],
};
const trial = { mode: 'acceptance', resources, settings };
const { workers, accounts } = planDirectTestnet();

test('all stages use only the five isolated Workers, origins, service, namespaces and correct D1 bindings', () => {
    for (const mode of ['closed', 'login', 'acceptance']) {
        const output = directWorkerConfigs({ ...trial, mode });
        assert.deepEqual(Object.keys(output).sort(), Object.keys(workers).sort());
        const namespaces = [];
        for (const [role, { config, secretNames }] of Object.entries(output)) {
            const spec = workers[role];
            assert.equal(config.name, spec.name);
            assert.equal(config.main, 'index.js');
            assert.equal(config.preview_urls, false);
            assert.equal(config.observability.enabled, false);
            assert.equal(config.workers_dev, ['bridge', 'catalog'].includes(role));
            const custom = ['payments', 'relayer'].includes(role);
            assert.deepEqual(config.routes ?? [], custom ? [{ pattern: new URL(spec.origin).hostname, custom_domain: true }] : []);
            const { vars } = config;
            assert.equal(vars.ALLOWED_ORIGINS ?? vars.READ_MODEL_WEB_ORIGIN, 'https://direct-01-testnet.youtick.net');
            assert.equal(vars.MARKET_CONTRACT_ID ?? vars.MARKET_V2_CONTRACT_ID, accounts.market);
            assert.equal(vars.NEAR_NETWORK ?? vars.READ_MODEL_NETWORK, 'testnet');
            assert.ok(!Object.values(vars).includes(MARKET_V2));
            assert.ok(!Object.keys(vars).some(k => /CKD|NEAR_AUTH|SECRET|TOKEN|PRIVATE_KEY/.test(k)));
            assert.ok(secretNames.every(name => !(name in vars)));
            const objects = config.durable_objects?.bindings ?? [];
            assert.deepEqual(objects.map(b => b.name), spec.objects ?? []);
            assert.deepEqual(config.migrations?.[0].new_sqlite_classes ?? [], objects.map(b => b.class_name));
            for (const limiter of config.ratelimits ?? []) namespaces.push(limiter.namespace_id);
            assert.deepEqual(config.d1_databases ?? [], spec.database ? [{
                binding: spec.binding, database_name: spec.database,
                database_id: role === 'payments' ? resources.payments : resources.catalog, migrations_dir: 'migrations',
            }] : []);
        }
        assert.deepEqual(output.relayer.config.services, [{ binding: 'PRIVATE_TICKET_RECOVERY', service: workers.recovery.name }]);
        assert.equal(namespaces.length, 4);
        assert.equal(new Set(namespaces).size, 4);
        assert.ok(namespaces.every(n => /^42\d{2}$/.test(n)));
    }
});

test('closed has no secrets or active jobs, login enables only the direct identity path', () => {
    const closed = directWorkerConfigs({ mode: 'closed', resources });
    assert.ok(Object.values(closed).every(w => !w.secretNames.length));
    assert.equal(closed.recovery.config.vars.DIRECT_LOGIN_ENABLED, 'false');
    assert.equal(closed.relayer.config.vars.RELAYER_ENABLED, 'false');
    assert.equal(closed.relayer.config.vars.RELAYER_MUTATIONS_ENABLED, 'false');
    const active = directWorkerConfigs({ mode: 'login', resources, settings: login });
    for (const config of [active.relayer.config, active.recovery.config]) {
        assert.equal(config.vars.GOOGLE_CLIENT_ID, login.googleClientId);
        assert.equal(config.vars.PRIVATE_TICKET_FINGERPRINT, login.ticketFingerprint);
        assert.equal(config.vars.DIRECT_LOGIN_ENABLED, 'true');
        assert.equal(config.vars.GOOGLE_STUDIO_RECOVERY_ENABLED, 'false');
    }
    assert.equal(active.recovery.config.vars.PASSKEY_RP_ID, 'direct-01-testnet.youtick.net');
    assert.equal(active.relayer.config.vars.STUDIO_RECOVERY_ENABLED, 'false');
    assert.equal(active.relayer.config.vars.RELAYER_MUTATIONS_ENABLED, 'true');
    assert.deepEqual(active.recovery.secretNames, ['PRIVATE_TICKET_KEY_V1']);
    assert.deepEqual(active.relayer.secretNames, ['NEAR_RPC_URL', 'RELAYER_PRIVATE_KEY']);
    for (const { payments, catalog, bridge } of [closed, active]) {
        assert.equal(payments.config.vars.CARD_PATH_ENABLED, 'false');
        assert.equal(catalog.config.vars.READ_MODEL_INGESTION_ENABLED, 'false');
        assert.equal(bridge.config.vars.MEDIA_BRIDGE_ENABLED, 'false');
        assert.equal(bridge.config.vars.DIRECT_STREAM_EVENTS_ENABLED, 'false');
        assert.deepEqual(bridge.config.queues?.consumers ?? [], []);
        for (const entry of [payments, catalog, bridge]) {
            assert.deepEqual(entry.secretNames, []);
            assert.deepEqual(entry.config.triggers?.crons ?? [], []);
        }
    }
});

test('acceptance enables Sandbox, catalog and the native Stream consumer only on the new Bridge', () => {
    const { payments, bridge, catalog, relayer } = directWorkerConfigs(trial);
    assert.equal(relayer.config.vars.RELAYER_ACCOUNT_ID, accounts.relayer);
    assert.equal(payments.config.vars.PAYMENT_OPERATOR_ID, accounts.payments);
    assert.equal(payments.config.vars.CLEENG_ENVIRONMENT, 'sandbox');
    assert.equal(payments.config.vars.CARD_PATH_ENABLED, 'true');
    assert.equal(payments.config.vars.CARD_PAYOUTS_ENABLED, 'false');
    assert.equal(payments.config.vars.CLEENG_PUBLISHER_ID, settings.cleengPublisherId);
    assert.deepEqual(payments.config.triggers.crons, ['*/5 * * * *']);
    assert.equal(catalog.config.vars.READ_MODEL_START_BLOCK_HEIGHT, settings.startBlockHeight);
    assert.equal(catalog.config.vars.READ_MODEL_INGESTION_ENABLED, 'true');
    assert.deepEqual(catalog.config.triggers.crons, ['* * * * *']);
    assert.deepEqual(bridge.config.queues.consumers, [{
        queue: 'youtick-direct-01-stream-events-testnet', dead_letter_queue: 'youtick-direct-01-stream-events-dlq-testnet',
        max_batch_size: 10, max_batch_timeout: 5, max_retries: 3, max_concurrency: 1,
    }]);
    const v = bridge.config.vars;
    assert.equal(v.MEDIA_WEBHOOK_QUEUE_ENABLED, 'false');
    assert.equal(v.DIRECT_STREAM_EVENTS_ENABLED, 'true');
    assert.equal(v.DIRECT_STREAM_SUBSCRIPTION_ID, resources.subscription);
    assert.equal(v.STREAM_ACCOUNT_ID, MEDIA_ACCOUNT.accountId);
    assert.equal(v.STREAM_SIGNING_PUBLIC_KEY, settings.streamSigningPublicKey);
    assert.equal(v.NEAR_OPERATOR_ACCOUNT_ID, accounts.bridge);
    assert.equal(v.MEDIA_CREATOR_ALLOWLIST, settings.creatorIds[0]);
    assert.equal(v.MEDIA_PLAYBACK_V3_ENABLED, 'true');
    assert.equal(v.MARKET_V2_RELEASE_ENABLED, 'false');
    assert.deepEqual(bridge.secretNames, ['NEAR_RPC_URL', 'MEDIA_OPERATOR_TOKEN', 'NEAR_OPERATOR_PRIVATE_KEY', 'STREAM_API_TOKEN',
        'STREAM_SIGNING_KEY_PEM', 'DIRECT_CARD_EARNINGS_TOKEN']);
    assert.deepEqual(payments.secretNames, ['NEAR_RPC_URL', 'VAT_SIGNER_PRIVATE_KEY', 'PAYMENT_OPERATOR_PRIVATE_KEY',
        'CARD_REFERENCE_SECRET', 'CLEENG_PUBLISHER_TOKEN', 'CLEENG_WEBHOOK_SECRET', 'CARD_EARNINGS_TOKEN']);
    assert.deepEqual(catalog.secretNames, ['READ_MODEL_NEAR_RPC_URL']);
    assert.equal(v.MEDIA_PROVIDER_MUTATIONS_ENABLED, 'true');
    assert.equal(v.MEDIA_OPERATOR_MUTATIONS_ENABLED, 'true');
    assert.equal(v.STREAM_CUSTOMER_CODE, STREAM.customerCode);
});

test('rejects wrong stages, unsafe pins, shared resources and non-public inputs', () => {
    assert.throws(() => directWorkerConfigs({ ...trial, settings: Object.create(settings) }));
    assert.throws(() => directWorkerConfigs({ ...trial, settings: { ...settings, get googleClientId() { return settings.googleClientId; } } }));
    for (const mode of ['preview', 'production', '', undefined]) assert.throws(() => directWorkerConfigs({ ...trial, mode }));
    for (const change of [
        { catalog: resources.payments }, { payments: resources.queue }, { dlq: resources.queue }, { subscription: resources.dlq },
        { catalog: '00000000-0000-0000-0000-000000000000' }, { payments: '50b1e14f-2b06-444b-98cf-b828f11277ef' },
        { subscription: ['a'.repeat(32)] }, { queue: '0'.repeat(32) }, { dlq: 'bad' }, { secret: 'bad' },
    ]) assert.throws(() => directWorkerConfigs({ ...trial, resources: { ...resources, ...change } }));
    for (const change of [
        { streamCustomerCode: 'otheraccount' }, { streamSigningKeyId: STREAM.signingKeyId },
        { streamSigningPublicKey: STREAM.signingPublicKey }, { streamSigningPublicKey: 'not a key' },
        { streamSigningPublicKey: Buffer.from(signingKey + 'unexpected').toString('base64') },
        { streamSigningKeyId: 'z'.repeat(32) }, { streamSigningKeyId: '0'.repeat(32) },
        { googleClientId: '123-local.apps.googleusercontent.com' }, { googleClientId: '123-elsewhere.apps.googleusercontent.com' }, { ticketFingerprint: '0'.repeat(64) },
        { creatorIds: [] }, { creatorIds: ['*'] }, { creatorIds: ['e'.repeat(64), 'e'.repeat(64)] },
        { creatorIds: ['e'.repeat(64) + ',*'] }, { creatorIds: ['0'.repeat(64)] },
        { startBlockHeight: '0' }, { startBlockHeight: '9007199254740992' }, { startBlockHeight: 42 },
        { cleengPublisherId: 'bad' }, { cleengPublisherId: '0' }, { STREAM_API_TOKEN: 'private-marker' },
        { PUBLIC_KEY: 'private-marker' }, { CLEENG_ENVIRONMENT: 'production' },
    ]) assert.throws(() => directWorkerConfigs({ ...trial, settings: { ...settings, ...change } }),
        error => !error.message.includes('private-marker'));
});
