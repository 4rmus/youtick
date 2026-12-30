import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDirectTestnet } from './check-direct-testnet.mjs';
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { ACCEPTANCE_ORIGIN, COMPONENTS, MARKET_V2 } from './v2-testnet-release.mjs';

const block = { block_height: 123, block_hash: '4'.repeat(44) };
const methods = ['activate_card_upload', 'add_device', 'revoke_device', 'enroll_studio_recovery', 'recover_studio', 'enroll_google_studio'];

async function run(changes = {}) {
    const seen = [];
    const plan = planDirectTestnet();
    const market = changes.isolated ? plan.accounts.market : MARKET_V2;
    const report = await checkDirectTestnet(async (url, init) => {
        const { hostname, pathname } = new URL(url);
        const call = init.body && JSON.parse(init.body);
        seen.push([hostname, pathname, init, call]);
        if (call) {
            const { method_name, request_type } = call.params;
            const result = { ...block };
            if (request_type === 'view_account' && changes.offline) throw new Error('private-marker');
            if (request_type === 'view_account') result.code_hash = '6'.repeat(44);
            else if (request_type === 'view_access_key_list') {
                const permission = { FunctionCall: { allowance: '1', method_names: methods, receiver_id: market, ...changes.permission } };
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
                    get_governance_state: changes.state ?? { bridge_frozen: false, new_purchases_paused: false },
                }[method_name]))];
            }
            return Response.json({ id: call.id, jsonrpc: '2.0', result });
        }
        if (pathname === '/__health') {
            if (hostname.includes('stream-bridge') || hostname === new URL(plan.workers.bridge.origin).hostname) {
                if (changes.down) throw new Error('private-marker');
                return Response.json({ service: 'stream-bridge', stage: 'ENABLED', streamConfigured: true, newUploadReady: true,
                    playbackReady: true, marketBinding: { network: 'testnet', market } });
            }
            return Response.json({ service: 'market-read-model', stage: 'ENABLED', network: 'testnet',
                contractId: changes.wrong ? 'other.testnet' : market, ingestionEnabled: true });
        }
        if (pathname === '/v1/ckd' && !changes.legacy) return Response.json({ error: 'route_disabled' }, { status: 503 });
        if (pathname === '/v1/creator-payouts' && changes.legacy) return new Response(null, { status: 404 });
        return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': init.headers.Origin } });
    }, changes.isolated ? 'isolated' : undefined);
    assert.doesNotMatch(JSON.stringify(report), /private-marker/);
    return { seen, report };
}

test('an isolated check uses only the matching Market, relayer and four public origins', async () => {
    const { accounts, workers } = planDirectTestnet();
    const { report, seen } = await run({ isolated: true });
    assert.equal(report.market, accounts.market);
    assert.deepEqual(report.blockers, []);
    const hosts = new Set();
    for (const [host, , init, call] of seen) {
        if (call) {
            assert.equal(call.params.account_id, call.params.request_type === 'view_access_key_list' ? accounts.relayer : accounts.market);
        } else {
            hosts.add(host);
            if (init.method === 'OPTIONS') assert.equal(init.headers.Origin, workers.relayer.vars.ALLOWED_ORIGINS);
        }
    }
    assert.deepEqual(hosts, new Set(['bridge', 'catalog', 'payments', 'relayer'].map(role => new URL(workers[role].origin).hostname)));
    const oldKey = await run({ isolated: true, permission: { receiver_id: MARKET_V2 } });
    assert.deepEqual(oldKey.report.blockers, ['relayerScope']);
    await assert.rejects(checkDirectTestnet(() => assert.fail(), 'unknown'), /profile/);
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
