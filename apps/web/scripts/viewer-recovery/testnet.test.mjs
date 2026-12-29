import assert from 'node:assert/strict';
import test from 'node:test';
import { checkGate, checkMpcResult, checkGoogle, viewerAccountState, viewerBudget } from './testnet.mjs';

test('only an explicit absence at the requested final block is an unused viewer account', () => {
    const info = { requested_account_id: 'yt-viewer-v3.testnet', block_hash: 'final' };
    const meta = { jsonrpc: '2.0', id: 'viewer-check' };
    const absent = { ...meta, error: { cause: { name: 'UNKNOWN_ACCOUNT', info } } };
    assert.equal(viewerAccountState(absent, 'final'), 'absent');
    assert.equal(viewerAccountState({ ...meta, result: { block_hash: 'final', code_hash: 'hash' } }, 'final'), 'occupied');
    assert.throws(() => viewerAccountState(absent, 'other'));
    assert.throws(() => viewerAccountState({ ...meta, error: { cause: { name: 'TIMEOUT', info } } }, 'final'));
    assert.throws(() => viewerAccountState({ ...absent, result: {} }, 'final'));
    assert.throws(() => viewerAccountState({ ...meta, result: null }, 'final'));
    info.requested_account_id = 'other.testnet';
    assert.throws(() => viewerAccountState(absent, 'final'));
});

test('keeps the viewer setup estimate in integer yoctoNEAR and stops on fee or protocol drift', () => {
    const config = { protocol_version: 89, runtime_config: { storage_amount_per_byte: '10000000000000000000' } };
    assert.equal(viewerBudget(config, '100000000'), '675000000000000000000002');
    assert.equal(viewerBudget(config, '1000000000'), '990000000000000000000002');
    for (const price of [null, 1e8, '0', '1000000001']) assert.throws(() => viewerBudget(config, price));
    assert.throws(() => viewerBudget({ ...config, protocol_version: 90 }, '100000000'));
    config.runtime_config.storage_amount_per_byte = '10000000000000000001';
    assert.throws(() => viewerBudget(config, '100000000'));
});

const gate = 'example.testnet';
const restricted = { access_key: { permission: { FunctionCall: { receiver_id: gate, method_names: ['recover'] } } } };
const limit = n => ({ values: [{ key: 'bg==', value: Buffer.from([n]).toString('base64') }] });

test('requires an exclusive recover key and both slots before enrollment', () => {
    assert.deepEqual(checkGate(gate, [restricted], { values: [] }), { restricted: true, remaining: 2 });
    assert.deepEqual(checkGate(gate, [{ access_key: { permission: 'FullAccess' } }], limit(2)),
        { restricted: false, remaining: 0 });
    assert.equal(checkGate(gate, [restricted, restricted], limit(1)).restricted, false);
    assert.equal(checkGate('other.testnet', [restricted], limit(1)).restricted, false);
    assert.equal(checkGate(gate, [restricted], limit(1)).remaining, 1);
    for (const usage of [{}, { values: [{ key: 'bg==', value: '' }] }, limit(3), { values: [{ key: 'other' }] }]) {
        assert.throws(() => checkGate(gate, [restricted], usage));
    }
});

test('requires the fixed Google issuer, authorization endpoint and signing key service', async () => {
    const metadata = { issuer: 'https://accounts.google.com', authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs', response_types_supported: ['id_token'] };
    const calls = [];
    const fetcher = async (url, init) => {
        calls.push(url);
        assert.equal(init.redirect, 'error');
        return Response.json(metadata);
    };
    for (const field of ['issuer', 'authorization_endpoint', 'jwks_uri']) {
        const saved = metadata[field];
        metadata[field] = 'https://other.invalid/';
        await assert.rejects(checkGoogle(fetcher));
        metadata[field] = saved;
    }
    assert.equal(calls.length, 3);
    assert.ok(calls.every(url => url === 'https://accounts.google.com/.well-known/openid-configuration'));
});

test('rejects failed, pending or unrelated transactions before accepting MPC evidence', () => {
    const hash = 'a'.repeat(44);
    const tx = { final_execution_status: 'FINAL', status: { SuccessValue: '' },
        transaction: { hash, signer_id: gate, receiver_id: gate, actions: [{ FunctionCall: { method_name: 'recover', deposit: '0' } }] },
        transaction_outcome: { id: hash }, receipts_outcome: [] };
    for (const changes of [{}, { final_execution_status: 'EXECUTED' }, { status: { Failure: {} } },
        { transaction: { ...tx.transaction, signer_id: 'wrong.testnet' } }]) {
        assert.throws(() => checkMpcResult({ ...tx, ...changes }, gate, hash));
    }
});

test('follows only the matching final MPC promise and rejects conflicting RPC statuses', async () => {
    const { createHash } = await import('node:crypto');
    const { generateEphemeralKeyPV } = await import('../../lib/ticket-keys/ckd.ts');
    const mpc = 'v1.signer-prod.testnet';
    const result = base64Reply();
    function base64Reply() {
        return Buffer.from(JSON.stringify({
            big_y: generateEphemeralKeyPV().pk1, big_c: generateEphemeralKeyPV().pk1,
        })).toString('base64');
    }
    const outcome = (executor_id, id) => ({ executor_id, receipt_ids: id ? [id] : [],
        status: id ? { SuccessReceiptId: id } : { SuccessValue: result } });
    const args = Buffer.from('public fixture');
    const pin = createHash('sha256').update(args).digest('hex');
    const tx = { final_execution_status: 'FINAL', status: { SuccessValue: result },
        transaction: { hash: 'hash', signer_id: gate, receiver_id: gate,
            actions: [{ FunctionCall: { method_name: 'recover', args: args.toString('base64'), deposit: '0' } }] },
        transaction_outcome: { id: 'hash', outcome: outcome(gate, '1') },
        receipts_outcome: [{ id: '1', outcome: outcome(gate, '2') }, { id: '2', outcome: outcome(mpc, '3') },
            { id: '3', outcome: outcome(mpc) }] };
    checkMpcResult(tx, gate, 'hash', pin);
    for (const alter of [
        t => { t.status.Failure = {}; },
        t => { t.transaction_outcome.outcome.status.Failure = {}; },
        t => { t.receipts_outcome[2].outcome.status.Failure = {}; },
        t => { t.receipts_outcome[1].outcome.executor_id = gate; },
        t => { t.receipts_outcome[0].outcome.receipt_ids = []; },
        t => { t.transaction.actions[0].FunctionCall.args = 'YmFk'; },
        t => { t.transaction.actions[0].FunctionCall.deposit = '1'; },
        t => { t.receipts_outcome.push(t.receipts_outcome[0]); },
        t => { t.status.SuccessValue = base64Reply(); },
    ]) {
        const changed = structuredClone(tx);
        alter(changed);
        assert.throws(() => checkMpcResult(changed, gate, 'hash', pin));
    }
});
