// Disposable NEAR Sandbox with synthetic accounts. No provider URL or wallet configuration.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { planDirectTestnet, RECOVERY_RELAYER_METHODS } from '../prepare-direct-testnet.mjs';

const root = resolve(import.meta.dirname, '../..');
const market = join(root, 'contracts/market-v2');
const require = createRequire(join(root, 'workers/relayer/package.json'));
const { KeyPair, KeyPairSigner, baseDecode, baseEncode, createTransaction, actions, encodeTransaction } = require('near-api-js');
const { accounts, signing: phone } = planDirectTestnet();
// This disposable instance also exercises both Studio recovery methods.
const signing = { ...phone, relayer: { ...phone.relayer, methods: RECOVERY_RELAYER_METHODS } };
const admin = 'admin.sandbox.testnet';
const guardian = 'guardian.sandbox.testnet';
const allowance = String(10n ** 25n);

function sandboxBinary() {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' });
    const pattern = 'contracts/market-v2/target/debug/build/near-sandbox-*/out/.near/near-sandbox-2.14.1/near-sandbox';
    for (const cwd of new Set([root, dirname(common.trim())])) {
        const [binary] = globSync(pattern, { cwd });
        if (binary) return join(cwd, binary);
    }
    throw new Error('Missing cached NEAR Sandbox 2.14.1 in the Market V2 build directory');
}

function buildMarket() {
    const target = 'wasm32-unknown-unknown';
    execFileSync('cargo', ['+1.97.1', 'build', '--release', '--locked', '--offline', '--target', target, '--target-dir', 'target'],
        { cwd: market, stdio: 'ignore', env: { ...process.env, RUSTUP_AUTO_INSTALL: '0' } });
    return readFileSync(join(market, 'target', target, 'release/youtick_market_v2.wasm'));
}

function startNode(directory, port, networkPort, chainId) {
    const binary = sandboxBinary();
    const options = { cwd: directory, stdio: 'ignore', env: { HOME: directory } };
    mkdirSync(directory, { mode: 0o700 });
    execFileSync(binary, ['--home', directory, 'init', '--fast', '--chain-id', chainId, '--account-id', 'sandbox'], options);
    const path = join(directory, 'config.json');
    const config = JSON.parse(readFileSync(path, 'utf8'));
    config.rpc.addr = '127.0.0.1:' + port;
    config.rpc.cors_allowed_origins = [];
    config.rpc.enable_debug_rpc = false;
    config.rpc.prometheus_addr = null;
    // Keep finality moving on idle chains with fewer disk writes than the 120 ms fast preset.
    config.consensus.min_block_production_delay = { secs: 0, nanos: 300_000_000 };
    config.gc_num_epochs_to_keep = 5;
    config.telemetry.endpoints = [];
    config.store.max_open_files = 3000;
    const network = config.network;
    network.addr = '127.0.0.1:' + networkPort;
    network.boot_nodes = '';
    network.trusted_stun_servers = [];
    network.tier1.enable_inbound = false;
    network.tier1.enable_outbound = false;
    network.experimental.inbound_disabled = true;
    network.experimental.network_config_overrides.outbound_disabled = true;
    writeFileSync(path, JSON.stringify(config));
    return spawn(binary, ['--home', directory, 'run'], options);
}

function fixture(wasm, keys) {
    const records = [];
    const codeHash = baseEncode(createHash('sha256').update(wasm).digest());
    function account(account_id, key, methods) {
        const isMarket = account_id === accounts.market;
        records.push({ Account: { account_id, account: {
            amount: String(100n * 10n ** 24n), locked: '0', code_hash: isMarket ? codeHash : '1'.repeat(32),
            storage_usage: 1024 + (isMarket ? wasm.length : 0),
        } } });
        if (key) records.push({ AccessKey: { account_id, public_key: key.getPublicKey().toString(), access_key: {
            nonce: 0, permission: { FunctionCall: { allowance, receiver_id: accounts.market, method_names: methods } },
        } } });
    }
    account(accounts.market);
    records.push({ Contract: { account_id: accounts.market, code: wasm.toString('base64') } });
    account(accounts.tax);
    account(admin, keys.admin, ['new', 'enable_direct_studio', 'request_new_purchases_unpause', 'unpause_new_purchases']);
    account(guardian, keys.guardian, ['pause_new_purchases']);
    for (const [role, scope] of Object.entries(signing)) account(scope.account, keys[role], scope.methods);
    return records;
}

async function seed(rpc, wasm, keys) {
    const fresh = () => KeyPair.fromRandom('ed25519');
    const boot = { ...keys, admin: fresh(), guardian: fresh() };
    const query = params => rpc('query', { finality: 'final', ...params });
    const view = async (method_name, args = {}) => {
        const result = await query({ request_type: 'call_function', account_id: accounts.market,
            method_name, args_base64: Buffer.from(JSON.stringify(args)).toString('base64') });
        return JSON.parse(Buffer.from(result.result).toString());
    };
    const call = async (account_id, key, method, args = {}) => {
        const publicKey = key.getPublicKey();
        const { nonce, block_hash } = await query({ request_type: 'view_access_key', account_id, public_key: publicKey.toString() });
        const tx = createTransaction(account_id, publicKey, accounts.market, BigInt(nonce) + 1n,
            [actions.functionCall(method, args, 100_000_000_000_000n, 0n)], baseDecode(block_hash));
        const { signedTransaction } = await new KeyPairSigner(key).signTransaction(tx);
        const outcome = await rpc('send_tx', { signed_tx_base64: Buffer.from(encodeTransaction(signedTransaction)).toString('base64'),
            wait_until: 'FINAL' });
        if (typeof outcome.status?.SuccessValue !== 'string') throw new Error('Sandbox transaction failed: ' + method);
    };

    await rpc('sandbox_patch_state', { records: fixture(wasm, boot) });
    for (let i = 0; i < 100; i++) {
        const list = await query({ request_type: 'view_access_key_list', account_id: admin });
        if (list.keys.length) break;
        await delay(100);
    }
    for (const [role, scope] of Object.entries(signing)) {
        const list = await query({ request_type: 'view_access_key_list', account_id: scope.account });
        const permission = list.keys[0]?.access_key.permission.FunctionCall;
        if (list.keys.length !== 1 || list.keys[0].public_key !== keys[role].getPublicKey().toString()
            || permission?.receiver_id !== scope.receiver || permission.allowance !== allowance
            || JSON.stringify(permission.method_names) !== JSON.stringify(scope.methods)) throw new Error('Invalid sandbox role: ' + role);
    }
    const vat = keys.vat.getPublicKey().toString();
    await call(admin, boot.admin, 'new', { config: {
        platform_account_id: 'platform.sandbox.testnet', bridge_account_id: accounts.bridge,
        takedown_authority_id: 'takedown.sandbox.testnet', admin_account_id: admin, guardian_account_id: guardian,
        quote_public_key: Buffer.from(fresh().getPublicKey().data).toString('base64'), quote_key_version: 1,
        near_operational_reserve: String(10n ** 24n), tax_account_id: accounts.tax,
        vat_public_key: vat, vat_key_version: 1, payment_operator_id: accounts.payments,
    } });
    await call(guardian, boot.guardian, 'pause_new_purchases');
    await call(admin, boot.admin, 'enable_direct_studio');
    await call(admin, boot.admin, 'request_new_purchases_unpause');
    await call(admin, boot.admin, 'unpause_new_purchases');
    const state = await view('get_governance_state');
    if (state.admin_account_id !== admin || state.guardian_account_id !== guardian
        || state.active_bridge_account_id !== accounts.bridge || state.bridge_frozen !== false || state.new_purchases_paused !== false
        || await view('get_payment_operator_id') !== accounts.payments || await view('get_tax_account_id') !== accounts.tax
        || await view('get_vat_public_key', { key_version: 1 }) !== vat || await view('get_publications_count') !== 0
        || await view('direct_studio_enabled') !== true) throw new Error('Sandbox Market verification failed');
}

export async function startChain({ directory, port, networkPort, keys }) {
    if (port === networkPort || ![port, networkPort].every(p => Number.isInteger(p) && p >= 1024 && p <= 65535)) {
        throw new Error('Expected two distinct local ports');
    }
    if (new Set([...Object.keys(signing), 'vat'].map(role => keys[role].getPublicKey().toString())).size !== 4) {
        throw new Error('Sandbox roles require independent test keys');
    }
    const rpcUrl = 'http://127.0.0.1:' + port;
    const chainId = 'youtick-sandbox-' + randomUUID();
    const wasm = buildMarket();
    const child = startNode(resolve(directory), port, networkPort, chainId);
    await once(child, 'spawn');
    const terminate = () => child.kill('SIGTERM');
    process.once('exit', terminate);
    const stopped = once(child, 'close').then(() => process.removeListener('exit', terminate));
    const close = async () => {
        terminate();
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        try { await stopped; } finally { clearTimeout(timer); }
    };
    const rpc = async (method, params = []) => {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error('NEAR Sandbox exited');
        // Direct socket only. Do not follow redirects or inherit a proxy from the environment.
        const response = await new Promise((resolve, reject) => {
            const req = request(rpcUrl, { method: 'POST', agent: false, signal: AbortSignal.timeout(15000),
                headers: { 'Content-Type': 'application/json' } }, resolve);
            req.once('error', reject);
            req.end(JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }));
        });
        let body = '';
        for await (const chunk of response.setEncoding('utf8')) body += chunk;
        const data = JSON.parse(body);
        if (response.statusCode !== 200 || data.id !== 1 || data.error || data.result?.error) {
            throw new Error('Sandbox RPC failed: ' + method);
        }
        return data.result;
    };
    try {
        let status;
        for (let i = 0; i < 150 && !status; i++) {
            try { status = await rpc('status'); } catch (error) {
                if (error.code !== 'ECONNREFUSED') throw error;
                await delay(100);
            }
        }
        if (status?.chain_id !== chainId) throw new Error('Missing or unexpected NEAR Sandbox network');
        await seed(rpc, wasm, keys);
        return { rpcUrl, child, close };
    } catch (error) {
        await close();
        throw error;
    }
}
