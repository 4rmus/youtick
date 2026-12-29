// Read-only testnet diagnostics. Never send a token, sign, submit or treat a
// historical success as authorization to use a verifier for another ticket.
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { CKD_TRUST_ROOTS, decodeG1, encodeG1 } from '../../lib/ticket-keys/ckd.ts';
import { MARKET_V2 } from '../../../../scripts/v2-testnet-release.mjs';
import { VIEWER_GATE } from '../../../../workers/relayer/src/recovery/profile.ts';

const endpoints = ['https://test.rpc.fastnear.com', 'https://archival-rpc.testnet.fastnear.com'];
const mpc = 'v1.signer-prod.testnet';
const google = 'https://accounts.google.com';
const certs = 'https://www.googleapis.com/oauth2/v3/certs';
// Public viewer evidence from lab run 52124163649. Never use this archive
// as a live gate profile. No SDK signer or relay is loaded by this command.
const historicalGate = 'yt-salt-261227.testnet';
const history = [
    ['87hCaoqzxozsHjzdm9fKjozmyUQeSwsWVKFgPEBfqyXK', 'c31c51f80f5be5e3cb76695c018e0ddea748f6f76b3c0875e5b31122e84dbd94'],
    ['HD4enjHeJN1ihB61hCtP2KAcXzMANHFJ8nhHjPfqXJre', '21e256d9bac10beb2527e49842158bb4d3a2aa9b1844bc40dd8d83a198e892a8'],
];

function need(ok) {
    if (!ok) throw new Error('unverified');
}

// Planning reserve, not a receipt. Includes room for the account, code, keys,
// verifier, nonce table, setup and two recoveries. Recheck before signing.
export function viewerBudget(config, gasPrice) {
    const storage = config?.runtime_config?.storage_amount_per_byte;
    const decimal = value => typeof value === 'string' && /^[1-9][0-9]{0,38}$/.test(value);
    need(config?.protocol_version === 89 && decimal(gasPrice) && decimal(storage));
    const bytes = BigInt(storage);
    const gas = BigInt(gasPrice);
    const reserve = bytes * 64_000n + gas * 350_000_000_000_000n + 2n;
    need(bytes <= 10n ** 19n && gas <= 10n ** 9n && reserve <= 10n ** 24n);
    return reserve.toString();
}

export function viewerAccountState(doc, block) {
    need(doc?.id === 'viewer-check' && doc.jsonrpc === '2.0');
    if (doc.error) {
        need(!doc.result && doc.error.cause?.name === 'UNKNOWN_ACCOUNT' && doc.error.cause.info?.block_hash === block
            && doc.error.cause.info?.requested_account_id === VIEWER_GATE);
        return 'absent';
    }
    need(doc.result?.block_hash === block && typeof doc.result?.code_hash === 'string');
    return 'occupied';
}

export async function checkGoogle(fetcher = fetch) {
    async function read(url) {
        const r = await fetcher(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10000) });
        need(r.ok);
        return r.json();
    }
    const meta = await read(google + '/.well-known/openid-configuration');
    need(meta.issuer === google && meta.authorization_endpoint === google + '/o/oauth2/v2/auth'
        && meta.jwks_uri === certs && Array.isArray(meta.response_types_supported)
        && meta.response_types_supported.includes('id_token'));
    const { keys } = await read(certs);
    need(Array.isArray(keys));
    const signing = keys.filter(key => key.kty === 'RSA' && key.alg === 'RS256' && key.use === 'sig'
        && key.e === 'AQAB' && typeof key.kid === 'string' && /^[a-f0-9]{40}$/.test(key.kid)
        && typeof key.n === 'string' && /^[A-Za-z0-9_-]{342}$/.test(key.n));
    need(signing.length && new Set(signing.map(key => key.kid)).size === signing.length);
    return { signingKeys: signing.length };
}

export function checkGate(gate, keys, usage) {
    need(Array.isArray(keys) && Array.isArray(usage.values) && usage.values.length <= 1);
    const permission = keys[0]?.access_key?.permission;
    const rule = permission?.FunctionCall;
    const restricted = keys.length === 1 && !!rule && Object.keys(permission).length === 1
        && rule.receiver_id === gate && Array.isArray(rule.method_names)
        && rule.method_names.length === 1 && rule.method_names[0] === 'recover';
    const row = usage.values[0];
    if (usage.values.length) need(row?.key === 'bg==' && ['AA==', 'AQ==', 'Ag=='].includes(row.value));
    return { restricted, remaining: 2 - (row ? Buffer.from(row.value, 'base64')[0] : 0) };
}

// Follow the returned promise, rather than accepting an unrelated successful
// MPC receipt somewhere in the same transaction. No plaintext key is opened.
export function checkMpcResult(raw, gate, hash, argsSha256) {
    const tx = raw.transaction;
    const result = raw.status?.SuccessValue;
    need(raw.final_execution_status === 'FINAL' && typeof result === 'string' && result.length > 0
        && Object.keys(raw.status).length === 1
        && tx?.hash === hash && tx.signer_id === gate && tx.receiver_id === gate
        && raw.transaction_outcome?.id === hash && tx.actions?.length === 1);
    const call = tx.actions[0].FunctionCall;
    need(call?.method_name === 'recover' && Object.keys(tx.actions[0]).length === 1
        && call.deposit === '0' && typeof call.args === 'string'
        && createHash('sha256').update(Buffer.from(call.args, 'base64')).digest('hex') === argsSha256);
    const receipts = new Map(raw.receipts_outcome.map(row => [row.id, row.outcome]));
    need(receipts.size === raw.receipts_outcome.length);
    const success = o => o?.status && Object.keys(o.status).length === 1
        && (typeof o.status.SuccessReceiptId === 'string' || typeof o.status.SuccessValue === 'string');
    need(success(raw.transaction_outcome.outcome) && raw.receipts_outcome.every(row => success(row.outcome)));
    let current = raw.transaction_outcome.outcome;
    for (const executor of [gate, mpc, mpc]) {
        const next = current.status?.SuccessReceiptId;
        need(typeof next === 'string' && current.receipt_ids?.includes(next));
        current = receipts.get(next);
        receipts.delete(next);
        need(current?.executor_id === executor);
    }
    need(current.status?.SuccessValue === result);
    const reply = JSON.parse(Buffer.from(result, 'base64').toString());
    need(Object.keys(reply).sort().join() === 'big_c,big_y');
    for (const point of [reply.big_c, reply.big_y]) {
        const decoded = decodeG1(point);
        need(!decoded.is0() && encodeG1(decoded) === point);
    }
}

const lastRead = new Map();
async function read(host, method, params) {
    need(endpoints.includes(host) && ['status', 'block', 'query', 'tx', 'EXPERIMENTAL_protocol_config'].includes(method));
    const body = JSON.stringify({ id: 'viewer-check', jsonrpc: '2.0', method, params });
    for (let attempt = 0; attempt < 2; attempt++) {
        const delay = (lastRead.get(host) ?? 0) + 1200 - Date.now();
        if (delay > 0) await wait(delay);
        lastRead.set(host, Date.now());
        const res = await fetch(host, { method: 'POST', redirect: 'error', credentials: 'omit',
            headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000), body });
        if (res.status === 429 && !attempt) {
            await res.body?.cancel();
            const retry = res.headers.get('retry-after') ?? '5';
            need(/^\d+$/.test(retry) && Number(retry) <= 60);
            await wait(Math.max(5, Number(retry)) * 1000);
            continue;
        }
        need(res.ok);
        const doc = await res.json();
        if (method === 'query' && params.request_type === 'view_account' && params.account_id === VIEWER_GATE) {
            return viewerAccountState(doc, params.block_id);
        }
        need(doc.id === 'viewer-check' && !doc.error && doc.result && !doc.result.error);
        return doc.result;
    }
}

async function inspect(host) {
    need((await read(host, 'status', [])).chain_id === 'testnet');
    const { header } = await read(host, 'block', { finality: 'final' });
    need(Number.isSafeInteger(header.height) && typeof header.hash === 'string' && header.hash);
    const query = async (account_id, request_type, args = {}) => {
        const v = await read(host, 'query', { request_type, account_id, block_id: header.hash, ...args });
        need(v.block_hash === header.hash);
        return v;
    };
    const view = async (account, method_name, args = {}) => {
        const args_base64 = Buffer.from(JSON.stringify(args)).toString('base64');
        return JSON.parse(Buffer.from((await query(account, 'call_function', { method_name, args_base64 })).result).toString());
    };
    const expected = CKD_TRUST_ROOTS.testnet.find(root => root.role === 'current');
    need(expected && await view(mpc, 'public_key', { domain_id: 2 }) === expected.mpcPublicKey);
    const account = await read(host, 'query', { request_type: 'view_account', account_id: VIEWER_GATE, block_id: header.hash });
    const config = await read(host, 'EXPERIMENTAL_protocol_config', { block_id: header.hash });
    const plannedReserveYocto = viewerBudget(config, header.gas_price);
    const publications = await view(MARKET_V2, 'get_publications_count');
    const governance = await view(MARKET_V2, 'get_governance_state');
    need(Number.isSafeInteger(publications) && typeof governance.bridge_frozen === 'boolean');
    const keys = await query(historicalGate, 'view_access_key_list');
    const usage = await query(historicalGate, 'view_state', { prefix_base64: 'bg==', include_proof: false });
    return { block: header.height, domain2Matches: true, publications, bridgeFrozen: governance.bridge_frozen,
        viewer: { gate: VIEWER_GATE, account, plannedReserveYocto },
        historicalGate: checkGate(historicalGate, keys.keys, usage) };
}

async function archivedProofs() {
    for (const [hash, argsSha256] of history) {
        const raw = await read(endpoints[1], 'tx', { sender_account_id: historicalGate, tx_hash: hash, wait_until: 'FINAL' });
        checkMpcResult(raw, historicalGate, hash, argsSha256);
    }
    return history.length;
}

if (import.meta.main) {
    const safe = async task => task.catch(() => null);
    const [googleMetadata, regular, archival] = await Promise.all([
        safe(checkGoogle()), safe(inspect(endpoints[0])), safe(inspect(endpoints[1])),
    ]);
    const historicalReplies = await safe(archivedProofs());
    console.log(JSON.stringify({ googleMetadata, regular, archival, historicalReplies, liveRecoveryTested: false }));
    if (!googleMetadata || !regular || !archival || !historicalReplies) process.exitCode = 1;
}
