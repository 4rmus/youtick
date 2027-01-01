import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDirectTestnet } from './check-direct-testnet.mjs';
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { ACCEPTANCE_ORIGIN, COMPONENTS, MARKET_V2 } from './v2-testnet-release.mjs';
import { contentSecurityPolicy } from '../apps/web/lib/csp.ts';

const csp = contentSecurityPolicy('test', {
    script: ' https://widgets.sandbox.cleeng.com', frame: 'https://*.sandbox.cleeng.com',
}, null, false, true);
const order = '0'.repeat(32);
const block = { block_height: 123, block_hash: '4'.repeat(44) };
const methods = ['activate_card_upload', 'add_device', 'revoke_device', 'enroll_studio_recovery', 'recover_studio', 'enroll_google_studio'];

async function run(changes = {}) {
    const seen = [];
    const plan = planDirectTestnet();
    const market = changes.isolated ? plan.accounts.market : MARKET_V2;
    const report = await checkDirectTestnet(async (url, init) => {
        const { hostname, pathname, protocol } = new URL(url);
        assert.equal(protocol, 'https:');
        const call = init.body && JSON.parse(init.body);
        seen.push([hostname, pathname, init, call]);
        if (call) {
            const { method_name, request_type } = call.params;
            const result = { ...block };
            if (request_type === 'view_account' && changes.offline) throw new Error('private-marker');
            if (request_type === 'view_account') result.code_hash = '6'.repeat(44);
            else if (request_type === 'view_access_key_list') {
                const role = Object.keys(plan.signing).find(role => plan.accounts[role] === call.params.account_id);
                const required = changes.isolated ? plan.signing[role].methods : methods;
                const override = (changes.role ?? 'relayer') === (role ?? 'relayer') ? changes.permission : {};
                const permission = { FunctionCall: { allowance: '1', method_names: required, receiver_id: market, ...override } };
                result.keys = [{ public_key: 'private-marker', access_key: { permission } }];
            } else {
                if (method_name === 'direct_studio_enabled' && changes.resultError) {
                    return Response.json({ id: call.id, jsonrpc: '2.0', result: { ...block,
                        error: changes.resultError, logs: [] } });
                }
                if (method_name === 'direct_studio_enabled' && changes.missing) {
                    return Response.json({ id: call.id, jsonrpc: '2.0', error: {
                        cause: { name: 'CONTRACT_EXECUTION_ERROR', info: { vm_error: 'MethodNotFound private-marker' } },
                    } });
                }
                if (method_name === 'direct_studio_enabled' && changes.stale) result.block_height--;
                result.result = [...Buffer.from(JSON.stringify({
                    direct_studio_enabled: changes.enabled ?? true, get_publications_count: 4,
                    get_governance_state: changes.state ?? { bridge_frozen: false, new_purchases_paused: false, active_bridge_account_id: plan.accounts.bridge },
                    get_payment_operator_id: changes.operator ?? plan.accounts.payments, get_tax_account_id: plan.accounts.tax,
                }[method_name]))];
            }
            return Response.json({ id: call.id, jsonrpc: '2.0', result });
        }
        if (pathname === '/tickets') {
            return new Response(null, { status: changes.webStatus ?? 200, headers: {
                'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp,
                'Cross-Origin-Opener-Policy': 'same-origin-allow-popups', ...changes.webHeaders,
            } });
        }
        if (pathname === '/__health') {
            if (hostname.includes('stream-bridge') || hostname === new URL(plan.workers.bridge.origin).hostname) {
                if (changes.down) throw new Error('private-marker');
                return Response.json({ service: 'stream-bridge', stage: 'ENABLED', streamConfigured: true, newUploadReady: true,
                    playbackReady: true, marketBinding: { network: 'testnet', market },
                    directStreamEventsReady: true, publicControlImplemented: true, controlPlaneReady: true, operatorMutationEnabled: true, providerMutationEnabled: true,
                    mediaProvider: { kind: 'stream' }, ...changes.bridge },
                { headers: { 'Access-Control-Allow-Origin': changes.bridgeOrigin ?? init.headers?.Origin ?? '' } });
            }
            return Response.json({ service: 'market-read-model', stage: 'ENABLED', network: 'testnet',
                contractId: changes.wrong ? 'other.testnet' : market, ingestionEnabled: true });
        }
        if (pathname === '/v1/ckd' && !changes.legacy) return Response.json({ error: 'route_disabled' }, { status: 503 });
        if (pathname === '/v1/creator-payouts' && changes.legacy) return new Response(null, { status: 404 });
        if (pathname === changes.offlineRoute) throw new Error('private-marker');
        return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': init.headers.Origin,
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Youtick-Signature',
            ...(pathname === changes.route && changes.headers) } });
    }, changes.isolated ? 'isolated' : undefined);
    assert.doesNotMatch(JSON.stringify(report), /private-marker/);
    return { seen, report };
}

test('isolated checks use only fixed phone targets without credentials or Worker writes', async () => {
    const { accounts, workers } = planDirectTestnet();
    const { report, seen } = await run({ isolated: true });
    assert.equal(report.market, accounts.market);
    assert.deepEqual(report.blockers, []);
    const origin = workers.relayer.vars.ALLOWED_ORIGINS;
    const options = [];
    for (const [host, path, init, call] of seen) {
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'error');
        assert.equal(init.cache, 'no-store');
        assert.ok(init.signal instanceof AbortSignal);
        if (call) {
            assert.equal(host, 'test.rpc.fastnear.com');
            assert.equal(call.method, 'query');
            if (call.params.request_type === 'view_access_key_list') {
                assert.ok([accounts.relayer, accounts.bridge, accounts.payments].includes(call.params.account_id));
            } else assert.equal(call.params.account_id, accounts.market);
        } else {
            assert.equal(init.body, undefined);
            assert.equal(init.method, ['/__health', '/tickets'].includes(path) ? 'GET' : 'OPTIONS');
            if (path === '/tickets') assert.equal('https://' + host, origin);
            if (path === '/__health') assert.ok([workers.bridge.origin, workers.catalog.origin].includes('https://' + host));
            if (init.method === 'OPTIONS') {
                assert.equal(init.headers.Origin, origin);
                assert.equal(init.headers['Access-Control-Request-Method'], 'POST');
                options.push('https://' + host + path);
            }
        }
    }
    assert.ok(seen.some(([, path]) => path === '/tickets'));
    assert.ok(seen.some(([, path, init]) => path === '/v1/upload-intents'
        && init.headers['Access-Control-Request-Headers'] === 'content-type,x-youtick-signature'));
    assert.deepEqual(options.sort(), [
        ...['/v1/identity/challenge', '/v1/identity/finish', '/v1/studio/register', '/v1/studio/activate', '/v1/devices',
            '/v1/devices/status', '/v1/devices/session', '/v1/devices/revoke', '/v1/ckd'].map(path => workers.relayer.origin + path),
        ...['/v1/card-orders', '/v1/card-uploads', '/v1/card-orders/' + order + '/device', '/v1/card-orders/' + order + '/checkout']
            .map(path => workers.payments.origin + path),
        ...['/v1/upload-preflight', '/v1/upload-intents', '/v3/playback-tokens', '/v3/studio-playback-tokens'].map(path => workers.bridge.origin + path),
    ].sort());
    const oldKey = await run({ isolated: true, permission: { receiver_id: MARKET_V2 } });
    assert.deepEqual(oldKey.report.blockers, ['relayerScope']);
    await assert.rejects(checkDirectTestnet(() => assert.fail(), 'unknown'), /profile/);
});

test('isolated Web rejects redirects, unusable Google popups and missing provider sources', async () => {
    for (const webHeaders of [
        { 'Content-Type': 'application/json' }, { 'Cross-Origin-Opener-Policy': 'same-origin' },
        ...['https://accounts.google.com/gsi/client', 'https://accounts.google.com/gsi/style', 'https://accounts.google.com/gsi/',
            'https://widgets.sandbox.cleeng.com', 'https://*.sandbox.cleeng.com'].map(source => ({
            'Content-Security-Policy': csp.replaceAll(source, source + 'private-marker'),
        })),
        { 'Content-Security-Policy': "script-src 'none'; " + csp },
        { 'Content-Security-Policy': csp + "; script-src-elem 'none'" },
        { 'Content-Security-Policy': csp.replace("connect-src 'self' https:", "connect-src 'self'") },
        { 'Content-Security-Policy': csp.replace("media-src 'self' blob:", "media-src 'self'") },
    ]) assert.deepEqual((await run({ isolated: true, webHeaders })).report.blockers, ['ticketsWeb']);
    assert.deepEqual((await run({ isolated: true, webStatus: 302 })).report.blockers, ['ticketsWeb']);
});

test('isolated checks fail closed on missing browser permissions and control-plane failures', async () => {
    for (const [route, headers] of [
        ['/v1/card-orders', { 'Access-Control-Allow-Methods': 'GET, OPTIONS' }],
        ['/v1/devices', { 'Access-Control-Allow-Origin': '*' }],
        ['/v1/identity/finish', { 'Access-Control-Allow-Headers': 'X-Content-Type' }],
        ['/v1/upload-intents', { 'Access-Control-Allow-Headers': 'Content-Type' }],
    ]) assert.equal((await run({ isolated: true, route, headers })).report.blockers.length, 1);
    assert.equal((await run({ isolated: true, offlineRoute: '/v1/identity/challenge' })).report.blockers.length, 1);
    assert.deepEqual((await run({ isolated: true, bridgeOrigin: ACCEPTANCE_ORIGIN })).report.blockers, ['bridge']);
    for (const bridge of [{ directStreamEventsReady: false }, { streamConfigured: false }, { mediaProvider: { kind: null } }, { controlPlaneReady: false }, { publicControlImplemented: false },
        { operatorMutationEnabled: false }, { providerMutationEnabled: false }]) {
        assert.deepEqual((await run({ isolated: true, bridge })).report.blockers, ['bridge']);
    }
});

test('distinguishes a missing method in a final query result from unrelated failures', async () => {
    const old = await run({ resultError: 'MethodResolveError(MethodNotFound) private-marker' });
    assert.equal(old.report.directStudio, 'method_not_found');
    assert.equal((await run({ resultError: 'execution error' })).report.directStudio, 'unavailable');
});

test('checks one final block and only fixed public reads without credentials or Worker POSTs', async () => {
    const { seen, report } = await run();
    assert.deepEqual(report.blockers, []);
    assert.equal(report.publications, 4);
    assert.equal(report.blockHeight, block.block_height);
    assert.equal(seen.length, 10);
    for (const [host, path, init, call] of seen) {
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'error');
        assert.ok(init.signal instanceof AbortSignal);
        if (init.method !== 'POST') {
            assert.equal(init.method, path === '/__health' ? 'GET' : 'OPTIONS');
            if (init.method === 'OPTIONS') assert.equal(init.headers.Origin, ACCEPTANCE_ORIGIN);
            assert.equal(init.body, undefined);
            continue;
        }
        assert.equal(host, 'test.rpc.fastnear.com');
        assert.equal(call.method, 'query');
        const params = call.params;
        assert.equal(params.account_id, params.request_type === 'view_access_key_list' ? COMPONENTS.relayer.vars.RELAYER_ACCOUNT_ID : MARKET_V2);
        if (params.request_type === 'view_account') assert.equal(params.finality, 'final');
        else assert.equal(params.block_id, block.block_hash);
    }
});

test('reports legacy interfaces alongside service failures without treating absent methods as disabled', async () => {
    const { report } = await run({ missing: true, legacy: true, down: true, wrong: true });
    assert.equal(report.directStudio, 'method_not_found');
    assert.deepEqual(report.blockers.sort(), ['bridge', 'cardPayoutsCors', 'ckdCorsDisabled', 'directStudio', 'readModel']);
    assert.equal((await run({ enabled: false })).report.directStudio, false);
    assert.equal((await run({ stale: true })).report.directStudio, 'unavailable');
});

test('distinguishes unavailable governance from a paused Market', async () => {
    const state = { new_purchases_paused: true };
    assert.equal((await run({ state })).report.marketOpen, 'unavailable');
    assert.equal((await run({ state: { ...state, bridge_frozen: false } })).report.marketOpen, false);
});

test('still checks Worker origins and health when the final block is unavailable', async () => {
    const { report, seen } = await run({ offline: true, wrong: true });
    assert.equal(report.rpc, 'unavailable');
    assert.equal(report.bridge, true);
    assert.deepEqual(report.blockers, ['rpc', 'readModel']);
    assert.equal(seen.filter(([, , init]) => init.method === 'POST').length, 1);
});

test('refuses broader permissions, missing methods and unlimited or zero allowances', async () => {
    for (const permission of [{ allowance: null }, { allowance: '0' }, { receiver_id: 'other.testnet' },
        { method_names: methods.slice(1) }, { method_names: [...methods, 'withdraw_creator_balance'] }]) {
        assert.deepEqual((await run({ permission })).report.blockers, ['relayerScope']);
    }
});

test('isolated operator permissions match the phone features and the assigned Market roles', async () => {
    const isolated = true;
    for (const role of ['bridge', 'payments', 'relayer']) {
        const permission = { receiver_id: MARKET_V2 };
        assert.deepEqual((await run({ isolated, role, permission })).report.blockers, [role + 'Scope']);
    }
    assert.deepEqual((await run({ isolated, permission: { method_names: methods } })).report.blockers, ['relayerScope']);
    assert.deepEqual((await run({ isolated, operator: MARKET_V2 })).report.blockers, ['operatorBindings']);
});
