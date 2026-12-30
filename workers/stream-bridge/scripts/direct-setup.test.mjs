import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { baseEncode, baseDecode } from 'near-api-js';
import prior from './v2-testnet-bootstrap-policy.json' with { type: 'json' };
import { planDirectTestnet } from '../../../scripts/prepare-direct-testnet.mjs';
import { inspectDirectSetup } from './direct-setup.mjs';

const { accounts, signing, budget } = planDirectTestnet();
const fields = ['marketOwner', 'relayerOwner', 'bridgeOwner', 'paymentsOwner', 'taxOwner', 'relayer', 'bridge', 'payments', 'vat', 'quote'];
const pins = Object.fromEntries(fields.map((key, i) => [key, 'ed25519:' + baseEncode(Buffer.alloc(32, i + 1))]));
// Minimal local WASM with the setup and operator names, no code is executed.
const names = ['new', 'pause_new_purchases', 'enable_direct_studio', 'request_new_purchases_unpause',
    'unpause_new_purchases', 'direct_studio_enabled', ...Object.values(signing).flatMap(role => role.methods)];
const table = [names.length, ...names.flatMap(name => [name.length, ...Buffer.from(name), 0, 0])];
const wasm = Buffer.concat([Buffer.from('0061736d010000000104016000000302010007', 'hex'),
    Buffer.from([0x80 | (table.length & 127), table.length >> 7, ...table]), Buffer.from('0a040102000b', 'hex')]);
const final = { block_hash: baseEncode(Buffer.alloc(32, 10)), block_height: 1234 };
const neutral = '1'.repeat(32);
const fee = { send_not_sir: 1, execution: 2 };
const protocol = {
    protocol_version: 89, runtime_config: {
        storage_amount_per_byte: '10000000000000000000', min_gas_purchase_price: '100000000',
        wasm_config: { limit_config: { max_total_prepaid_gas: '300000000000000' } },
        transaction_costs: { pessimistic_gas_price_inflation_ratio: [1, 1], action_receipt_creation_config: fee,
            action_creation_config: { create_account_cost: fee, transfer_cost: fee, deploy_contract_cost: fee,
                deploy_contract_cost_per_byte: fee, function_call_cost: fee, function_call_cost_per_byte: fee,
                add_key_cost: { full_access_cost: fee, function_call_cost: fee, function_call_cost_per_byte: fee } } },
    },
};

function rootState() {
    const variable = value => {
        const length = Buffer.alloc(4);
        length.writeUInt32LE(value.length);
        return Buffer.concat([length, Buffer.from(value)]);
    };
    return Buffer.concat([
        Buffer.from([4, 0, 0, 0]), ...[prior.roles.platform, prior.roles.admin, prior.roles.guardian, accounts.bridge].map(variable),
        Buffer.alloc(3), variable(prior.roles.takedown),
        ...['jobs', 'publications', 'asset-bindings', 'playback-bindings', 'tickets', 'creator-balances', 'takedowns']
            .map(name => variable('market-v2:' + name)),
        Buffer.alloc(16), variable('market-v2:publication-ids'), Buffer.alloc(24),
        variable(baseDecode(pins.quote.slice(8))),
    ]);
}

function mock(mode, changes = {}) {
    const calls = [];
    const signers = { [budget.parent]: prior.parent.public_key, [prior.roles.admin]: prior.governance_public_keys.admin,
        [prior.roles.guardian]: prior.governance_public_keys.guardian };
    const code = baseEncode(createHash('sha256').update(wasm).digest());
    const views = {
        get_governance_state: { state_version: 4, admin_account_id: prior.roles.admin, guardian_account_id: prior.roles.guardian,
            active_bridge_account_id: accounts.bridge, pending_bridge_account_id: null, bridge_frozen: false,
            new_purchases_paused: mode === 'closed', bridge_rotation_proposed_at_ms: null, ...changes.governance },
        get_governance_timelocks: { new_purchases_unpause_requested_at_ms: null, bridge_unfreeze_requested_at_ms: null },
        get_payment_operator_id: accounts.payments, get_tax_account_id: accounts.tax,
        get_vat_public_key: pins.vat, get_quote_key_version: 1, get_usdc_contract_id: prior.usdc.contract_id,
        get_escrow_balance: '0', get_publications_count: 0, direct_studio_enabled: true, get_pending_code_upgrade: null,
        get_public_testnet_beta_state: null, get_pending_role_rotation: null,
        get_storage_reserve_status: { operational_reserve_yocto: String(10n ** 24n), reserve_covered: true, reserve_runway_bytes: '400000' },
        ...changes.views,
    };
    const request = async (url, init) => {
        assert.equal(url, 'https://test.rpc.fastnear.com/');
        assert.equal(init.credentials, 'omit');
        assert.equal(init.redirect, 'error');
        const { method, params, id } = JSON.parse(init.body);
        calls.push(method);
        const reply = fields => Response.json({ id, jsonrpc: '2.0', ...fields });
        const send = result => reply({ result });
        if (method === 'status') return send({ chain_id: changes.network ?? 'testnet' });
        if (method === 'block') {
            assert.deepEqual(params, { finality: 'final' });
            return send({ header: { hash: final.block_hash, height: final.block_height } });
        }
        if (method === 'gas_price') {
            assert.deepEqual(params, [final.block_hash]);
            return send({ gas_price: changes.gas ?? '100000000' });
        }
        assert.equal(params.block_id, final.block_hash);
        if (method === 'EXPERIMENTAL_protocol_config') return send({ ...protocol, ...changes.protocol });
        assert.equal(method, 'query');
        const { account_id, request_type } = params;
        const answer = fields => send({ ...final, ...fields });
        if (signers[account_id]) {
            if (request_type === 'view_access_key') {
                assert.equal(params.public_key, signers[account_id]);
                return answer({ permission: changes.ownerPermission ?? 'FullAccess', nonce: 1 });
            }
            assert.equal(request_type, 'view_account');
            return answer({ storage_usage: 100, locked: '0', amount: String(14n * 10n ** 24n + 10n ** 21n), ...changes.parent });
        }
        const role = Object.keys(accounts).find(k => accounts[k] === account_id);
        assert.ok(role);
        if (mode === 'plan') {
            assert.equal(request_type, 'view_account');
            if (changes.occupied === role) return answer({ code_hash: neutral });
            return reply({ error: { cause: { name: 'UNKNOWN_ACCOUNT', info: {
                requested_account_id: account_id, block_hash: final.block_hash, ...changes.missing,
            } } } });
        }
        if (request_type === 'view_account') return answer({ locked: '0', amount: budget.fundingYocto[role], storage_usage: 1024,
            code_hash: role === 'market' ? code : neutral, ...changes.accounts?.[role] });
        if (request_type === 'view_access_key_list') {
            const keys = [{ public_key: pins[role + 'Owner'], access_key: { permission: 'FullAccess' } }];
            if (signing[role]) keys.push({ public_key: pins[role], access_key: { permission: { FunctionCall: {
                receiver_id: accounts.market, method_names: signing[role].methods, allowance: String(2n * 10n ** 23n), ...changes.permissions?.[role],
            } } } });
            changes.adjustKeys?.(keys, role);
            return answer({ keys });
        }
        assert.equal(role, 'market');
        if (request_type === 'view_state') {
            const prefix = Buffer.from(params.prefix_base64, 'base64').toString();
            if (prefix === 'STATE') return answer({ values: [{ key: params.prefix_base64,
                value: (changes.root ?? rootState()).toString('base64') }] });
            assert.equal(prefix, 'market-v2:jobs');
            return answer({ values: changes.jobs ?? [] });
        }
        assert.equal(request_type, 'call_function');
        assert.ok(Object.hasOwn(views, params.method_name));
        return answer({ result: [...Buffer.from(JSON.stringify(views[params.method_name]))], ...changes.response });
    };
    return { request, calls };
}

function run(mode, changes = {}) {
    return inspectDirectSetup({ mode, wasm, pins }, mock(mode, changes).request);
}

test('unsigned plan isolates five new accounts, scopes operator keys and separates owner actions', async () => {
    const { request, calls } = mock('plan');
    const result = await inspectDirectSetup({ mode: 'plan', pins, wasm }, request);
    assert.ok(calls.every(name => ['status', 'query', 'gas_price', 'block', 'EXPERIMENTAL_protocol_config'].includes(name)));
    assert.equal(result.market, accounts.market);
    assert.equal(result.blockHeight, final.block_height);
    assert.equal(result.steps.length, 9);
    assert.deepEqual(result.steps.slice(0, 5).map(step => step.receiver),
        [accounts.relayer, accounts.bridge, accounts.payments, accounts.tax, accounts.market]);
    assert.deepEqual(result.steps.slice(5).map(step => step.actions[0].method), ['pause_new_purchases', 'enable_direct_studio',
        'request_new_purchases_unpause', 'unpause_new_purchases']);
    assert.equal(result.steps[4].actions.at(-1).gas, '100000000000000');
    assert.ok(result.steps.slice(5).every(step => step.actions[0].gas === '30000000000000'));
    assert.equal(result.steps[5].signer, prior.roles.guardian);
    assert.ok(result.steps.slice(6).every(step => step.signer === prior.roles.admin));
    assert.equal(result.steps[7].stage, 'after_closed_approval');
    assert.equal(result.steps[4].actions.at(-1).args.config.vat_public_key, pins.vat);
    assert.equal(result.steps[4].actions.at(-2).sha256, createHash('sha256').update(wasm).digest('hex'));
    assert.equal(result.steps[0].actions.at(-1).permission.FunctionCall.method_names.length, 3);
    assert.ok(BigInt(result.estimatedFeeYocto) <= BigInt(budget.maxFeesYocto));
    assert.doesNotMatch(JSON.stringify(result.steps), /secret|nonce|signature|private_key|ckd_gate|storage_deposit/i);
});

test('plan rejects insufficient balances, unpriced operations, name collisions and ambiguous RPC data', async () => {
    for (const changes of [
        { parent: { amount: String(14n * 10n ** 24n + 10n ** 21n - 1n) } },
        { parent: { locked: '1' } }, { protocol: { protocol_version: 90 } }, { gas: '999999999999' },
        { occupied: 'bridge' }, { missing: { block_hash: neutral } }, { missing: { requested_account_id: prior.parent.account_id } },
        { network: 'mainnet' }, { ownerPermission: {} },
    ]) await assert.rejects(run('plan', changes));
});

test('wrong pins, malformed WASM and unknown modes stop before any RPC', async () => {
    const { request, calls } = mock('plan');
    for (const change of [{ mode: 'execute' }, { wasm: Buffer.from('invalid') },
        { wasm: Buffer.from('0061736d01000000', 'hex') }, ...[
        { bridge: pins.payments }, { vat: prior.market.vat_public_key }, { quote: 'ed25519:' + neutral },
        { taxOwner: undefined }, { unknown: pins.bridge },
    ].map(item => ({ pins: { ...pins, ...item } }))]) {
        await assert.rejects(inspectDirectSetup({ mode: 'plan', pins, wasm, ...change }, request));
    }
    assert.equal(calls.length, 0);
});

test('closed needs a fresh paused Market; acceptance needs an open one and permits publications', async () => {
    assert.equal((await run('closed')).mode, 'closed');
    const changes = { views: { get_publications_count: 4 }, permissions: { payments: { allowance: '100000000000000000000' } } };
    assert.equal((await run('acceptance', changes)).mode, 'acceptance');
    await assert.rejects(run('closed', changes));
    await assert.rejects(run('closed', { jobs: [{}] }));
    await assert.rejects(run('closed', { governance: { new_purchases_paused: false } }));
    await assert.rejects(run('acceptance', { governance: { new_purchases_paused: true } }));
});

test('rejects incorrect code, key scope, authorities, fees and runtime state at a pinned block', async () => {
    const root = rootState();
    root[root.length - 1] ^= 1;
    for (const changes of [
        { root }, { accounts: { market: { code_hash: neutral } } }, { accounts: { payments: { code_hash: final.block_hash } } },
        { accounts: { tax: { block_height: 1 } } }, { response: { block_hash: neutral } },
        { permissions: { payments: { receiver_id: prior.parent.account_id } } }, { permissions: { bridge: { allowance: '0' } } },
        { permissions: { relayer: { method_names: [...signing.relayer.methods, 'recover_studio'] } } },
        { adjustKeys: keys => keys.push(keys[0]) },
        { adjustKeys: (keys, role) => { if (role === 'bridge') keys[1].access_key.permission.FullAccess = true; } },
        { adjustKeys: (keys, role) => { if (role === 'payments') keys[1].access_key.permission = 'FullAccess'; } },
        { governance: { admin_account_id: accounts.bridge } }, { governance: { pending_bridge_account_id: accounts.relayer } },
        ...[{ get_tax_account_id: accounts.bridge }, { get_payment_operator_id: accounts.relayer },
            { get_vat_public_key: pins.bridge }, { get_pending_code_upgrade: {} }, { get_pending_role_rotation: {} },
            { direct_studio_enabled: false }, { get_storage_reserve_status: {} }, { get_escrow_balance: '1' }].map(views => ({ views })),
    ]) await assert.rejects(run('closed', changes));
});
