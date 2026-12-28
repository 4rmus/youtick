import { base64Decode, baseEncode, decodeSignedTransaction, encodeTransaction, KeyPair } from 'near-api-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CARD_OPERATOR_GAS, nearSigner } from './card-operator';
import { expiredWithoutTicket } from './market';

const HASH = '9DnzFAJjxjX2xsi6K3ZbESRUjp2RKxvLu45ntYAUzngf';
const RPC = 'https://rpc.example';
const MARKET = 'market.testnet';
const OPERATOR = 'operator.testnet';
const EXPIRY = 1_792_005_000_000;

afterEach(() => vi.unstubAllGlobals());

describe('final expiry proof', () => {
    function fixture(nanos: string, value: unknown, block = HASH) {
        return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
            const { method, params } = JSON.parse(String(init?.body));
            if (method === 'block') {
                expect(params).toEqual({ finality: 'final' });
                return Response.json({ result: { header: { hash: HASH, timestamp_nanosec: nanos } } });
            }
            expect(params).toEqual({ block_id: HASH, account_id: MARKET, request_type: 'call_function',
                method_name: 'get_ticket', args_base64: btoa(JSON.stringify({ ticket_id: 'abc' })) });
            return Response.json({ result: { block_hash: block, result: Array.from(new TextEncoder().encode(JSON.stringify(value))) } });
        }) as typeof fetch;
    }

    it('requires the exact final block, not local time or an unpinned null', async () => {
        const time = BigInt(EXPIRY) * 1_000_000n;
        const early = fixture(String(time - 1n), null);
        expect(await expiredWithoutTicket(RPC, MARKET, 'abc', EXPIRY, early)).toBe(false);
        expect(early).toHaveBeenCalledTimes(1);
        expect(await expiredWithoutTicket(RPC, MARKET, 'abc', EXPIRY, fixture(String(time), null))).toBe(true);
        expect(await expiredWithoutTicket(RPC, MARKET, 'abc', EXPIRY, fixture(String(time), { status: 'purchased' }))).toBe(false);
        await expect(expiredWithoutTicket(RPC, MARKET, 'abc', EXPIRY, fixture(String(time), null, 'other'))).rejects.toThrow('rpc_unavailable');
        await expect(expiredWithoutTicket(RPC, MARKET, 'abc', EXPIRY, fixture('bad', null))).rejects.toThrow('rpc_unavailable');
    });
});

describe('card operator RPC', () => {
    function nonceStore() {
        const slots = new Map<string, string>();
        const storage = {
            transaction: (run: (tx: unknown) => Promise<unknown>) => run({
                get: async (key: string) => slots.get(key),
                put: async (key: string, value: string) => slots.set(key, value),
            }),
        } as unknown as DurableObjectStorage;
        return { storage, slots };
    }

    function rpc(respond: (method: string) => Response) {
        const key = KeyPair.fromRandom('ed25519');
        const calls: { method: string; params: Record<string, string> }[] = [];
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            const { method, params } = JSON.parse(String(init.body));
            calls.push({ method, params });
            if (method === 'query') return Response.json({ result: { nonce: 123, block_hash: HASH, block_height: 999 } });
            return respond(method);
        });
        return { calls, ...nearSigner({ storage: nonceStore().storage, operatorId: OPERATOR, contractId: MARKET, privateKey: key.toString(), rpcUrl: RPC }) };
    }

    it('signs from one final key read, sends once and waits for proof without reusing a nonce', async () => {
        const h = rpc(() => Response.json({ result: { final_execution_status: 'INCLUDED' } }));
        const call = await h.sign('issue_card_ticket', { gross_minor: '500' }, 0n);
        expect(h.calls.map(v => v.method)).toEqual(['query']);
        expect(h.calls[0].params).toMatchObject({ request_type: 'view_access_key', finality: 'final', account_id: OPERATOR });
        expect(await call.send()).toBe('included');
        const sent = h.calls[1];
        expect(sent.method).toBe('send_tx');
        expect(sent.params.wait_until).toBe('INCLUDED_FINAL');
        const { transaction } = decodeSignedTransaction(base64Decode(sent.params.signed_tx_base64));
        expect(transaction.nonce).toBe(124n);
        expect(transaction.receiverId).toBe(MARKET);
        expect(transaction.actions[0].functionCall).toMatchObject({ methodName: 'issue_card_ticket', gas: CARD_OPERATOR_GAS, deposit: 0n });
        expect(baseEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', encodeTransaction(transaction))))).toBe(call.hash);
        await expect(h.sign('void_card_ticket', {}, 0n)).rejects.toThrow('nonce_pending');
        expect(h.calls.filter(v => v.method === 'send_tx')).toHaveLength(1);
    });

    it('keeps a separate high-water mark per public key across alarms and rejects overprivileged ticket keys', async () => {
        const { storage, slots } = nonceStore();
        const sent: bigint[] = [];
        const scope = { receiver_id: MARKET, method_names: ['void_card_ticket', 'issue_card_ticket'], allowance: '100' };
        let permission: unknown = { FunctionCall: scope };
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            const { method, params } = JSON.parse(String(init.body));
            if (method === 'query') return Response.json({ result: { nonce: 123, block_hash: HASH, block_height: 999, permission } });
            sent.push(decodeSignedTransaction(base64Decode(params.signed_tx_base64)).transaction.nonce);
            return new Response('', { status: 429 });
        });
        const first = KeyPair.fromRandom('ed25519').toString();
        const second = KeyPair.fromRandom('ed25519').toString();
        const fresh = (privateKey: string) => nearSigner({ rpcUrl: RPC, operatorId: OPERATOR, contractId: MARKET,
            privateKey, storage, ticketOnly: true });
        for (const key of [first, second, first]) {
            const call = await fresh(key).sign('issue_card_ticket', { gross_minor: '500' }, 0n);
            expect(await call.send()).toBe('rpc_rate_limited');
        }
        expect(sent).toEqual([124n, 124n, 125n]);
        expect(slots.size).toBe(2);
        await expect(fresh(first).sign('issue_card_upload', {}, 0n)).rejects.toThrow('invalid_access_key');
        for (permission of ['FullAccess', { FunctionCall: { ...scope, allowance: null } },
            { FunctionCall: { ...scope, receiver_id: 'another.testnet' } },
            { FunctionCall: { ...scope, method_names: [...scope.method_names, 'refund_ticket'] } }]) {
            await expect(fresh(first).sign('void_card_ticket', {}, 0n)).rejects.toThrow('invalid_access_key');
        }
        expect(sent).toHaveLength(3);
    });

    it('distinguishes send rejection from ambiguous transport, missing tx and non-final replies', async () => {
        const h = rpc(() => new Response('', { status: 429 }));
        const call = await h.sign('void_card_ticket', {}, 0n);
        expect(await call.send()).toBe('rpc_rate_limited');
        const missing = rpc(() => Response.json({ error: { cause: { name: 'UNKNOWN_TRANSACTION' } } }));
        expect(await missing.txStatus(call.hash)).toBe('tx_not_found');
        expect(missing.calls[0]).toEqual({ method: 'tx', params: { sender_account_id: OPERATOR, tx_hash: call.hash, wait_until: 'NONE' } });
        const rejected = rpc(() => Response.json({ error: { cause: { name: 'INVALID_TRANSACTION' },
            data: { TxExecutionError: { InvalidTxError: { InvalidNonce: {} } } } } }));
        expect(await (await rejected.sign('issue_card_ticket', {}, 0n)).send()).toBe('invalid_nonce');
        expect(await rejected.txStatus(call.hash)).toBe('unknown');
        const result = { final_execution_status: 'FINAL', transaction: { hash: call.hash }, status: { Failure: { ActionError: {} } } };
        expect(await rpc(() => Response.json({ result })).txStatus(call.hash)).toBe('failure');
        expect(await rpc(() => Response.json({ result })).txStatus(HASH)).toBe('unknown');
        for (const phase of ['INCLUDED_FINAL', 'EXECUTED_OPTIMISTIC', 'EXECUTED']) {
            expect(await rpc(() => Response.json({ result: { ...result, final_execution_status: phase } })).txStatus(call.hash)).toBe('included');
        }
    });

    it('fits issue and void in the 50 mNEAR test allowance at the protocol 89 gas purchase floor', async () => {
        const floor = 1_000_000_000n;
        const allowance = 50_000_000_000_000_000_000_000n;
        const overhead = 2_000_000_000_000n; // 2 Tgas per call for transaction and receipt fees
        let budget = 0n;
        for (const method of ['issue_card_ticket', 'void_card_ticket'] as const) {
            const h = rpc(() => Response.json({ result: { final_execution_status: 'INCLUDED_FINAL' } }));
            await (await h.sign(method, {}, 0n)).send();
            const { transaction } = decodeSignedTransaction(base64Decode(h.calls[1].params.signed_tx_base64));
            const action = transaction.actions[0].functionCall!;
            expect(action.methodName).toBe(method);
            expect(action.deposit).toBe(0n);
            expect(action.gas).toBeGreaterThanOrEqual(10_000_000_000_000n);
            budget += (action.gas + overhead) * floor;
        }
        expect(budget).toBeLessThan(allowance);
    });

    it('reports allowance exhaustion separately from a permission mismatch', async () => {
        const h = rpc(() => Response.json({ error: { cause: { name: 'INVALID_TRANSACTION' },
            data: { TxExecutionError: { InvalidTxError: { InvalidAccessKeyError: { NotEnoughAllowance: {} } } } } } }));
        expect(await (await h.sign('issue_card_ticket', {}, 0n)).send()).toBe('insufficient_allowance');
    });
});
