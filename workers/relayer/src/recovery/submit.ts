// These keys belong to two separate testnet services. Neither can sign a
// Market action, a key change or a call to a different receiver.
import { actions, baseDecode, baseEncode, createTransaction, KeyPairSigner } from 'near-api-js';
import { VIEWER_GATE, type ViewerProfile } from './profile';

type Method = 'recover' | 'rotate_verifier';
type Outcome = { executor_id: string; receipt_ids: string[]; status: { SuccessReceiptId?: string; SuccessValue?: string } };
interface Result {
    final_execution_status: string;
    transaction: { hash: string; signer_id: string; receiver_id: string };
    status: { SuccessValue?: string };
    transaction_outcome: { outcome: Outcome };
    receipts_outcome: { id: string; outcome: Outcome }[];
}
function need(ok: unknown): asserts ok {
    if (!ok) throw new Error('viewer_submission_unconfirmed');
}

export function finalValue(res: Result, method: Method, signer: string, hash: string) {
    need(res.final_execution_status === 'FINAL' && res.transaction.hash === hash
        && res.transaction.signer_id === signer && res.transaction.receiver_id === VIEWER_GATE
        && typeof res.status.SuccessValue === 'string');
    const receipts = new Map(res.receipts_outcome.map(r => [r.id, r.outcome]));
    need(receipts.size === res.receipts_outcome.length);
    let current = res.transaction_outcome.outcome;
    const mpc = 'v1.signer-prod.testnet';
    for (const executor of method === 'recover' ? [VIEWER_GATE, mpc, mpc] : [VIEWER_GATE]) {
        const id = current.status.SuccessReceiptId;
        need(id && current.receipt_ids.includes(id));
        const next = receipts.get(id);
        need(next && next.executor_id === executor);
        receipts.delete(id);
        current = next;
    }
    need(current.status.SuccessValue === res.status.SuccessValue);
    return res.status.SuccessValue;
}

async function rpc<T>(name: string, params: unknown, fetcher: typeof fetch, timeout: number) {
    const id = 'viewer-v3';
    const response = await fetcher('https://test.rpc.fastnear.com', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
        signal: AbortSignal.timeout(timeout), body: JSON.stringify({ jsonrpc: '2.0', id, method: name, params }),
    });
    need(response.status === 200);
    const doc = await response.json<{ jsonrpc: string; id: string; result?: T; error?: unknown }>();
    need(doc.jsonrpc === '2.0' && doc.id === id && !doc.error && doc.result);
    return doc.result;
}

export async function broadcast(profile: ViewerProfile, method: Method, packet: Uint8Array, secret: string,
    allocate: (nonce: bigint) => Promise<bigint>, fetcher = fetch) {
    const publisher = profile.publisher;
    need(profile.gate === VIEWER_GATE && publisher.account !== VIEWER_GATE
        && publisher.publicKey !== profile.recoveryKey && /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.testnet$/.test(publisher.account));
    const { account, publicKey } = method === 'recover'
        ? { account: VIEWER_GATE, publicKey: profile.recoveryKey } : publisher;
    const signer = KeyPairSigner.fromSecretKey(secret as `ed25519:${string}`);
    const key = await signer.getPublicKey();
    need(key.toString() === publicKey);
    const access = await rpc<{ nonce:number; block_hash:string; permission: { FunctionCall?: {
        allowance:string; receiver_id:string; method_names:string[];
    } } }>('query', { request_type:'view_access_key', account_id:account, public_key:publicKey, finality:'final' }, fetcher, 5000);
    const rule = access.permission.FunctionCall;
    need(Number.isSafeInteger(access.nonce) && access.nonce >= 0 && Object.keys(access.permission).length === 1
        && rule && rule.receiver_id === VIEWER_GATE && Array.isArray(rule.method_names)
        && rule.method_names.length === 1 && rule.method_names[0] === method
        && typeof rule.allowance === 'string' && /^[1-9][0-9]{0,38}$/.test(rule.allowance));
    const tx = createTransaction(account, key, VIEWER_GATE, await allocate(BigInt(access.nonce)),
        [actions.functionCall(method, packet, method === 'recover' ? 150_000_000_000_000n : 20_000_000_000_000n, 0n)],
        baseDecode(access.block_hash));
    const signed = await signer.signTransaction(tx);
    // No automatic resubmission on a lost response. A later scheduled
    // observation re-reads the final registry before making a new decision.
    const hash = baseEncode(signed.txHash);
    await rpc('send_tx', { wait_until:'NONE',
        signed_tx_base64:btoa(String.fromCharCode(...signed.signedTransaction.encode())) }, fetcher, 8000);
    return hash;
}

export async function outcome(account: string, method: Method, hash: string, fetcher = fetch) {
    const result = await rpc<Result>('tx', { tx_hash: hash, sender_account_id: account, wait_until: 'FINAL' }, fetcher, 30000);
    return finalValue(result, method, account, hash);
}
