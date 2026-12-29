// No network, disk keys or real signatures. The authority and both RPCs
// below are disposable fixtures; every unexpected method fails the test.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { baseDecode, baseEncode, decodeSignedTransaction, decodeTransaction, KeyPair } from 'near-api-js';
import { confirm, digest, materials, prepare, sources, verify, verificationPins } from './bootstrap.mjs';
import { checkContext, submitOnce } from './install-viewer.mjs';

const gate = 'yt-viewer-v3.testnet';
const time = Date.now();
const hash = value => baseEncode(createHash('sha256').update(value).digest());
const owner = KeyPair.fromRandom('ed25519');
const recovery = KeyPair.fromRandom('ed25519');
const voter = () => Buffer.from(KeyPair.fromRandom('ed25519').getPublicKey().data).toString('hex');
const votes = [voter(),voter(),voter()];
const vk = Buffer.concat([
    ...Array(11).fill(bls.G1.Point.BASE.toBytes(false)),
    ...Array(5).fill(bls.G2.Point.BASE.toBytes(false)),
    Buffer.alloc(9),
]);
// Minimal module to check the export allowlist. The contract CI job runs
// the real Rust build separately.
const exports = ['init','recover','rotate_verifier'].flatMap((name,i) => [name.length,...Buffer.from(name),0,i]);
const wasm = Buffer.from([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,4,3,0,0,0,7,1+exports.length,3,...exports,
    10,10,3,2,0,11,2,0,11,2,0,11]);
const policy = { enabled:true,network:'testnet',account:gate,wasmSha256:digest(wasm),
    ownerPublicKey:owner.getPublicKey().toString(),recoveryPublicKey:recovery.getPublicKey().toString(),
    verifierHex:vk.toString('hex'),verifierSha256:digest(vk),voters:votes,allowanceYocto:'20000000000000000000000',
    accountHistoryReviewSha256:digest('fixture history'),setupReviewSha256:digest('fixture review'),recoveryLifecycleReviewSha256:digest('fixture lifecycle') };
const input = materials(policy, wasm);
const b64 = b => Buffer.from(b).toString('base64');
const sign = plan => Buffer.from(owner.sign(baseDecode(plan.hash)).signature).toString('hex');

function fixture(balance = '800000000000000000000000') {
    let installed = false;
    const seen = [];
    let sent;
    const mock = async (url, method, params) => {
        assert.ok(sources.includes(url));
        const block = installed ? hash('receipt-block') : hash(url + (mock.advance ?? ''));
        seen.push(method);
        if (method === 'status') return {chain_id:'testnet'};
        if (method === 'block') {
            assert.deepEqual(params,params.block_id ? {block_id:block} : {finality:'final'});
            return {header:{hash:block,height:42,timestamp_nanosec:String(BigInt(time)*1000000n),gas_price:'100000000'}};
        }
        if (method === 'EXPERIMENTAL_protocol_config') {
            assert.equal(params.block_id,block);
            return {protocol_version:89,runtime_config:{storage_amount_per_byte:'10000000000000000000'}};
        }
        if (method === 'send_tx') {
            assert.equal(url,sources[0]);
            assert.equal(params.wait_until,'FINAL');
            assert.equal(installed,false);
            sent = decodeSignedTransaction(Buffer.from(params.signed_tx_base64,'base64'));
            installed = true;
            return {transaction:{hash:mock.txHash}};
        }
        if (method === 'tx') {
            assert.equal(installed,true);
            assert.deepEqual(params,{tx_hash:mock.txHash,sender_account_id:gate,wait_until:'FINAL'});
            return {final_execution_status:'FINAL', status:{SuccessValue:''},
                transaction:{hash:mock.txHash,signer_id:gate,receiver_id:gate,public_key:policy.ownerPublicKey,
                    actions:[{DeployContract:{}},{FunctionCall:{method_name:'init',deposit:'0',gas:50000000000000,
                        args:b64(Buffer.concat([vk,input.voters]))}},{AddKey:{public_key:policy.recoveryPublicKey, access_key:{permission:{
                            FunctionCall:{receiver_id:gate,method_names:['recover'],allowance:policy.allowanceYocto}
                        }}}},
                        {DeleteKey:{public_key:policy.ownerPublicKey}}]},
                transaction_outcome:{outcome:{receipt_ids:['r'],status:{SuccessReceiptId:'r'}}},
                receipts_outcome:[{id:'r',block_hash:block,outcome:{executor_id:gate,status:{SuccessValue:''}}}]};
        }
        assert.equal(method,'query');
        assert.equal(params.account_id,gate);
        assert.equal(params.block_id,block);
        const head = {block_hash:block,block_height:42};
        if (params.request_type === 'view_account') return { ...head, amount:balance,
            code_hash:installed ? input.codeHash : '1'.repeat(32),locked:'0',storage_usage:installed?62000:100 };
        if (params.request_type === 'view_access_key_list') return { ...head, keys:[installed
            ? { public_key:policy.recoveryPublicKey,access_key:{nonce:1,permission:{FunctionCall:{
                receiver_id:gate,method_names:['recover'],allowance:policy.allowanceYocto,
            }}} } : {public_key:policy.ownerPublicKey,access_key:{nonce:17,permission:'FullAccess'}}] };
        assert.equal(params.request_type,'view_state');
        assert.equal(params.prefix_base64,'');
        const state = { vk,oracles:input.voters,jwks:Buffer.alloc(265),seen:Buffer.alloc(40960) };
        return { ...head, values:installed ? Object.entries(state).map(([k,v])=>({key:b64(k),value:b64(v)})) : [] };
    };
    return { mock, seen, signed:()=>sent, change:mutate=>async(url,method,params)=>{
        const response = await mock(url,method,params);
        if (url===sources[1]) mutate(response,method,params);
        return response;
    }};
}

test('the committed installer cannot use missing material, substituted code or shared keys', () => {
    const checked = JSON.parse(readFileSync(new URL('../../../contracts/viewer-gate/bootstrap-policy.json',import.meta.url)));
    assert.equal(checked.account,gate);
    assert.equal(checked.network,'testnet');
    assert.throws(()=>materials({...checked,enabled:false},wasm),/disabled/);
    assert.throws(()=>materials({...policy,accountHistoryReviewSha256:null},wasm),/review_pins/);
    for (const change of [{network:'mainnet'},{account:'other.testnet'},{wasmSha256:digest('other')},
        {ownerPublicKey:policy.recoveryPublicKey},{allowanceYocto:'0'},{voters:[votes[0],votes[0],votes[2]]},
        {voters:[...votes.slice(0,2),Buffer.from(owner.getPublicKey().data).toString('hex')]},
        {recoveryLifecycleReviewSha256:null},{verifierHex:'00'.repeat(2025),verifierSha256:digest(Buffer.alloc(2025))}]) {
        assert.throws(()=>materials({...policy,...change},wasm));
    }
});

test('owner signs one exact self-call batch with no transfer, no retained owner access and no extra methods',async()=>{
    const {mock,seen,signed} = fixture();
    const plan = await prepare(input,mock,time);
    assert.equal(plan.reserve,'675000000000000000000002');
    assert.equal(seen.includes('send_tx'),false);
    const decoded=decodeTransaction(Buffer.from(plan.unsigned,'base64'));
    assert.equal(decoded.signerId,gate);
    assert.equal(decoded.receiverId,gate);
    assert.equal(decoded.nonce,18n);
    assert.deepEqual(decoded.actions.flatMap(a=>Object.keys(a)),['deployContract','functionCall','addKey','deleteKey']);
    const [deploy,init,add,remove]=decoded.actions;
    assert.deepEqual(Buffer.from(deploy.deployContract.code),wasm);
    assert.equal(init.functionCall.methodName,'init');
    assert.equal(init.functionCall.deposit,0n);
    assert.equal(init.functionCall.gas,50000000000000n);
    assert.deepEqual(Buffer.from(init.functionCall.args),Buffer.concat([vk,input.voters]));
    assert.equal('ed25519:'+baseEncode(Uint8Array.from(add.addKey.publicKey.ed25519Key.data)),policy.recoveryPublicKey);
    const permission=add.addKey.accessKey.permission.functionCall;
    assert.equal(permission.receiverId,gate);
    assert.deepEqual(permission.methodNames,['recover']);
    assert.equal(permission.allowance,BigInt(policy.allowanceYocto));
    assert.equal('ed25519:'+baseEncode(Uint8Array.from(remove.deleteKey.publicKey.ed25519Key.data)),policy.ownerPublicKey);
    mock.txHash=plan.hash;
    mock.advance='newer final block';
    await submitOnce(input,plan,sign(plan),mock,time);
    assert.equal(baseEncode(Uint8Array.from(signed().transaction.blockHash)),plan.block);
    assert.ok(owner.getPublicKey().verify(baseDecode(plan.hash),Uint8Array.from(signed().signature.ed25519Signature.data)));
    assert.equal(seen.filter(n=>n==='send_tx').length,1);
    assert.equal(seen.filter(n=>n==='tx').length,2);
    await assert.rejects(prepare(input,mock,time),/unexpected_account/);
});

test('the sponsored 10 NEAR balance changes neither the signed batch nor its spending authority', async () => {
    const one = 10n ** 24n;
    const { mock, seen } = fixture(String(10n * one));
    const plan = await prepare(input, mock, time);
    const original = await prepare(input, fixture(String(one)).mock, time);
    assert.equal(plan.balance, '10000000000000000000000000');
    assert.equal(plan.reserve, '675000000000000000000002');
    assert.equal(plan.unsigned, original.unsigned);
    assert.equal(plan.hash, original.hash);
    await confirm(input, plan, sign(plan), mock, time);
    await assert.rejects(confirm(input, plan, sign(plan), fixture(String(10n * one - 1n)).mock, time), /changed_plan/);
    await assert.rejects(prepare(input, fixture(String(10n * one + 1n)).mock, time), /funding/);
    await assert.rejects(prepare(input, fixture(String(BigInt(plan.reserve) - 1n)).mock, time), /funding/);
    const maximum = materials({ ...policy, allowanceYocto: String(one) }, wasm);
    await prepare(maximum, mock, time);
    assert.throws(() => materials({ ...policy, allowanceYocto: String(one + 1n) }, wasm), /allowance/);
    assert.equal(seen.includes('send_tx'), false);
});

test('failure at either independent read stops the plan, even after initial approval',async()=>{
    const {mock,seen,change}=fixture();
    const plan=await prepare(input,mock,time);
    for(const mutate of [
        r=>{if(r.chain_id) r.chain_id='mainnet';},
        r=>{if(r.header) r.header.timestamp_nanosec='1';},
        r=>{if(r.amount) r.amount='1';},
        r=>{if(r.amount) r.amount='1000000000000000000000001';},
        r=>{if(r.block_hash) r.block_hash=hash('different');},
        r=>{if(r.code_hash) r.code_hash=input.codeHash;},
        r=>{if(r.values) r.values.push({key:'some_state'});},
        r=>{if(r.keys) r.keys[0].access_key.nonce++;},
        r=>{if(r.keys) r.keys.push(r.keys[0]);},
        r=>{if(r.keys) r.keys[0].public_key=policy.recoveryPublicKey;},
        r=>{if(r.keys) r.keys[0].access_key.permission={FunctionCall:{}};},
        r=>{if(r.protocol_version) r.protocol_version++;},
    ]) await assert.rejects(confirm(input,plan,sign(plan),change(mutate),time));
    await assert.rejects(prepare(input,async()=>{throw Error('UNKNOWN_ACCOUNT');},time));
    assert.ok(!seen.includes('send_tx'));
});

test('expired plans, changed bytes, wrong signatures and changed nonces never broadcast',async()=>{
    const {mock,seen}=fixture();
    const plan=await prepare(input,mock,time);
    for(const edit of [{nonce:'20'},{account:'other.testnet'},{unsigned:'bad'},{hash:hash('other')},{block:hash('later')}]){
        await assert.rejects(submitOnce(input,{...plan,...edit},sign(plan),mock,time));
    }
    await assert.rejects(submitOnce(input,plan,sign(plan),mock,time+1800000),/expired_plan/);
    await assert.rejects(submitOnce(input,plan,'00'.repeat(64),mock,time),/owner_signature/);
    assert.ok(!seen.includes('send_tx'));
});

test('a lost broadcast response is reconciled by hash, never by retrying',async()=>{
    const {mock,seen,change}=fixture();
    const plan=await prepare(input,mock,time);
    mock.txHash=plan.hash;
    await assert.rejects(submitOnce(input,plan,sign(plan),async(...args)=>{
        const result=await mock(...args);
        if(args[1]==='send_tx')throw Error('timeout');
        return result;
    },time),/timeout/);
    const pins = verificationPins({...policy,enabled:false});
    await verify(pins,plan.hash,mock,time+86_400_000);
    await assert.rejects(confirm(pins,plan,sign(plan),mock,time), /disabled/);
    for(const mutate of [
        r=>{if(r.transaction)r.transaction.hash=hash('other');},
        r=>{if(r.transaction)r.transaction.actions[1].FunctionCall.args='wrong';},
        r=>{if(r.transaction)r.transaction.actions[1].FunctionCall.deposit='1';},
        r=>{if(r.transaction)r.transaction.actions[2].AddKey.access_key.permission.FunctionCall.method_names.push('rotate_verifier');},
        r=>{if(r.transaction)r.transaction.actions[2].AddKey.access_key.permission.FunctionCall.allowance=null;},
        r=>{if(r.transaction)r.transaction.actions[3].DeleteKey.public_key=policy.recoveryPublicKey;},
        r=>{if(r.receipts_outcome)r.receipts_outcome[0].block_hash=hash('changed');},
        r=>{if(r.receipts_outcome)r.receipts_outcome[0].outcome.status={Failure:{}};},
        r=>{if(r.keys)r.keys[0].access_key.permission.FunctionCall.method_names.push('init');},
        r=>{if(r.values)r.values.shift();},
        r=>{if(r.values)r.values.at(-1).value=b64('changed');},
    ]) await assert.rejects(verify(input,plan.hash,change(mutate),time));
    assert.equal(seen.filter(m=>m==='send_tx').length,1);
});

test('local, fork, branch, rerun, wrong step and missing-plan contexts fail closed',()=>{
    const env={GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',GITHUB_REPOSITORY:'4rmus/youtick',
        GITHUB_REF:'refs/heads/main',GITHUB_WORKFLOW_REF:'4rmus/youtick/.github/workflows/bootstrap-viewer-testnet.yml@refs/heads/main',
        GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_RUN_ATTEMPT:'1',SOURCE_SHA:'3'.repeat(40),GITHUB_SHA:'3'.repeat(40),
        CI_RUN_ID:'123',POLICY_SHA:digest('policy'),OPERATION:'PLAN_ONLY',GITHUB_JOB:'plan'};
    checkContext(env,'prepare');
    assert.throws(()=>checkContext(env,'submit'));
    const allowed={...env,GITHUB_JOB:'install',OPERATION:'INSTALL_AND_REMOVE_OWNER_KEY',PLAN_SHA:digest('plan')};
    checkContext(allowed,'submit');
    for (const change of [{RUNNER_ENVIRONMENT:'self-hosted'},{GITHUB_REPOSITORY:'another/repo'},
        {GITHUB_REF:'refs/heads/branch'},{GITHUB_RUN_ATTEMPT:'2'},{GITHUB_JOB:'plan'},{PLAN_SHA:''},{SOURCE_SHA:'4'.repeat(40)}]) {
        assert.throws(()=>checkContext({...allowed,...change},'submit'));
    }
});
