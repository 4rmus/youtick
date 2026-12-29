// One owner-signed, zero-deposit receipt for an already reserved testnet
// account. The installer never creates accounts, funds them or holds a key.
import { createHash } from 'node:crypto';
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
    actions, baseDecode, baseEncode, createTransaction, encodeTransaction,
    KeyType, PublicKey, Signature, SignedTransaction,
} from 'near-api-js';
import { VIEWER_GATE as gate } from '../src/recovery/profile.ts';
import { viewerBudget } from '../../../contracts/viewer-gate/budget.mjs';

const zero = '1'.repeat(32);
// A sponsored account can hold 10 NEAR. Its recovery key still has a
// separate maximum allowance of one NEAR.
const oneNear = 10n ** 24n;
const maxAccountBalance = 10n * oneNear;
const maxRecoveryAllowance = oneNear;
const initGas = 50_000_000_000_000n;
const hash = data => createHash('sha256').update(data).digest();
export const digest = data => hash(data).toString('hex');
export const sources = Object.freeze(['https://test.rpc.fastnear.com', 'https://archival-rpc.testnet.fastnear.com']);

function need(ok, code) {
    if (!ok) throw new Error('viewer_bootstrap_' + code);
}

function keyBytes(key) {
    const p = PublicKey.from(key);
    need(p.keyType === KeyType.ED25519 && p.toString() === key, 'key_type');
    return Buffer.from(p.data);
}

function validHash(s) {
    return typeof s === 'string' && /^[0-9a-f]{64}$/.test(s) && s !== '0'.repeat(64);
}

function hash58(value) {
    return typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)
        && baseDecode(value).length === 32 && baseEncode(baseDecode(value)) === value && value !== zero;
}

function amount(s) {
    need(typeof s === 'string' && /^[1-9][0-9]{0,25}$/.test(s), 'amount');
    return BigInt(s);
}

function reviewed(policy) {
    need(policy.network === 'testnet' && policy.account === gate
        && gate === 'yt-viewer-v3.testnet', 'disabled_or_wrong_target');
    need(validHash(policy.setupReviewSha256) && validHash(policy.recoveryLifecycleReviewSha256)
        && policy.setupReviewSha256 !== policy.recoveryLifecycleReviewSha256, 'reviews');
    need(validHash(policy.wasmSha256) && validHash(policy.accountHistoryReviewSha256), 'review_pins');
    need(typeof policy.verifierHex === 'string' && /^[a-f0-9]{4050}$/.test(policy.verifierHex), 'verifier_length');
    const vk = Buffer.from(policy.verifierHex,'hex');
    need(digest(vk) === policy.verifierSha256 && vk.subarray(2016).every(b => !b), 'verifier');
    // Eleven uncompressed G1 points and five uncompressed G2 points.
    for (const [group, start, count, size] of [[bls.G1,0,11,96],[bls.G2,1056,5,192]]) {
        for (let i=0; i<count; i++) {
            const encoded = vk.subarray(start+i*size, start+(i+1)*size);
            const point = group.Point.fromBytes(encoded);
            point.assertValidity();
            need(!point.is0() && encoded.equals(point.toBytes(false)), 'verifier_point');
        }
    }
    need(Array.isArray(policy.voters) && policy.voters.length === 3 && policy.voters.every(validHash), 'voters');
    const voters = Buffer.from(policy.voters.join(''),'hex');
    const keys = [keyBytes(policy.ownerPublicKey), keyBytes(policy.recoveryPublicKey),
        ...policy.voters.map(key => Buffer.from(key,'hex'))];
    need(new Set(keys.map(key => key.toString('hex'))).size === 5, 'key_reuse');
    for (const key of keys) {
        const point = ed25519.Point.fromBytes(key);
        need(!point.is0() && point.isTorsionFree() && key.equals(point.toBytes()), 'key_invalid');
    }
    need(amount(policy.allowanceYocto) <= maxRecoveryAllowance, 'allowance');
    return { policy, vk, voters, codeHash: baseEncode(Buffer.from(policy.wasmSha256,'hex')) };
}

// A read-only reconciliation must remain possible after the release is
// disabled or its build artifact expires. It cannot produce a transaction.
export function verificationPins(policy) {
    return reviewed(policy);
}

export function materials(policy, wasm) {
    need(policy.enabled === true, 'disabled');
    const pins = reviewed(policy);
    need(digest(wasm) === policy.wasmSha256 && wasm.length <= 18000, 'wasm');
    const methods = WebAssembly.Module.exports(new WebAssembly.Module(wasm)).filter(e => e.kind === 'function');
    need(methods.map(e => e.name).sort().join() === 'init,recover,rotate_verifier', 'abi');
    return { ...pins, wasm };
}

export async function rpc(url, method, params) {
    need(sources.includes(url) && ['status','block','query','EXPERIMENTAL_protocol_config','tx','send_tx'].includes(method), 'rpc_target');
    if (method === 'send_tx') {
        const env = process.env;
        need(url === sources[0] && env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted'
            && env.GITHUB_JOB === 'install' && env.OPERATION === 'INSTALL_AND_REMOVE_OWNER_KEY'
            && env.GITHUB_RUN_ATTEMPT === '1' && env.GITHUB_REF === 'refs/heads/main'
            && env.GITHUB_REPOSITORY === '4rmus/youtick' && /^[1-9][0-9]*$/.test(env.ATTEMPT_ID), 'local_send_forbidden');
    }
    const id = 'viewer-install';
    const response = await fetch(url, { method:'POST', redirect:'error', signal:AbortSignal.timeout(30000),
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({jsonrpc:'2.0',id,method,params}) });
    need(response.status === 200, 'rpc_status');
    const doc = await response.json();
    if (method === 'query' && params.request_type === 'view_account' && doc.id === id
        && doc.error?.cause?.name === 'UNKNOWN_ACCOUNT' && doc.error.cause.info?.requested_account_id === gate
        && doc.error.cause.info?.block_hash === params.block_id) throw new Error('viewer_bootstrap_reserve_account_first');
    need(doc.jsonrpc === '2.0' && doc.id === id && !doc.error && doc.result && !doc.result.error, 'rpc_unverified');
    return doc.result;
}

function recoveryPermission(rule, policy) {
    const call = rule?.FunctionCall;
    return call && Object.keys(rule).length === 1 && call.receiver_id === gate
        && call.allowance === policy.allowanceYocto && Array.isArray(call.method_names)
        && call.method_names.length === 1 && call.method_names[0] === 'recover';
}

async function inspect(url, input, receiptBlock, read, now) {
    need((await read(url,'status',[])).chain_id === 'testnet','network');
    // Verify at the actual finalized installation block. Later JWKS/nonce
    // changes are legitimate and must not invalidate that initial state.
    const after = Boolean(receiptBlock);
    const { header } = await read(url,'block',after ? {block_id:receiptBlock} : {finality:'final'});
    const at = Number(BigInt(header.timestamp_nanosec)/1_000_000n);
    need(hash58(header.hash) && Number.isSafeInteger(header.height) && header.height > 0
        && Number.isSafeInteger(at) && at > 0 && (after ? header.hash === receiptBlock : at <= now+10000 && now-at < 120000), 'finality');
    const query = async (request_type, fields={}) => {
        const r = await read(url,'query',{request_type,account_id:gate,block_id:header.hash,...fields});
        need(r.block_hash === header.hash && r.block_height === header.height,'block_mismatch');
        return r;
    };
    const account = await query('view_account');
    need(account.locked === '0' && !account.global_contract_hash && !account.global_contract_account_id
        && account.code_hash === (after ? input.codeHash : zero), 'unexpected_account');
    const {keys} = await query('view_access_key_list');
    need(Array.isArray(keys) && keys.length === 1,'key_count');
    const [{public_key,access_key}] = keys;
    const rule = access_key.permission;
    const {values} = await query('view_state',{prefix_base64:'',include_proof:false});
    need(Array.isArray(values),'state');
    const {policy} = input;
    if (after) {
        need(public_key === policy.recoveryPublicKey && recoveryPermission(rule, policy), 'post_key');
        const expected = new Map([['vk',input.vk],['oracles',input.voters],['seen',Buffer.alloc(40960)],['jwks',Buffer.alloc(265)]]);
        for (const {key,value} of values) {
            const name = Buffer.from(key,'base64').toString();
            need(key === btoa(name) && expected.has(name) && value === expected.get(name).toString('base64'),'post_state');
            expected.delete(name);
        }
        need(expected.size === 0 && Number.isSafeInteger(account.storage_usage) && account.storage_usage >= 43523 && account.storage_usage <= 64000,'post_storage');
        return;
    }
    need(values.length === 0 && public_key === policy.ownerPublicKey && rule === 'FullAccess'
        && Number.isSafeInteger(access_key.nonce) && access_key.nonce >= 0,'not_pristine');
    const config = await read(url,'EXPERIMENTAL_protocol_config',{block_id:header.hash});
    const reserve = BigInt(viewerBudget(config, header.gas_price));
    const balance = amount(account.amount);
    need(balance >= reserve && balance <= maxAccountBalance && amount(policy.allowanceYocto) <= balance
        - BigInt(config.runtime_config.storage_amount_per_byte)*64000n - initGas*BigInt(header.gas_price), 'funding');
    return {block:header.hash, at, nonce:String(BigInt(access_key.nonce)+1n), balance:account.amount, reserve:String(reserve)};
}

async function before(input, read, now) {
    const [a,b] = await Promise.all(sources.map(url => inspect(url,input,false,read,now)));
    need(a.nonce === b.nonce && a.balance === b.balance, 'unsettled');
    return {...a,reserve: String(BigInt(a.reserve)>BigInt(b.reserve) ? a.reserve : b.reserve)};
}

function build(input, state) {
    const {policy, wasm, vk, voters} = input;
    const owner = PublicKey.from(policy.ownerPublicKey);
    return createTransaction(gate, owner, gate, BigInt(state.nonce), [
        actions.deployContract(wasm),
        actions.functionCall('init', Buffer.concat([vk, voters]), initGas, 0n),
        actions.addFunctionCallAccessKey(PublicKey.from(policy.recoveryPublicKey), gate, ['recover'], amount(policy.allowanceYocto)),
        actions.deleteKey(owner),
    ], baseDecode(state.block));
}

export async function prepare(input, read, now) {
    const state = await before(input,read,now);
    const encoded = Buffer.from(encodeTransaction(build(input,state)));
    return { account:gate, ...state, hash:baseEncode(hash(encoded)), unsigned:encoded.toString('base64') };
}

export async function confirm(input, plan, signature, read, now) {
    need(input.wasm && input.policy.enabled === true, 'disabled');
    need(plan.account === gate && hash58(plan.block) && Number.isSafeInteger(plan.at)
        && now >= plan.at && now-plan.at < 30*60_000,'expired_plan');
    const state = await before(input,read,now);
    need(plan.nonce === state.nonce && plan.balance === state.balance && BigInt(plan.reserve) >= BigInt(state.reserve),'changed_plan');
    const tx = build(input,{...state,block:plan.block});
    const encoded = Buffer.from(encodeTransaction(tx));
    need(plan.unsigned === encoded.toString('base64') && plan.hash === baseEncode(hash(encoded)), 'plan_mismatch');
    need(typeof signature === 'string' && /^[0-9a-f]{128}$/.test(signature), 'missing_signature');
    const data = Buffer.from(signature,'hex');
    need(PublicKey.from(input.policy.ownerPublicKey).verify(hash(encoded), data), 'owner_signature');
    const signed = new SignedTransaction({transaction:tx,signature:new Signature({keyType:KeyType.ED25519,data})});
    return Buffer.from(signed.encode()).toString('base64');
}

export async function verify(input, txHash, read, now) {
    need(hash58(txHash), 'hash');
    const blocks = await Promise.all(sources.map(async url => {
        const r = await read(url,'tx',{tx_hash:txHash,sender_account_id:gate,wait_until:'FINAL'});
        const tx = r.transaction;
        const first = r.transaction_outcome?.outcome;
        const receipt = r.receipts_outcome?.find(row => row.id === first?.status?.SuccessReceiptId);
        const batch = tx.actions;
        need(Array.isArray(batch) && batch.length === 4 && batch[0].DeployContract
            && batch[1].FunctionCall?.method_name === 'init' && batch[1].FunctionCall.deposit === '0'
            && String(batch[1].FunctionCall.gas) === String(initGas)
            && batch[1].FunctionCall.args === Buffer.concat([input.vk, input.voters]).toString('base64')
            && batch[2].AddKey?.public_key === input.policy.recoveryPublicKey
            && recoveryPermission(batch[2].AddKey.access_key?.permission, input.policy)
            && batch[3].DeleteKey?.public_key === input.policy.ownerPublicKey, 'receipt_actions');
        need(r.final_execution_status === 'FINAL' && tx.hash === txHash && tx.signer_id === gate && tx.receiver_id === gate
            && tx.public_key === input.policy.ownerPublicKey && r.status?.SuccessValue === ''
            && first?.receipt_ids?.includes(first.status.SuccessReceiptId) && receipt?.outcome?.executor_id === gate
            && receipt.outcome.status?.SuccessValue === '' && hash58(receipt.block_hash)
            && r.receipts_outcome.every(row => row.outcome?.status?.SuccessValue === ''), 'receipt');
        await inspect(url,input,receipt.block_hash,read,now);
        return receipt.block_hash;
    }));
    need(blocks[0] === blocks[1], 'receipt_block_disagreement');
}
