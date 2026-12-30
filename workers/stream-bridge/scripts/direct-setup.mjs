// Direct-01 only. The caller verifies the CI provenance before supplying the Market WASM.
// This module reads public final state. Only the owner signs and submits the reviewed actions.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { actions, baseDecode, baseEncode, PublicKey } from 'near-api-js';
import { planDirectTestnet } from '../../../scripts/prepare-direct-testnet.mjs';
import { pacedTransport, TESTNET_USDC, upfrontFee } from './v2-testnet-bootstrap.mjs';
import prior from './v2-testnet-bootstrap-policy.json' with { type: 'json' };

const { accounts, budget, signing } = planDirectTestnet();
const { market } = accounts;
const { admin, guardian } = prior.roles;
const owners = [
    [budget.parent, prior.parent.public_key],
    [admin, prior.governance_public_keys.admin],
    [guardian, prior.governance_public_keys.guardian],
];
const roles = Object.keys(accounts);
const fields = [...roles.map(role => role + 'Owner'), ...Object.keys(signing), 'vat', 'quote'];
const bytePrice = 10n ** 19n;
const reserve = 10n ** 24n;
const allowance = 2n * 10n ** 23n;
// Initialization includes the full configuration. The four single-state governance
// calls use the smaller envelope exercised with the attested Market in Sandbox.
const initGas = '100000000000000';
const governanceGas = '30000000000000';
const minimumRunway = 25_000n;
const check = (condition, reason) => { if (!condition) throw new Error('direct_setup_' + reason); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const b64 = bytes => Buffer.from(bytes).toString('base64');

function amount(value) {
    check(typeof value === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(value) && BigInt(value) < 2n ** 128n, 'amount');
    return BigInt(value);
}

// Reuse only the existing governance identities. No previous deployment action or nonce is an input.
function validatePins(pins) {
    check(prior.parent.account_id === budget.parent && prior.roles.platform === budget.parent
        && admin !== guardian && prior.roles.takedown === guardian, 'governance_policy');
    check(pins && Object.keys(pins).length === fields.length && fields.every(name => Object.hasOwn(pins, name)), 'pins');
    const seen = new Set([...owners.map(([, key]) => key), prior.market.vat_public_key, prior.market.quote_public_key,
        ...prior.accounts.flatMap(account => account.keys.map(key => key.public_key))]);
    for (const field of fields) {
        const value = pins[field];
        check(typeof value === 'string' && /^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) && !seen.has(value), 'pin');
        const key = PublicKey.from(value);
        check(key.data.length === 32 && key.data.some(byte => byte !== 0) && key.toString() === value, 'pin');
        seen.add(value);
    }
}

function accountKeys(role, pins) {
    const keys = [{ public_key: pins[role + 'Owner'], permission: 'FullAccess' }];
    if (signing[role]) {
        const { receiver, methods } = signing[role];
        check(receiver === market && allowance < amount(budget.fundingYocto[role]), 'scope');
        keys.push({ public_key: pins[role], permission: {
            FunctionCall: { receiver_id: receiver, method_names: methods, allowance: String(allowance) },
        } });
    }
    return keys;
}

function ownerSteps(pins, digest) {
    const call = (method, args = {}) => ({ kind: 'FunctionCall', method, args, gas: method === 'new' ? initGas : governanceGas, deposit: '0' });
    // new() does not pause purchases. Make the guardian pause the very next operation.
    const creationOrder = [...roles.filter(role => role !== 'market'), 'market'];
    const steps = creationOrder.map(role => {
        const batch = [{ kind: 'CreateAccount' }, { kind: 'Transfer', amount: budget.fundingYocto[role] },
            ...accountKeys(role, pins).map(key => ({ kind: 'AddKey', ...key }))];
        if (role === 'market') batch.push({ kind: 'DeployContract', file: 'market.wasm', sha256: digest },
            call('new', { config: {
                platform_account_id: budget.parent, bridge_account_id: accounts.bridge, takedown_authority_id: guardian,
                admin_account_id: admin, guardian_account_id: guardian, quote_public_key: b64(PublicKey.from(pins.quote).data),
                quote_key_version: 1, near_operational_reserve: String(reserve), tax_account_id: accounts.tax,
                vat_public_key: pins.vat, vat_key_version: 1, payment_operator_id: accounts.payments,
            } }));
        return { stage: 'create', signer: budget.parent, receiver: accounts[role], actions: batch };
    });
    const control = (stage, signer, method) => ({ stage, signer, receiver: market, actions: [call(method)] });
    return [...steps,
        control('close', guardian, 'pause_new_purchases'),
        control('after_confirmed_pause', admin, 'enable_direct_studio'),
        control('after_closed_approval', admin, 'request_new_purchases_unpause'),
        control('after_confirmed_request', admin, 'unpause_new_purchases')];
}

// Quote the same descriptors the owner receives. No transaction or signature is constructed.
function feeAction(item, wasm) {
    switch (item.kind) {
        case 'CreateAccount': return actions.createAccount();
        case 'Transfer': return actions.transfer(amount(item.amount));
        case 'DeployContract': return actions.deployContract(wasm);
        case 'FunctionCall': return actions.functionCall(item.method, item.args, amount(item.gas), amount(item.deposit));
        case 'AddKey': {
            const key = PublicKey.from(item.public_key);
            if (item.permission === 'FullAccess') return actions.addFullAccessKey(key);
            const rule = item.permission.FunctionCall;
            return actions.addFunctionCallAccessKey(key, rule.receiver_id, rule.method_names, amount(rule.allowance));
        }
        default: throw new Error('direct_setup_action');
    }
}

function liquid(account) {
    check(account.locked === '0' && Number.isSafeInteger(account.storage_usage) && account.storage_usage > 0, 'account');
    return amount(account.amount) - BigInt(account.storage_usage) * bytePrice;
}

async function plan({ rpc, query, protocol, block }, pins, wasm, digest) {
    for (const account of Object.values(accounts)) {
        check(await query('view_account', account, {}, true) === null, 'occupied');
    }
    const { gas_price } = await rpc('gas_price', [block.hash]);
    check(amount(gas_price) > 0n, 'gas');
    const steps = ownerSteps(pins, digest);
    const totals = new Map();
    for (const step of steps) {
        const fee = upfrontFee(step.actions.map(item => feeAction(item, wasm)), protocol, gas_price, 89);
        check(fee > 0n, 'fee');
        step.upfrontFeeYocto = String(fee);
        totals.set(step.signer, (totals.get(step.signer) ?? 0n) + fee);
    }
    const fees = [...totals.values()].reduce((sum, n) => sum + n, 0n);
    const funding = Object.values(budget.fundingYocto).reduce((sum, n) => sum + amount(n), 0n);
    check(fees <= amount(budget.maxFeesYocto) && funding + fees <= amount(budget.limitYocto), 'fee_limit');
    check(amount(budget.fundingYocto.market) >= reserve + (BigInt(wasm.length) + 8192n + minimumRunway) * bytePrice, 'storage');
    for (const [signer, fee] of totals) {
        const available = liquid(await query('view_account', signer));
        check(available >= (signer === budget.parent ? amount(budget.limitYocto) : fee), 'insufficient_funding');
    }
    return { budget, estimatedFeeYocto: String(fees), steps,
        instructions: [
            'Keep all Workers disabled. Recheck fees, remaining budget and permissions before each step. Confirm absence before each creation.',
            'Confirm each final outcome before advancing. On any partial state or unknown receipt stop and reconcile by hash. Never replay the batch.',
            'Pause immediately after Market creation. Verify empty paused state before the one-way direct selection. Run the closed check before requesting separate opening approval.',
        ] };
}

function checkKeys(list, role, pins, closed) {
    const expected = accountKeys(role, pins);
    check(Array.isArray(list) && list.length === expected.length, 'key_count');
    for (const { public_key, permission } of expected) {
        const actual = list.find(item => item.public_key === public_key)?.access_key?.permission;
        if (permission === 'FullAccess') {
            check(actual === 'FullAccess', 'owner_key');
            continue;
        }
        const rule = actual?.FunctionCall;
        const methods = permission.FunctionCall.method_names;
        check(rule?.receiver_id === market && Object.keys(actual).length === 1
            && amount(rule.allowance) > 0n && amount(rule.allowance) <= allowance
            && (!closed || amount(rule.allowance) === allowance) && Array.isArray(rule.method_names)
            && rule.method_names.length === methods.length && methods.every(m => rule.method_names.includes(m)), 'operator_key');
    }
}

// Market V2 state v4 has no view for the platform, takedown authority or quote public key.
// Match the Borsh prefix through quote_public_key. Map handles store only their prefix.
function checkRoot(values, pins) {
    check(values?.length === 1 && values[0].key === b64('STATE'), 'market_root');
    const bytes = Buffer.from(values[0].value, 'base64');
    let offset = 0;
    function expect(expected) {
        check(bytes.subarray(offset, offset + expected.length).equals(expected), 'market_root');
        offset += expected.length;
    }
    function vector(value) {
        const size = Buffer.alloc(4);
        size.writeUInt32LE(value.length);
        expect(size);
        expect(Buffer.from(value));
    }
    expect(Buffer.from([4, 0, 0, 0]));
    [budget.parent, admin, guardian, accounts.bridge].forEach(vector);
    expect(Buffer.alloc(3)); // No pending bridge, freeze or rotation timestamp.
    vector(guardian);
    for (const name of ['jobs', 'publications', 'asset-bindings', 'playback-bindings', 'tickets', 'creator-balances', 'takedowns']) {
        vector('market-v2:' + name);
    }
    offset += 16; // platform balance
    vector('market-v2:publication-ids');
    offset += 24; // publication count and platform NEAR balance
    vector(PublicKey.from(pins.quote).data);
}

async function verify({ query }, mode, pins, digest) {
    const closed = mode === 'closed';
    for (const [role, id] of Object.entries(accounts)) {
        const state = await query('view_account', id);
        check(state.code_hash === (role === 'market' ? baseEncode(Buffer.from(digest, 'hex')) : '1'.repeat(32))
            && liquid(state) > 0n && (!closed || amount(state.amount) >= amount(budget.fundingYocto[role])), 'account_state');
        checkKeys((await query('view_access_key_list', id)).keys, role, pins, closed);
    }
    const state = async prefix => (await query('view_state', market, { prefix_base64: b64(prefix) })).values;
    checkRoot(await state('STATE'), pins);
    if (closed) check((await state('market-v2:jobs'))?.length === 0, 'jobs_exist');
    async function view(method_name, args = {}) {
        const { result } = await query('call_function', market, { method_name, args_base64: b64(JSON.stringify(args)) });
        check(Array.isArray(result) && result.length <= 8192
            && result.every(n => Number.isInteger(n) && n >= 0 && n <= 255), 'view_bytes');
        return JSON.parse(Buffer.from(result).toString('utf8'));
    }
    const g = await view('get_governance_state');
    check(g.state_version === 4 && g.bridge_rotation_proposed_at_ms === null && g.pending_bridge_account_id === null
        && g.admin_account_id === admin && g.guardian_account_id === guardian && g.active_bridge_account_id === accounts.bridge
        && g.bridge_frozen === false && g.new_purchases_paused === closed, 'governance');
    const timers = await view('get_governance_timelocks');
    check(timers.new_purchases_unpause_requested_at_ms === null && timers.bridge_unfreeze_requested_at_ms === null
        && await view('get_pending_code_upgrade') === null, 'pending_governance');
    for (const role of ['ADMIN', 'GUARDIAN', 'PLATFORM', 'TAKEDOWN_AUTHORITY', 'PAYMENT_OPERATOR']) {
        check(await view('get_pending_role_rotation', { role }) === null, 'pending_rotation');
    }
    const storage = await view('get_storage_reserve_status');
    check(storage.reserve_covered === true && amount(storage.operational_reserve_yocto) === reserve
        && amount(storage.reserve_runway_bytes) >= minimumRunway, 'reserve');
    const publications = await view('get_publications_count');
    check(Number.isSafeInteger(publications) && publications >= 0 && (!closed || publications === 0)
        && await view('get_escrow_balance') === '0' && await view('get_public_testnet_beta_state') === null
        && await view('direct_studio_enabled') === true && await view('get_tax_account_id') === accounts.tax
        && await view('get_payment_operator_id') === accounts.payments && await view('get_usdc_contract_id') === TESTNET_USDC
        && await view('get_quote_key_version') === 1 && await view('get_vat_public_key', { key_version: 1 }) === pins.vat, 'market_state');
    return { publications, paused: closed, directStudio: true };
}

export async function inspectDirectSetup({ mode, pins, wasm }, request = pacedTransport()) {
    check(['plan', 'closed', 'acceptance'].includes(mode), 'mode');
    validatePins(pins);
    // The same CI artifact also contains CKD WASM. Reject a mix-up before quoting any owner action.
    check(Buffer.isBuffer(wasm) && wasm.length > 0 && wasm.length < 1_100_000, 'wasm');
    const methods = new Set(WebAssembly.Module.exports(new WebAssembly.Module(wasm))
        .filter(entry => entry.kind === 'function').map(entry => entry.name));
    check(['new', 'pause_new_purchases', 'enable_direct_studio', 'request_new_purchases_unpause',
        'unpause_new_purchases', 'direct_studio_enabled', ...Object.values(signing).flatMap(role => role.methods)]
        .every(method => methods.has(method)), 'wasm_methods');
    const wasmSha256 = sha256(wasm);
    async function rpc(method, params, missing = false) {
        const response = await request('https://test.rpc.fastnear.com/', {
            method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params }),
        });
        check(response.ok, 'rpc_http');
        const body = await response.json();
        check(body.jsonrpc === '2.0' && body.id === method && Boolean(body.result) !== Boolean(body.error), 'rpc_response');
        if (body.error) {
            const cause = body.error.cause;
            check(missing && cause?.name === 'UNKNOWN_ACCOUNT' && cause.info?.requested_account_id === params.account_id
                && cause.info?.block_hash === params.block_id, 'rpc_error');
            return null;
        }
        return body.result;
    }
    check((await rpc('status', [])).chain_id === 'testnet', 'network');
    const block = (await rpc('block', { finality: 'final' })).header;
    check(Number.isSafeInteger(block.height) && block.height > 0 && typeof block.hash === 'string'
        && baseDecode(block.hash).length === 32, 'final_block');
    const query = async (request_type, account_id, extra = {}, missing = false) => {
        const data = await rpc('query', { request_type, account_id, block_id: block.hash, ...extra }, missing);
        if (missing && data === null) return null;
        check(data.block_hash === block.hash && data.block_height === block.height && data.error === undefined, 'block_mismatch');
        return data;
    };
    const protocol = await rpc('EXPERIMENTAL_protocol_config', { block_id: block.hash });
    check(protocol.protocol_version === 89 && amount(protocol.runtime_config.storage_amount_per_byte) === bytePrice, 'protocol');
    for (const [id, public_key] of owners) {
        const key = await query('view_access_key', id, { public_key });
        check(key.permission === 'FullAccess' && Number.isSafeInteger(key.nonce) && key.nonce >= 0, 'governance_key');
    }
    const details = mode === 'plan' ? await plan({ rpc, query, protocol, block }, pins, wasm, wasmSha256)
        : await verify({ query }, mode, pins, wasmSha256);
    return { schema: 'youtick.direct-01.near.v1', mode, network: 'testnet', market, blockHeight: block.height, blockHash: block.hash,
        wasmSha256, pinsSha256: sha256(JSON.stringify(fields.map(name => [name, pins[name]]))), ...details };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const [mode, artifact, file, report, ...extra] = process.argv.slice(2);
        check(report && !extra.length && lstatSync(artifact).isFile() && lstatSync(file).isFile() && lstatSync(file).size < 4096, 'inputs');
        const pins = JSON.parse(readFileSync(file, 'utf8'));
        const result = await inspectDirectSetup({ mode, pins, wasm: readFileSync(artifact) });
        writeFileSync(report, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
        console.log(JSON.stringify({ mode, market, block: result.blockHeight, wasmSha256: result.wasmSha256 }));
    } catch (error) {
        console.error(/^(direct_setup|v2_bootstrap)_[a-z_]+$/.test(error.message) ? error.message : 'direct_setup_failed');
        process.exitCode = 1;
    }
}
