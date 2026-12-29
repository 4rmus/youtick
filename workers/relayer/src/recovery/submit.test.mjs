import { expect, it } from 'vitest';
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { KeyPair, baseEncode, SignedTransaction } from 'near-api-js';
import { checkRecipient } from './recipient';
import { broadcast, finalValue } from './submit';
import { nextNonce } from './lane';
import { VIEWER_GATE } from './profile';

it('requires canonical points from one ephemeral key', () => {
    const a = n => 'bls12381g1:' + baseEncode(bls.G1.Point.BASE.multiply(n).toBytes(true));
    const b = n => 'bls12381g2:' + baseEncode(bls.G2.Point.BASE.multiply(n).toBytes(true));
    checkRecipient(a(3n), b(3n));
    expect(()=>checkRecipient(a(3n), b(4n))).toThrow();
    expect(()=>checkRecipient(a(3n), 'bls12381g2:' + baseEncode(bls.G2.Point.ZERO.toBytes(true)))).toThrow();
});

it('serializes 50 reservations through the signing lane and retains the cursor after a lost response', async () => {
    const key = KeyPair.fromRandom('ed25519');
    const profile = {gate:VIEWER_GATE, recoveryKey:key.getPublicKey().toString(),
        publisher:{account:'separate.testnet',publicKey:'other'}};
    const store = new Map(), used = [];
    const storage = {get: k=>store.get(k),put:(k,v)=>store.set(k,v)};
    let full=false;
    const fetcher = async (_url, init) => {
        const {id,method,params} = JSON.parse(init.body);
        const reply = result => Response.json({jsonrpc:'2.0',id,result});
        if (method === 'query') return reply({nonce:3,block_hash:'1'.repeat(32),
            permission:full ? 'FullAccess' : { FunctionCall:{allowance:'100',receiver_id:VIEWER_GATE,method_names:['recover']} }});
        const tx = SignedTransaction.decode(Buffer.from(params.signed_tx_base64,'base64')).transaction;
        expect(tx.receiverId).toBe(VIEWER_GATE);
        expect(tx.actions.length).toBe(1);
        expect(tx.actions[0].functionCall.methodName).toBe('recover');
        expect(tx.actions[0].functionCall.deposit).toBe(0n);
        used.push(Number(tx.nonce));
        if (used.length===1) throw Error('lost');
        return reply({final_execution_status:'NONE'});
    };
    const send = ()=>broadcast(profile,'recover',new Uint8Array([7]),key.toString(),n=>nextNonce(storage,n),fetcher);
    let tail=Promise.resolve();
    const jobs = Array.from({length:50},()=>{
        const p=tail.then(send);
        tail=p.catch(()=>{});
        return p;
    });
    const results=await Promise.allSettled(jobs);
    expect(used).toEqual(Array.from({length:50},(_,i)=>4+i));
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(49);
    full=true;
    await expect(send()).rejects.toThrow();
    expect(used.length).toBe(50);
});

it('rejects an unconfirmed, redirected or unrelated MPC receipt',()=>{
    const receipt=(executor_id,id)=>({executor_id,receipt_ids:id?[id]:[],status:id?{SuccessReceiptId:id}:{SuccessValue:'Zg=='}});
    const result={final_execution_status:'FINAL',transaction:{hash:'expected',signer_id:VIEWER_GATE,receiver_id:VIEWER_GATE},
        transaction_outcome:{outcome:receipt(VIEWER_GATE,'a')},status:{SuccessValue:'Zg=='},
        receipts_outcome:[{id:'a',outcome:receipt(VIEWER_GATE,'b')},{id:'b',outcome:receipt('v1.signer-prod.testnet','c')},
            {id:'c',outcome:receipt('v1.signer-prod.testnet')}]};
    const read=r=>finalValue(r,'recover',VIEWER_GATE,'expected');
    expect(read(result)).toBe('Zg==');
    expect(()=>read({...result,final_execution_status:'NONE'})).toThrow();
    expect(()=>read({...result,status:{SuccessValue:'wrong'}})).toThrow();
    result.receipts_outcome[1].outcome.executor_id='other.testnet';
    expect(()=>read(result)).toThrow();
});
