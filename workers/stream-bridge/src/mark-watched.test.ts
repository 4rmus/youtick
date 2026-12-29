import { KeyPair, SignedTransaction } from 'near-api-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamControl, dueReleaseTicketIds, runScheduledRelease, type Env } from './index';

const RPC_URL = 'https://rpc.testnet.near.org';
const CONTRACT_ID = 'market-v2.youtick.testnet';
const OPERATOR_ID = 'bridge.testnet';
const BLOCK_HASH = '11111111111111111111111111111111';
const TICKET_ID = 'b'.repeat(64);
// Market V2 (gate MC) names; the V1 pair is refused on a V2 Bridge.
const V2_METHODS = ['finalize_publication', 'suspend_sales', 'mark_watched', 'release_expired'];
const LEGACY_V2_METHODS = ['finalize_livepeer_publication', 'suspend_livepeer_sales', 'mark_watched', 'release_expired'];

function createState() {
    const values = new Map<string, unknown>();
    let tail = Promise.resolve();
    const get = async <T>(key: string) => structuredClone(values.get(key)) as T | undefined;
    const put = async (key: string, value: unknown) => values.set(key, structuredClone(value));
    const list = async (options?: { prefix?: string }) => new Map(
        [...values.entries()].filter(([key]) => !options?.prefix || key.startsWith(options.prefix)),
    );
    const remove = async (key: string) => values.delete(key);
    const storage = {
        get, put, list, delete: remove,
        setAlarm: vi.fn(async (_at: number) => undefined),
        transaction: async <T>(callback: (transaction: { get: typeof get; put: typeof put; list: typeof list; delete: typeof remove }) => Promise<T>) => {
            const run = tail.then(() => callback({ get, put, list, delete: remove }));
            tail = run.then(() => undefined, () => undefined);
            return run;
        },
    };
    return { state: { storage } as unknown as DurableObjectState, values, setAlarm: storage.setAlarm };
}

function createEnv(overrides?: Partial<Env>): Env {
    return {
        CF_VERSION_METADATA: { id: 'worker-version-mark-watched', tag: 'test', timestamp: '2026-10-07T00:00:00.000Z' },
        MEDIA_BRIDGE_ENABLED: 'true',
        MEDIA_OPERATOR_MUTATIONS_ENABLED: 'true',
        MARKET_PROTOCOL: 'v2',
        NEAR_NETWORK: 'testnet',
        NEAR_RPC_URL: RPC_URL,
        MARKET_CONTRACT_ID: CONTRACT_ID,
        NEAR_OPERATOR_ACCOUNT_ID: OPERATOR_ID,
        NEAR_OPERATOR_PRIVATE_KEY: KeyPair.fromRandom('ed25519').toString(),
        NEAR_OPERATOR_KEY_EPOCH: '1',
        ...overrides,
    };
}

function hex(value: Uint8Array): string {
    return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function markWatchedRequest(ticketId = TICKET_ID, play?: { digest: string; epoch: number; expiresAtMs: number }): Promise<Request> {
    const canonical = JSON.stringify({ ticket_id: ticketId });
    const payloadSha256 = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))));
    return new Request('https://object/internal/mark-watched', {
        method: 'POST',
        body: JSON.stringify({ idempotencyKey: `${ticketId}:mark-watched`, payloadSha256, ticketId, play }),
    });
}

function rpc(options: {
    statusAfterSend: string;
    initialStatus?: string;
    methodNames?: string[];
    sendFails?: boolean;
    onSend?: (tx: string) => void;
}) {
    let status = options.initialStatus ?? 'purchased';
    return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> };
        if (body.method === 'query' && body.params.request_type === 'view_access_key') {
            return Response.json({ result: { nonce: 10, block_hash: BLOCK_HASH, permission: { FunctionCall: {
                allowance: '8000000000000000000000', receiver_id: CONTRACT_ID, method_names: options.methodNames ?? V2_METHODS,
            } } } });
        }
        if (body.method === 'query' && body.params.method_name === 'get_ticket') {
            return Response.json({ result: { block_hash: BLOCK_HASH,
                result: Array.from(new TextEncoder().encode(JSON.stringify({ ticket_id: TICKET_ID, status }))) } });
        }
        if (body.method === 'send_tx') {
            options.onSend?.(String(body.params.signed_tx_base64));
            if (options.sendFails) {
                status = options.statusAfterSend;
                return Response.json({ result: { status: { Failure: {} } } });
            }
            status = options.statusAfterSend;
            return Response.json({ result: { status: { SuccessValue: '' } } });
        }
        if (body.method === 'tx' && options.sendFails) return Response.json({ result: {
            final_execution_status: 'FINAL', status: { Failure: { ActionError: {} } },
            transaction: { hash: body.params.tx_hash, signer_id: OPERATOR_ID, receiver_id: CONTRACT_ID,
                actions: [{ FunctionCall: { method_name: 'mark_watched', deposit: '0',
                    args: btoa(JSON.stringify({ ticket_id: TICKET_ID })) } }] },
        } });
        if (body.method === 'tx') return Response.json({ error: { cause: { name: 'UNKNOWN_TRANSACTION' } } });
        throw new Error(`unexpected_rpc:${body.method}`);
    });
}

describe('mark_watched operator outbox (V2 Market)', () => {
    beforeEach(() => vi.restoreAllMocks());

    it('runs four independent keys, serializes each lane and keeps one send per ticket across a restart', async () => {
        const keys = Array.from({ length: 4 }, () => KeyPair.fromRandom('ed25519'));
        const env = createEnv({ NEAR_OPERATOR_PRIVATE_KEY: keys.map(key => key.toString()).join(',') });
        const publicKeys = keys.map(key => key.getPublicKey().toString());
        const state = createState();
        const active = new Set<number>();
        const sends: { lane: number; ticket: string; nonce: bigint }[] = [];
        const watched = new Set<string>();
        let peak = 0, overlap = false;
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            const { method, params } = JSON.parse(String(init.body));
            if (params.request_type === 'view_access_key') {
                const lane = publicKeys.indexOf(params.public_key);
                return Response.json({ result: { nonce: 10, block_hash: BLOCK_HASH, permission: { FunctionCall: {
                    receiver_id: CONTRACT_ID, allowance: '5000', method_names: lane === 0 ? V2_METHODS : ['mark_watched'],
                } } } });
            }
            if (params.method_name === 'get_ticket') {
                const { ticket_id } = JSON.parse(atob(params.args_base64));
                const status = watched.has(ticket_id) ? 'watched' : 'purchased';
                return Response.json({ result: { block_hash: BLOCK_HASH,
                    result: [...new TextEncoder().encode(JSON.stringify({ ticket_id, status }))] } });
            }
            if (method !== 'send_tx') throw new Error('unexpected_rpc');
            const tx = SignedTransaction.decode(Buffer.from(params.signed_tx_base64, 'base64')).transaction;
            const lane = publicKeys.indexOf(tx.publicKey.toString());
            const ticket = JSON.parse(new TextDecoder().decode(Uint8Array.from(tx.actions[0].functionCall!.args))).ticket_id;
            if (active.has(lane)) overlap = true;
            active.add(lane);
            peak = Math.max(peak, active.size);
            sends.push({ lane, ticket, nonce: tx.nonce });
            await new Promise(resolve => setTimeout(resolve, 30));
            active.delete(lane);
            watched.add(ticket);
            return Response.json({ result: { status: { SuccessValue: '' } } });
        });
        const id = (i: number) => i.toString(16).padStart(64, '0');
        const control = new StreamControl(state.state, env);
        const results = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7, 1, 5].map(async i =>
            control.fetch(await markWatchedRequest(id(i)))));
        expect(results.map(result => result.status)).toEqual(Array(10).fill(200));
        expect(peak).toBe(4);
        expect(overlap).toBe(false);
        expect(sends).toHaveLength(8);
        expect(new Set(sends.map(send => send.ticket)).size).toBe(8);
        const restarted = new StreamControl(state.state, env);
        for (let i = 8; i < 12; i++) expect((await restarted.fetch(await markWatchedRequest(id(i)))).status).toBe(200);
        for (let lane = 0; lane < 4; lane++) {
            expect(sends.filter(send => send.lane === lane).map(send => send.nonce)).toEqual([11n, 12n, 13n]);
        }
        expect(state.values.get('operator:last-nonce')).toBe('13');
        expect([...state.values.keys()].filter(key => key.startsWith('outbox:'))).toHaveLength(0);
    });

    it('refuses malformed or duplicate signers and extra keys with broader permissions', async () => {
        const primary = KeyPair.fromRandom('ed25519').toString();
        const extra = KeyPair.fromRandom('ed25519').toString();
        const fetcher = rpc({ statusAfterSend: 'watched' });
        vi.stubGlobal('fetch', fetcher);
        for (const list of [[primary, ''], [primary, primary], [primary, extra, extra], [primary, extra, extra, extra, extra]]) {
            const env = createEnv({ NEAR_OPERATOR_PRIVATE_KEY: list.join(',') });
            expect((await new StreamControl(createState().state, env).fetch(await markWatchedRequest())).status).toBe(503);
        }
        expect(fetcher).not.toHaveBeenCalled();
        const env = createEnv({ NEAR_OPERATOR_PRIVATE_KEY: [primary, extra].join(',') });
        // This ticket selects the secondary key. Even the primary permission set is too broad.
        expect((await new StreamControl(createState().state, env).fetch(await markWatchedRequest())).status).toBe(503);
        expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).method)).toEqual(['query', 'query']);
    });

    it('holds the reconciliation alarm behind an in-flight secondary watch', async () => {
        const state = createState();
        const env = createEnv({ NEAR_OPERATOR_PRIVATE_KEY: [0, 1].map(() => KeyPair.fromRandom('ed25519')).join(',') });
        const backend = rpc({ statusAfterSend: 'watched', methodNames: ['mark_watched'] });
        let release!: () => void, started!: () => void;
        const blocked = new Promise<void>(resolve => { release = resolve; });
        const entered = new Promise<void>(resolve => { started = resolve; });
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (JSON.parse(String(init.body)).method === 'send_tx') {
                started();
                await blocked;
            }
            return backend(url, init);
        });
        const control = new StreamControl(state.state, env);
        const watch = control.fetch(await markWatchedRequest());
        await entered;
        let completed = false;
        const alarm = control.alarm().then(() => { completed = true; });
        await new Promise(resolve => setTimeout(resolve, 5));
        expect(completed).toBe(false);
        release();
        expect((await watch).status).toBe(200);
        await alarm;
        expect(completed).toBe(true);
        expect(state.values.has('outbox:' + TICKET_ID + ':mark-watched')).toBe(false);
    });

    it('finds an uncertain secondary watch after a restart with just the primary key', async () => {
        const state = createState();
        const primary = KeyPair.fromRandom('ed25519').toString();
        const multi = createEnv({ NEAR_OPERATOR_PRIVATE_KEY: [primary, ...Array.from({ length: 3 },
            () => KeyPair.fromRandom('ed25519').toString())].join(',') });
        let sends = 0;
        vi.stubGlobal('fetch', rpc({ statusAfterSend: 'purchased', methodNames: ['mark_watched'], onSend: () => sends++ }));
        expect((await new StreamControl(state.state, multi).fetch(await markWatchedRequest())).status).toBe(202);
        const key = 'outbox:' + TICKET_ID + ':mark-watched';
        const attempt = state.values.get(key);
        expect(attempt).toMatchObject({ state: 'BROADCAST', watchPublicKey: expect.any(String) });
        const restart = new StreamControl(state.state, createEnv({ NEAR_OPERATOR_PRIVATE_KEY: primary }));
        vi.stubGlobal('fetch', rpc({ statusAfterSend: 'watched', onSend: () => sends++ }));
        expect((await restart.fetch(await markWatchedRequest())).status).not.toBe(200);
        expect(state.values.get(key)).toEqual(attempt);
        vi.stubGlobal('fetch', rpc({ initialStatus: 'watched', statusAfterSend: 'watched', onSend: () => sends++ }));
        expect((await restart.fetch(await markWatchedRequest())).status).toBe(200);
        expect(state.values.has(key)).toBe(false);
        expect(sends).toBe(1);
    });

    it('does not use a nonce left on an unreserved watch to bypass the key check', async () => {
        const state = createState();
        const env = createEnv();
        const request = await markWatchedRequest();
        const { idempotencyKey, payloadSha256 } = await request.clone().json<{ idempotencyKey: string; payloadSha256: string }>();
        const backend = rpc({ statusAfterSend: 'watched', methodNames: [] });
        vi.stubGlobal('fetch', backend);
        const control = new StreamControl(state.state, env);
        expect((await control.fetch(request)).status).toBe(503);
        const key = 'outbox:' + idempotencyKey;
        expect(state.values.get(key)).toMatchObject({ state: 'PENDING', payloadSha256 });
        state.values.set(key, { ...state.values.get(key) as object, nonce: '11', blockHash: BLOCK_HASH });
        backend.mockClear();
        expect((await control.fetch(await markWatchedRequest())).status).not.toBe(200);
        expect(backend).not.toHaveBeenCalled();
    });

    it('signs mark_watched with 100 TGas and confirms from the final ticket status', async () => {
        const sent: string[] = [];
        vi.stubGlobal('fetch', rpc({ statusAfterSend: 'watched_in_escrow', onSend: (tx) => sent.push(tx) }));
        const state = createState();
        const response = await new StreamControl(state.state, createEnv()).fetch(await markWatchedRequest());
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ accepted: true, watched: true });
        expect(sent).toHaveLength(1);
        const signed = SignedTransaction.decode(Buffer.from(sent[0], 'base64'));
        expect(signed.transaction.receiverId).toBe(CONTRACT_ID);
        const call = signed.transaction.actions[0].functionCall!;
        expect(call.methodName).toBe('mark_watched');
        expect(BigInt(call.gas)).toBe(100_000_000_000_000n);
        expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(call.args as ArrayLike<number>)))).toEqual({ ticket_id: TICKET_ID });

        // The confirmed record is deleted; a replay confirms from chain state without a second
        // transaction or a new record.
        expect([...state.values.keys()].filter((key) => key.startsWith('outbox:'))).toEqual([]);
        const replay = await new StreamControl(state.state, createEnv()).fetch(await markWatchedRequest());
        expect(replay.status).toBe(200);
        expect(sent).toHaveLength(1);
        expect([...state.values.keys()].filter((key) => key.startsWith('outbox:'))).toEqual([]);
    });

    it('creates no record and sends nothing for an already watched or released ticket', async () => {
        for (const status of ['released', 'watched', 'watched_in_escrow']) {
            const sent: string[] = [];
            vi.stubGlobal('fetch', rpc({ initialStatus: status, statusAfterSend: status, onSend: (tx) => sent.push(tx) }));
            const state = createState();
            const response = await new StreamControl(state.state, createEnv()).fetch(await markWatchedRequest());
            expect(response.status).toBe(200);
            expect(sent).toEqual([]);
            expect(state.values.size).toBe(0);
        }
    });

    async function nextAlarm(state: ReturnType<typeof createState>, control: StreamControl) {
        const at = state.setAlarm.mock.calls.at(-1)?.[0];
        expect(at).toBeDefined();
        vi.spyOn(Date, 'now').mockReturnValue(at!);
        await control.alarm();
    }

    it.each(['retry', 'alarm'])('finishes a late watch on %s without another send', async path => {
        const sent: string[] = [];
        const state = createState();
        const env = createEnv();
        const key = 'outbox:' + TICKET_ID + ':mark-watched';
        vi.stubGlobal('fetch', rpc({ statusAfterSend: 'purchased', onSend: tx => sent.push(tx) }));
        expect((await new StreamControl(state.state, env).fetch(await markWatchedRequest())).status).toBe(202);
        expect(state.values.get(key)).toMatchObject({ state: 'BROADCAST' });
        const read = rpc({ initialStatus: 'watched_in_escrow', statusAfterSend: 'watched_in_escrow', onSend: tx => sent.push(tx) });
        vi.stubGlobal('fetch', read);
        const restarted = new StreamControl(state.state, env);
        if (path === 'alarm') {
            await nextAlarm(state, restarted);
        } else {
            expect((await restarted.fetch(await markWatchedRequest())).status).toBe(200);
        }
        expect(state.values.has(key)).toBe(false);
        expect(sent).toHaveLength(1);
        expect(read).toHaveBeenCalledTimes(1);
    });

    it('retains a pending watch through outages, other Markets and conflicting evidence', async () => {
        const state = createState();
        const env = createEnv();
        const key = 'outbox:' + TICKET_ID + ':mark-watched';
        vi.stubGlobal('fetch', rpc({ statusAfterSend: 'purchased' }));
        const control = new StreamControl(state.state, env);
        await control.fetch(await markWatchedRequest());
        const unavailable = vi.fn().mockRejectedValue(new Error('unavailable'));
        vi.stubGlobal('fetch', unavailable);
        await new StreamControl(state.state, { ...env, MARKET_CONTRACT_ID: 'other.testnet' }).alarm();
        await new StreamControl(state.state, { ...env, MEDIA_BRIDGE_ENABLED: 'false' }).alarm();
        expect(unavailable).not.toHaveBeenCalled();
        await nextAlarm(state, control);
        expect(unavailable).toHaveBeenCalledTimes(1);
        await control.alarm();
        expect(unavailable).toHaveBeenCalledTimes(1);
        expect(state.values.get(key)).toMatchObject({ state: 'BROADCAST' });
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ result: { block_hash: BLOCK_HASH,
            result: [...new TextEncoder().encode(JSON.stringify({ ticket_id: 'c'.repeat(64), status: 'watched' }))] } })));
        await nextAlarm(state, control);
        expect(state.values.has(key)).toBe(true);
        const bad = { ...state.values.get(key) as object, payloadSha256: 'f'.repeat(64) };
        state.values.set(key, bad);
        vi.stubGlobal('fetch', rpc({ initialStatus: 'watched', statusAfterSend: 'watched' }));
        await control.alarm();
        expect((await control.fetch(await markWatchedRequest())).ok).toBe(false);
        expect(state.values.get(key)).toEqual(bad);
    });

    it('never resends a broadcast on an unknown receipt and bounds unattended reads', async () => {
        const state = createState();
        const sent: string[] = [];
        const read = rpc({ statusAfterSend: 'purchased', onSend: tx => sent.push(tx) });
        vi.stubGlobal('fetch', read);
        const control = new StreamControl(state.state, createEnv());
        for (let i = 0; i < 2; i++) {
            expect((await control.fetch(await markWatchedRequest())).status).toBe(202);
        }
        read.mockClear();
        for (let i = 0; i < 8; i++) await nextAlarm(state, control);
        expect(read).toHaveBeenCalledTimes(5);
        expect(sent).toHaveLength(1);
        expect(state.values.get('outbox:' + TICKET_ID + ':mark-watched')).toMatchObject({ state: 'BROADCAST' });
    });

    it('checks six watches at most per alarm and leaves corrupt counters alone', async () => {
        const state = createState();
        const env = createEnv();
        for (let i = 1; i <= 8; i++) {
            const { idempotencyKey, payloadSha256 } = await (await markWatchedRequest(String(i).repeat(64)))
                .json<{ idempotencyKey: string; payloadSha256: string }>();
            state.values.set('outbox:' + idempotencyKey, {
                schema: 'youtick.livepeer-operator-outbox.v1', state: 'BROADCAST', method: 'mark_watched',
                txHash: String(i).repeat(43), createdAtMs: 1, idempotencyKey, payloadSha256,
                watchCheck: { network: 'testnet', market: CONTRACT_ID, attempts: i === 8 ? NaN : 0, nextAtMs: 1 },
            });
        }
        const read = vi.fn(async (_url: string, init: RequestInit) => {
            const ticket = JSON.parse(atob(JSON.parse(String(init.body)).params.args_base64));
            return Response.json({ result: { block_hash: BLOCK_HASH,
                result: [...new TextEncoder().encode(JSON.stringify({ ...ticket, status: 'watched' }))] } });
        });
        vi.stubGlobal('fetch', read);
        const control = new StreamControl(state.state, env);
        await control.alarm();
        expect(read).toHaveBeenCalledTimes(6);
        await nextAlarm(state, control);
        expect(read).toHaveBeenCalledTimes(7);
        expect([...state.values.keys()]).toEqual(['outbox:' + '8'.repeat(64) + ':mark-watched']);
    });

    it.each(['throttled', 'late', 'voided', 'offline'] as const)(
        'reconciles an uncertain first watch without another send: %s', async outcome => {
            const state = createState();
            const env = createEnv();
            let sends = 0;
            let finalized = false;
            const base = rpc({ statusAfterSend: 'purchased' });
            vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
                const { method, params } = JSON.parse(String(init.body));
                if (method === 'send_tx') {
                    sends++;
                    if (outcome === 'offline') throw new TypeError('connection reset');
                    return new Response(null, { status: 429 });
                }
                if (sends && (finalized || outcome === 'voided') && params.method_name === 'get_ticket') {
                    return rpc({ initialStatus: finalized ? 'watched' : 'voided', statusAfterSend: 'purchased' })(url, init);
                }
                return base(url, init);
            });
            const control = new StreamControl(state.state, env);
            const first = await control.fetch(await markWatchedRequest());
            expect(first.status).toBe(202);
            const restarted = new StreamControl(state.state, env);
            const next = await restarted.fetch(await markWatchedRequest());
            expect(next.status).toBe(outcome === 'voided' ? 403 : 202);
            if (outcome === 'late') {
                finalized = true;
                expect((await restarted.fetch(await markWatchedRequest())).status).toBe(200);
                expect(state.values.has('outbox:' + TICKET_ID + ':mark-watched')).toBe(false);
            }
            expect(sends).toBe(1);
        });

    it.each(['recover', 'secondary', 'rotated', 'late', 'nonce', 'expired', 'removed', 'voided', 'repeat', 'lost', 'mismatch', 'unavailable', 'seen', 'timedOut', 'crash', 'takedown', 'cooldown'] as const)(
        'restricts throttled watch recovery to one authorized identical transaction: %s', async outcome => {
            const state = createState();
            const env = createEnv();
            const start = Date.now();
            const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
            const calls: string[] = [];
            const request = (digit: string) => markWatchedRequest(TICKET_ID, {
                digest: digit.repeat(64), epoch: 0, expiresAtMs: start + 60_000,
            });
            const extra = outcome === 'secondary' || outcome === 'rotated';
            if (extra) env.NEAR_OPERATOR_PRIVATE_KEY += ',' + KeyPair.fromRandom('ed25519').toString();
            const base = rpc({ statusAfterSend: 'watched', methodNames: extra ? ['mark_watched'] : V2_METHODS });
            let status = 'purchased';
            let lookedUp = false;
            vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
                const { method, params } = JSON.parse(String(init.body));
                if (method === 'send_tx') {
                    calls.push(params.signed_tx_base64);
                    if (outcome === 'lost' || (outcome === 'crash' && calls.length === 2)) throw new TypeError('lost response');
                    if (outcome === 'cooldown') return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
                    if (calls.length === 1 || outcome === 'repeat') return new Response(null, { status: 429 });
                    status = 'watched';
                }
                if (method === 'tx') {
                    lookedUp = true;
                    if (outcome === 'seen') return Response.json({ result: { final_execution_status: 'INCLUDED' } });
                    if (outcome === 'timedOut') return Response.json({ error: { cause: { name: 'TIMEOUT_ERROR' } } });
                    if (outcome === 'unavailable') return new Response(null, { status: 503 });
                    if (outcome === 'expired') clock.mockReturnValue(start + 61_000);
                    if (outcome === 'voided') status = 'voided';
                    if (outcome === 'late') status = 'watched';
                }
                if (params.method_name === 'get_ticket') {
                    const ticket = { ticket_id: TICKET_ID, publication_id: 'film', status, device_epoch: outcome === 'removed' && lookedUp ? 1 : 0 };
                    return Response.json({ result: { block_hash: BLOCK_HASH, result: [...Buffer.from(JSON.stringify(ticket))] } });
                }
                if (params.method_name === 'get_publication') {
                    expect(params.block_id).toBe(BLOCK_HASH);
                    const publication = { publication_id: 'film', availability: outcome === 'takedown' ? 'TAKEDOWN' : 'ACTIVE' };
                    return Response.json({ result: { block_hash: BLOCK_HASH, result: [...Buffer.from(JSON.stringify(publication))] } });
                }
                const response = await base(url, init);
                if (calls.length && params.request_type === 'view_access_key' && outcome === 'nonce') {
                    const body = await response.json() as { result: { nonce: number } };
                    body.result.nonce = 11;
                    return Response.json(body);
                }
                return response;
            });
            const control = new StreamControl(state.state, env);
            expect((await control.fetch(await request('1'))).status).toBe(202);
            const key = 'outbox:' + TICKET_ID + ':mark-watched';
            if (outcome === 'rotated') {
                env.NEAR_OPERATOR_PRIVATE_KEY = env.NEAR_OPERATOR_PRIVATE_KEY!.split(',')[0] + ',' + KeyPair.fromRandom('ed25519').toString();
            }
            if (outcome === 'mismatch') {
                state.values.set(key, { ...state.values.get(key) as object, nonce: '99' });
            }
            const restart = new StreamControl(state.state, env);
            if (outcome === 'recover') {
                await restart.fetch(await request('2')); // The provider cooldown still applies.
                clock.mockReturnValue(start + 3000);
                await restart.fetch(await request('1')); // Replayed device request.
                expect(calls).toHaveLength(1);
            }
            clock.mockReturnValue(start + 3500);
            const responses = await Promise.all([restart.fetch(await request('3')), restart.fetch(await request('4'))]);
            if (outcome === 'recover' || outcome === 'late' || outcome === 'secondary') expect(responses.at(-1)?.status).toBe(200);
            else expect(responses.every(response => response.status !== 200)).toBe(true);
            if (outcome === 'crash' || outcome === 'repeat') {
                clock.mockReturnValue(start + 7000);
                await new StreamControl(state.state, env).fetch(await request('5'));
            }
            expect(calls.length).toBe(['recover', 'secondary', 'repeat', 'crash'].includes(outcome) ? 2 : 1);
            expect(new Set(calls).size).toBe(1);
        });

    it.each(['one', 'live', 'wrong', 'active', 'linked', 'unknown', 'other', 'tampered', 'changed', 'duplicate'] as const)(
        'archives only the pinned, permanently voided testnet watch: %s', async outcome => {
            const { archiveVoidedWatch } = await import('./operator-outbox');
            const state = createState();
            const env = createEnv({ VIDEO_ENVIRONMENT: 'v2-testnet', NEAR_OPERATOR_KEY_EPOCH: '2',
                MARKET_CONTRACT_ID: 'v2-market-261215.youtick-dev-v3.testnet',
                NEAR_OPERATOR_ACCOUNT_ID: 'v2-bridge-261215.youtick-dev-v3.testnet' });
            const key = 'outbox:' + TICKET_ID + ':mark-watched';
            const start = Date.parse('2026-12-23T18:31:09Z');
            const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
            const methods: string[] = [];
            vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
                const { method, params } = JSON.parse(String(init.body));
                methods.push(method);
                if (method === 'send_tx') return new Response(null, { status: 429 });
                if (params.request_type === 'view_access_key') return Response.json({ result: {
                    nonce: 282290660000017, block_hash: BLOCK_HASH, permission: { FunctionCall: {
                        allowance: '1', receiver_id: env.MARKET_CONTRACT_ID, method_names: V2_METHODS,
                    } },
                } });
                if (outcome === 'changed' && env.MEDIA_BRIDGE_ENABLED === 'false') {
                    state.values.set(key, { ...state.values.get(key) as object, createdAtMs: 1 });
                }
                if (outcome === 'unknown' && env.MEDIA_BRIDGE_ENABLED === 'false') return new Response(null, { status: 403 });
                const ticket = { ticket_id: TICKET_ID, rail: 'card', status: env.MEDIA_BRIDGE_ENABLED === 'true' || outcome === 'active'
                    ? 'purchased' : 'voided', devices: outcome === 'linked' ? [{}] : [], device_epoch: 1,
                    publication_id: 'lp-f2773d8d-09a9-4bb8-8da3-eff1d2a4810a', card: { currency: 'USD', gross_minor: '500' } };
                return Response.json({ result: { block_hash: BLOCK_HASH, result: [...Buffer.from(JSON.stringify(ticket))] } });
            });
            await new StreamControl(state.state, env).fetch(await markWatchedRequest());
            const original = structuredClone(state.values.get(key)) as { payloadSha256: string };
            expect(original).toMatchObject({ state: 'BROADCAST' });
            const target = outcome === 'wrong' ? '0'.repeat(64) : original.payloadSha256;
            Object.assign(env, { MEDIA_BRIDGE_ENABLED: outcome === 'live' ? 'true' : 'false',
                MEDIA_OPERATOR_MUTATIONS_ENABLED: 'false', MEDIA_PROVIDER_MUTATIONS_ENABLED: 'false',
                MEDIA_ARCHIVE_VOIDED_WATCH: 'true', MEDIA_PROVIDER_STREAM_ENABLED: 'true' });
            if (outcome === 'other') state.values.set('outbox:another', original);
            if (outcome === 'tampered') state.values.set(key, { ...original, nonce: '111' });
            if (outcome === 'duplicate') state.values.set('operator:archived-watch:261223', {});
            clock.mockReturnValue(start + 7_200_000);
            methods.length = 0;
            const archive = () => archiveVoidedWatch(state.state, env, target);
            if (outcome === 'one') {
                expect((await archive()).status).toBe(200);
                expect(state.values.has(key)).toBe(false);
                expect(state.values.get('operator:archived-watch:261223')).toMatchObject({ original, status: 'voided' });
                await expect(archive()).rejects.toThrow();
            } else {
                await expect(archive()).rejects.toThrow();
                expect(state.values.has(key)).toBe(true);
                if (outcome !== 'duplicate') expect(state.values.has('operator:archived-watch:261223')).toBe(false);
            }
            expect(methods.every(method => method === 'query')).toBe(true);
        });

    it('recovers a throttled access key read and avoids duplicate pre-send ticket reads', async () => {
        const base = rpc({ statusAfterSend: 'watched' });
        const methods: string[] = [];
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            const { method, params } = JSON.parse(String(init.body));
            const op = params.method_name || params.request_type || method;
            if (op === 'view_access_key' && !methods.includes(op)) {
                methods.push(op);
                return new Response(null, { status: 429 });
            }
            methods.push(op);
            return base(url, init);
        });
        const response = await new StreamControl(createState().state, createEnv()).fetch(await markWatchedRequest());
        expect(response.status).toBe(200);
        expect(methods).toEqual(['get_ticket', 'view_access_key', 'view_access_key', 'send_tx', 'get_ticket']);
    });

    it('persists the send attempt before dispatch and preserves it on RPC errors', async () => {
        const state = createState();
        const key = 'outbox:' + TICKET_ID + ':mark-watched';
        const control = new StreamControl(state.state, createEnv());
        const attempts: unknown[] = [];
        const base = rpc({ statusAfterSend: 'purchased' });
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            const { method } = JSON.parse(String(init.body));
            if (method === 'send_tx') attempts.push(state.values.get(key));
            if (method === 'send_tx' || method === 'tx') return Response.json({ error: { code: -32603, message: 'Internal error' } });
            return base(url, init);
        });
        await control.fetch(await markWatchedRequest());
        expect(attempts).toEqual([expect.objectContaining({ state: 'BROADCAST' })]);
        expect(state.values.get(key)).toEqual(attempts[0]);
        await control.fetch(await markWatchedRequest());
        expect(attempts).toHaveLength(1);
        expect(state.values.get(key)).toEqual(attempts[0]);
    });

    it('keeps the operator record budget flat across many first plays', async () => {
        const state = createState();
        for (let index = 0; index < 300; index += 1) {
            const ticketId = index.toString(16).padStart(64, '0');
            let status = 'purchased';
            vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> };
                if (body.params?.request_type === 'view_access_key') {
                    return Response.json({ result: { nonce: 10 + index, block_hash: BLOCK_HASH, permission: { FunctionCall: {
                        allowance: '8000000000000000000000', receiver_id: CONTRACT_ID, method_names: V2_METHODS,
                    } } } });
                }
                if (body.params?.method_name === 'get_ticket') {
                    return Response.json({ result: { block_hash: BLOCK_HASH,
                        result: Array.from(new TextEncoder().encode(JSON.stringify({ ticket_id: ticketId, status }))) } });
                }
                if (body.method === 'send_tx') {
                    status = 'watched';
                    return Response.json({ result: { status: { SuccessValue: '' } } });
                }
                throw new Error(`unexpected_rpc:${body.method}`);
            }));
            const response = await new StreamControl(state.state, createEnv()).fetch(await markWatchedRequest(ticketId));
            expect(response.status).toBe(200);
        }
        expect([...state.values.keys()].filter((key) => key.startsWith('outbox:'))).toEqual([]);
        expect(state.values.size).toBeLessThanOrEqual(2);
    });

    it('re-signs after a failed transaction while the ticket is still purchased', async () => {
        const sent: string[] = [];
        vi.stubGlobal('fetch', rpc({ statusAfterSend: 'purchased', sendFails: true, onSend: (tx) => sent.push(tx) }));
        const state = createState();
        const failed = await new StreamControl(state.state, createEnv()).fetch(await markWatchedRequest());
        expect(failed.status).toBe(503);
        expect(await failed.json()).toEqual({ error: 'playback_pending' });
        expect([...state.values.keys()].filter((key) => key.startsWith('outbox:'))).toEqual([]);

        vi.stubGlobal('fetch', rpc({ statusAfterSend: 'watched', onSend: (tx) => sent.push(tx) }));
        const retried = await new StreamControl(state.state, createEnv()).fetch(await markWatchedRequest());
        expect(retried.status).toBe(200);
        expect(sent).toHaveLength(2);
        expect(sent[1]).not.toBe(sent[0]);
    });

    it('maps a contract refusal for a refunded ticket to playback_denied', async () => {
        vi.stubGlobal('fetch', rpc({ statusAfterSend: 'refunded', sendFails: true }));
        const response = await new StreamControl(createState().state, createEnv()).fetch(await markWatchedRequest());
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'playback_denied' });
    });

    it('requires the V2 key method set and the V2 protocol', async () => {
        for (const methodNames of [
            ['finalize_livepeer_publication', 'suspend_livepeer_sales'],
            ['finalize_publication', 'suspend_sales'],
            // A key still carrying the pre-MC names is refused even with the settlement methods.
            LEGACY_V2_METHODS,
            [...V2_METHODS, 'finalize_livepeer_publication', 'suspend_livepeer_sales'],
        ]) {
            vi.stubGlobal('fetch', rpc({ statusAfterSend: 'watched', methodNames }));
            const wrongKey = await new StreamControl(createState().state, createEnv()).fetch(await markWatchedRequest());
            expect(wrongKey.status).toBe(503);
            expect(await wrongKey.json()).toEqual({ error: 'runtime_not_configured' });
        }

        vi.stubGlobal('fetch', rpc({ statusAfterSend: 'watched' }));
        const v1 = await new StreamControl(createState().state, createEnv({ MARKET_PROTOCOL: undefined })).fetch(await markWatchedRequest());
        expect(v1.status).toBe(404);
        expect(await v1.json()).toEqual({ error: 'not_found' });
    });

    it('rejects malformed outbox input before any RPC', async () => {
        const fetcher = rpc({ statusAfterSend: 'watched' });
        vi.stubGlobal('fetch', fetcher);
        const bad = new Request('https://object/internal/mark-watched', {
            method: 'POST',
            body: JSON.stringify({ idempotencyKey: 'x:mark-watched', payloadSha256: 'a'.repeat(64), ticketId: 'x' }),
        });
        const response = await new StreamControl(createState().state, createEnv()).fetch(bad);
        expect(response.status).toBe(400);
        expect(fetcher).not.toHaveBeenCalled();
    });
});

async function releaseRequest(ticketIds: string[]): Promise<Request> {
    const sha = async (text: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
    return new Request('https://object/internal/release-expired', {
        method: 'POST',
        body: JSON.stringify({
            idempotencyKey: `release:${await sha(ticketIds.join(','))}`,
            payloadSha256: await sha(JSON.stringify({ ticket_ids: ticketIds })),
            ticketIds,
        }),
    });
}

describe('release_expired (V2 Market)', () => {
    beforeEach(() => vi.restoreAllMocks());
    const ids = ['1'.repeat(64), '2'.repeat(64)];

    it('signs one release_expired batch with 150 TGas and deletes the confirmed record', async () => {
        const sent: string[] = [];
        let released = false;
        // The second ticket was watched: its money is still in escrow until release.
        const before: Record<string, string> = { [ids[0]]: 'purchased', [ids[1]]: 'watched_in_escrow' };
        vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> };
            if (body.params?.request_type === 'view_access_key') {
                return Response.json({ result: { nonce: 10, block_hash: BLOCK_HASH, permission: { FunctionCall: {
                    allowance: '8000000000000000000000', receiver_id: CONTRACT_ID, method_names: V2_METHODS,
                } } } });
            }
            if (body.params?.method_name === 'get_ticket') {
                const ticket_id = JSON.parse(atob(String(body.params.args_base64))).ticket_id;
                return Response.json({ result: { block_hash: BLOCK_HASH, result: Array.from(new TextEncoder().encode(
                    JSON.stringify({ ticket_id, status: released ? 'released' : before[ticket_id] }))) } });
            }
            if (body.method === 'send_tx') {
                sent.push(String(body.params.signed_tx_base64));
                released = true;
                return Response.json({ result: { status: { SuccessValue: '' } } });
            }
            throw new Error(`unexpected_rpc:${body.method}`);
        }));
        const state = createState();
        const response = await new StreamControl(state.state, createEnv()).fetch(await releaseRequest(ids));
        expect(response.status).toBe(200);
        expect(sent).toHaveLength(1);
        const call = SignedTransaction.decode(Buffer.from(sent[0], 'base64')).transaction.actions[0].functionCall!;
        expect(call.methodName).toBe('release_expired');
        expect(BigInt(call.gas)).toBe(150_000_000_000_000n);
        expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(call.args as ArrayLike<number>)))).toEqual({ ticket_ids: ids });
        expect(state.values.size).toBeLessThanOrEqual(1);
    });

    it('rejects unsorted, duplicate, oversized or malformed batches before any RPC', async () => {
        const fetcher = vi.fn();
        vi.stubGlobal('fetch', fetcher);
        for (const batch of [[ids[1], ids[0]], [ids[0], ids[0]], Array.from({ length: 26 }, (_, i) => i.toString(16).padStart(64, '0')), ['x']]) {
            const response = await new StreamControl(createState().state, createEnv()).fetch(await releaseRequest(batch));
            expect(response.status).toBe(400);
        }
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('selects due crypto tickets from the read model, excluding taken-down publications', async () => {
        const bound: unknown[][] = [];
        const env = createEnv({
            MARKET_V2_RELEASE_ENABLED: 'true',
            MARKET_READ_MODEL: {
                prepare: (sql: string) => ({
                    bind: (...values: unknown[]) => {
                        bound.push([sql, ...values]);
                        return { all: async () => ({ results: [{ ticket_id: ids[0] }, { ticket_id: 'not-a-ticket' }] }) };
                    },
                }),
            } as unknown as D1Database,
        });
        const now = 1_800_000_000_000;
        expect(await dueReleaseTicketIds(env, now)).toEqual([ids[0]]);
        const [sql, network, contract, cutoff, limit] = bound[0] as [string, string, string, number, number];
        expect(sql).toContain("t.rail = 'crypto'");
        expect(sql).toContain("t.status IN ('purchased', 'watched') AND t.settled_at_ms IS NULL");
        expect(sql).toContain("p.availability = 'TAKEDOWN'");
        expect([network, contract, cutoff, limit]).toEqual(['testnet', CONTRACT_ID, now - 30 * 24 * 60 * 60 * 1000, 25]);
    });

    it('does nothing unless the V2 protocol and the release flag are on', async () => {
        const prepare = vi.fn();
        const database = { prepare } as unknown as D1Database;
        for (const overrides of [
            { MARKET_PROTOCOL: undefined, MARKET_V2_RELEASE_ENABLED: 'true', MARKET_READ_MODEL: database },
            { MARKET_V2_RELEASE_ENABLED: 'false', MARKET_READ_MODEL: database },
            { MARKET_V2_RELEASE_ENABLED: 'true' },
        ]) {
            expect(await runScheduledRelease(createEnv(overrides))).toEqual({ released: 0, status: null });
        }
        expect(prepare).not.toHaveBeenCalled();
    });
});
