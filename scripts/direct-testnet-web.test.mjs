import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { directWebEnvironment, directWebWorker } from './direct-testnet-web.mjs';
import { planDirectTestnet } from './prepare-direct-testnet.mjs';

const fixture = {
    googleClientId: '123-direct01test.apps.googleusercontent.com',
    ticketFingerprint: 'ab'.repeat(32),
    streamCustomerCode: 'direct01test',
};

test('the direct Web Worker has one phone domain and no preview, mail or shared bindings', () => {
    const worker = directWebWorker();
    assert.deepEqual(worker.routes, [{ pattern: 'direct-01-testnet.youtick.net', custom_domain: true }]);
    assert.equal(worker.name, 'youtick-direct-01-web-testnet');
    assert.equal(worker.main, '.open-next/worker.js');
    assert.deepEqual(worker.assets, { directory: '.open-next/assets', binding: 'ASSETS' });
    assert.equal(worker.workers_dev, false);
    assert.equal(worker.preview_urls, false);
    assert.equal(worker.observability.enabled, false);
    assert.equal(worker.ratelimits[0].name, 'NEAR_RPC_READ_RATE_LIMITER');
    assert.notEqual(worker.ratelimits[0].namespace_id, worker.ratelimits[1].namespace_id);
    for (const key of ['env', 'send_email', 'vars', 'd1_databases', 'services']) assert.equal(worker[key], undefined);
});

test('the acceptance build uses the isolated HTTPS targets and leaves the default plan closed', () => {
    const env = directWebEnvironment(fixture);
    const { accounts, workers, web } = planDirectTestnet();
    assert.ok(Object.keys(env).every(name => name.startsWith('NEXT_PUBLIC_')));
    assert.equal(env.NEXT_PUBLIC_APP_URL, 'https://direct-01-testnet.youtick.net');
    assert.equal(new URL(env.NEXT_PUBLIC_APP_URL).hostname, workers.recovery.vars.PASSKEY_RP_ID);
    assert.equal(env.NEXT_PUBLIC_NEAR_NETWORK, 'testnet');
    assert.equal(env.NEXT_PUBLIC_MARKET_CONTRACT_ID, accounts.market);
    assert.equal(env.NEXT_PUBLIC_MARKET_V2_CONTRACT_ID, accounts.market);
    assert.equal(env.NEXT_PUBLIC_RELAYER_URL, workers.relayer.origin);
    assert.equal(env.NEXT_PUBLIC_MEDIA_BRIDGE_URL, workers.bridge.origin);
    assert.equal(env.NEXT_PUBLIC_PAYMENT_SERVICE_URL, workers.payments.origin);
    assert.equal(env.NEXT_PUBLIC_MARKET_READ_MODEL_URL, workers.catalog.origin);
    assert.equal(env.NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED, 'true');
    assert.equal(env.NEXT_PUBLIC_V2_CARD_RAIL, 'sandbox');
    assert.equal(env.NEXT_PUBLIC_V2_CRYPTO_RAIL, 'off');
    assert.equal(env.NEXT_PUBLIC_V2_CARD_PAYOUTS, 'false');
    assert.equal(web.NEXT_PUBLIC_V2_DIRECT_LOGIN, 'false');
    assert.equal(web.NEXT_PUBLIC_V2_CARD_RAIL, 'off');
});

test('the real Web config enables direct Studio, Google, Cleeng Sandbox and Stream without legacy auth', () => {
    const env = directWebEnvironment(fixture);
    // Node needs extensions for the two relative TS imports. Keep the build inputs out of the parent process.
    execFileSync(process.execPath, ['--input-type=module', '-'], {
        cwd: new URL('../apps/web/lib/', import.meta.url), env,
        input: `
            import assert from 'node:assert/strict';
            import { registerHooks } from 'node:module';
            registerHooks({ resolve(specifier, context, next) {
                return next(specifier.startsWith('../') ? specifier + '.ts' : specifier, context);
            } });
            const { studioEnabled, v2Config } = await import('./v2/config.ts');
            const { nearAuthConfig } = await import('./near-auth/config.ts');
            const { V2_MEDIA_CONFIG } = await import('./constants.ts');
            const { contentSecurityPolicy } = await import('./csp.ts');
            const config = v2Config();
            assert.equal(nearAuthConfig(), null);
            assert.ok(studioEnabled(config.marketContractId));
            assert.deepEqual(config.direct, { googleClientId: '123-direct01test.apps.googleusercontent.com', walletEnabled: false });
            assert.equal(config.privateLoginFingerprint, 'ab'.repeat(32));
            assert.deepEqual(V2_MEDIA_CONFIG, { profile: 'stream', streamCustomerCode: 'direct01test' });
            const policy = contentSecurityPolicy('fixture');
            assert.ok(policy.includes('https://accounts.google.com/gsi/client'));
            assert.ok(policy.includes('https://widgets.sandbox.cleeng.com'));
        `,
    });
});

test('rejects legacy targets, local providers, malformed or additional inputs', () => {
    for (const change of [
        { market: 'v2-market-261215.youtick-dev-v3.testnet' }, { webOrigin: 'http://localhost:3000' },
        { NEXT_PUBLIC_CKD_GATE_ACCOUNT_ID: 'legacy.testnet' }, { NEXT_PUBLIC_V2_CARD_RAIL: 'production' },
        { GOOGLE_CLIENT_SECRET: 'unexpected' }, { googleClientId: '123-local.apps.googleusercontent.com' },
        { googleClientId: '123-invalid.apps.googleusercontent.com.evil' }, { googleClientId: [fixture.googleClientId] },
        { ticketFingerprint: '0'.repeat(64) }, { ticketFingerprint: 'A'.repeat(64) }, { ticketFingerprint: undefined },
        { streamCustomerCode: 'localhost' }, { streamCustomerCode: 'localtestnet' }, { streamCustomerCode: 'abc' },
        { streamCustomerCode: 'a'.repeat(65) }, { streamCustomerCode: 'https://customer-test.cloudflarestream.com' },
    ]) {
        assert.throws(() => directWebEnvironment({ ...fixture, ...change }), /Invalid direct Web inputs/);
    }
});
