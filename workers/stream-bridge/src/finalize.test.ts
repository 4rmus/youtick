import { KeyPair, SignedTransaction } from 'near-api-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamControl, type Env } from './index';
import { forwardFinalize } from './operator-outbox';
import type { FinalizePublication } from './types';
import { controlNamespace, streamJobRecord } from './stream-test-harness';

const RPC_URL = 'https://rpc.testnet.near.org';
const CONTRACT_ID = 'paid-media-livepeer-v1.testnet';
const OPERATOR_ID = 'stream-bridge.testnet';
const BLOCK_HASH = '11111111111111111111111111111111';
const PLAYBACK_ID = 'playback-123';
const EXPECTED_BYTES = '20000000';

function createState() {
    const values = new Map<string, unknown>();
    const alarms: number[] = [];
    let transactionTail = Promise.resolve();
    const get = async <T>(key: string) => structuredClone(values.get(key)) as T | undefined;
    const put = async (key: string, value: unknown) => values.set(key, structuredClone(value));
    const remove = async (key: string | string[]) => {
        const keys = Array.isArray(key) ? key : [key];
        return keys.reduce((count, entry) => count + Number(values.delete(entry)), 0);
    };
    const list = async (options?: { prefix?: string; startAfter?: string; limit?: number }) => new Map(
        [...values.entries()]
            .sort(([left], [right]) => left.localeCompare(right))
            .filter(([key]) => !options?.prefix || key.startsWith(options.prefix))
            .filter(([key]) => !options?.startAfter || key > options.startAfter)
            .slice(0, options?.limit ?? values.size),
    );
    const storage = {
        get,
        put,
        delete: remove,
        list,
        setAlarm: async (at: number | Date) => alarms.push(Number(at)),
        transaction: async <T>(callback: (transaction: {
            get: typeof get;
            put: typeof put;
            list: typeof list;
        }) => Promise<T>) => {
            const run = transactionTail.then(() => callback({ get, put, list }));
            transactionTail = run.then(() => undefined, () => undefined);
            return run;
        },
    };
    return { state: { storage } as unknown as DurableObjectState, values, alarms };
}

function createEnv(overrides?: Partial<Env>): Env {
    const key = KeyPair.fromRandom('ed25519');
    return {
        MARKET_PROTOCOL: 'v2',
        CF_VERSION_METADATA: {
            id: 'worker-version-test',
            tag: 'test',
            timestamp: '2026-08-08T00:00:00.000Z',
        },
        MEDIA_BRIDGE_ENABLED: 'true',
        MEDIA_NEW_UPLOADS_ENABLED: 'true',
        MEDIA_PROVIDER_MUTATIONS_ENABLED: 'true',
        MEDIA_OPERATOR_MUTATIONS_ENABLED: 'true',
        MEDIA_OPERATOR_JOB_ID: 'job-001',
        MEDIA_CREATOR_ALLOWLIST: 'creator.testnet',
        MEDIA_WEBHOOK_QUEUE_BATCH_SIZE: '10',
        MEDIA_WEBHOOK_QUEUE_BATCH_TIMEOUT_SECONDS: '5',
        MEDIA_WEBHOOK_QUEUE_MAX_RETRIES: '3',
        MEDIA_WEBHOOK_QUEUE_MAX_CONCURRENCY: '1',
        MEDIA_WEBHOOK_QUEUE_RETENTION_SECONDS: '345600',
        MEDIA_WEBHOOK_QUEUE_DLQ: 'youtick-stream-events-dlq-testnet',
        NEAR_NETWORK: 'testnet',
        NEAR_RPC_URL: RPC_URL,
        MARKET_CONTRACT_ID: CONTRACT_ID,
        NEAR_OPERATOR_ACCOUNT_ID: OPERATOR_ID,
        NEAR_OPERATOR_PRIVATE_KEY: key.toString(),
        NEAR_OPERATOR_KEY_EPOCH: '1',
        ...overrides,
    };
}

function createOperatorArchiveDatabase(): {
    database: D1Database;
    rows: Map<string, Record<string, unknown>>;
} {
    const rows = new Map<string, Record<string, unknown>>();
    const statement = (sql: string, values: unknown[] = []): D1PreparedStatement => ({
        bind: (...next: unknown[]) => statement(sql, next),
        run: async () => {
            if (!sql.includes('INSERT INTO operator_outbox_archives')) {
                throw new Error('unexpected_d1_run');
            }
            const key = JSON.stringify(values.slice(0, 5));
            if (!rows.has(key)) {
                rows.set(key, {
                    method: values[5],
                    payload_sha256: values[6],
                    tx_hash: values[7],
                    created_at_ms: values[8],
                    confirmed_at_ms: values[9],
                    archive_requested_at_ms: values[10],
                    cleanup_eligible_at_ms: values[11],
                    archive_sha256: values[12],
                });
            }
            return { success: true } as D1Result;
        },
        first: async <T>() => rows.get(JSON.stringify(values)) as T | undefined || null,
    }) as unknown as D1PreparedStatement;
    return {
        database: { prepare: (sql: string) => statement(sql) } as D1Database,
        rows,
    };
}

const LEGACY_PROFILE_ID = 'paid-media-livepeer-v1';
const NEUTRAL_PROFILE_ID = 'paid-media-v1';
type ProfileId = typeof LEGACY_PROFILE_ID | typeof NEUTRAL_PROFILE_ID;

function publication(jobId = 'job-001', profileId: ProfileId = NEUTRAL_PROFILE_ID) {
    return {
        job_id: jobId,
        generation: 1,
        creator_id: 'creator.testnet',
        expected_source_bytes: EXPECTED_BYTES,
        profile_id: profileId,
        profile_config_sha256: '1128da32be3187c804326ef68a3c4c5344b47fc956a09ee88f8c0779ea5f4c64',
        asset_id_hash: 'b'.repeat(64),
        playback_id: `${PLAYBACK_ID}-${jobId}`,
        project_id_hash: 'c'.repeat(64),
        verified_source_bytes: EXPECTED_BYTES,
        provider_source_fingerprint: 'd'.repeat(64),
        ready_at_ms: '1785589200000',
        availability: 'ACTIVE',
    };
}

async function finalizeRequest(value = publication()): Promise<Request> {
    const payloadSha256 = await sha256(canonicalJson({ submission: value }));
    return new Request('https://object/internal/finalize', {
        method: 'POST',
        body: JSON.stringify({
            idempotencyKey: `${value.job_id}:${value.generation}:finalize`,
            payloadSha256,
            submission: value,
        }),
    });
}

async function suspendSalesRequest(publicationId = 'job-001'): Promise<Request> {
    const payloadSha256 = await sha256(canonicalJson({ publication_id: publicationId }));
    return new Request('https://object/internal/suspend-sales', {
        method: 'POST',
        body: JSON.stringify({
            idempotencyKey: `${publicationId}:suspend-sales`,
            payloadSha256,
            publicationId,
        }),
    });
}

function contractPublication(value: ReturnType<typeof publication>) {
    return {
        publication_id: value.job_id,
        ...value,
        published_availability: value.availability,
        availability: value.availability,
    };
}

function rpcResult(value: unknown): Response {
    return Response.json({
        result: {
            block_hash: BLOCK_HASH,
            result: Array.from(new TextEncoder().encode(JSON.stringify(value))),
        },
    });
}

function operatorRpc(options?: {
    onSend?: (signedTx: string) => void;
    publicationFor?: (jobId: string) => unknown;
    sendThrowsOnce?: boolean;
    methodNames?: string[];
    receiver?: string;
}) {
    let sendCount = 0;
    return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
            method: string;
            params: Record<string, unknown>;
        };
        if (body.method === 'query' && body.params.request_type === 'view_access_key') {
            return Response.json({
                result: {
                    nonce: 10,
                    block_hash: BLOCK_HASH,
                    permission: {
                        FunctionCall: {
                            allowance: '8000000000000000000000',
                            receiver_id: options?.receiver ?? CONTRACT_ID,
                            method_names: options?.methodNames
                                ?? ['finalize_publication', 'suspend_sales', 'mark_watched', 'release_expired'],
                        },
                    },
                },
            });
        }
        if (body.method === 'query' && body.params.method_name === 'get_publication') {
            const args = JSON.parse(new TextDecoder().decode(base64Decode(String(body.params.args_base64)))) as {
                publication_id: string;
            };
            return rpcResult(options?.publicationFor?.(args.publication_id) ?? null);
        }
        if (body.method === 'tx') {
            return Response.json({ error: { cause: { name: 'UNKNOWN_TRANSACTION' } } });
        }
        if (body.method === 'send_tx') {
            sendCount += 1;
            options?.onSend?.(String(body.params.signed_tx_base64));
            if (options?.sendThrowsOnce && sendCount === 1) throw new Error('network timeout');
            return Response.json({ result: { status: { SuccessValue: '' } } });
        }
        throw new Error(`unexpected_rpc:${body.method}`);
    });
}

function hex(value: Uint8Array): string {
    return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function base64Decode(value: string): Uint8Array {
    return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value && typeof value === 'object') {
        const object = value as Record<string, unknown>;
        return `{${Object.keys(object).sort().map((key) => (
            `${JSON.stringify(key)}:${canonicalJson(object[key])}`
        )).join(',')}}`;
    }
    return JSON.stringify(value);
}

async function sha256(value: string): Promise<string> {
    return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}

describe('Stream publication outbox', () => {
    beforeEach(() => vi.restoreAllMocks());

    it('reuses the persisted signed transaction after a crash-like broadcast timeout', async () => {
        const testState = createState();
        const env = createEnv();
        const control = new StreamControl(testState.state, env);
        const sent: string[] = [];
        let finalized = false;
        const rpc = operatorRpc({
            sendThrowsOnce: true,
            onSend: (signedTx) => {
                if (sent.length === 0) {
                    expect(testState.values.get('outbox:job-001:1:finalize')).toMatchObject({
                        state: 'SIGNED',
                        signedTxBase64: signedTx,
                        txHash: expect.any(String),
                    });
                }
                sent.push(signedTx);
                if (sent.length === 2) finalized = true;
            },
            publicationFor: () => finalized ? contractPublication(publication()) : null,
        });
        vi.stubGlobal('fetch', rpc);
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        const first = await control.fetch(await finalizeRequest());
        expect(first.status).toBe(202);
        expect(warning.mock.calls.map(([value]) => JSON.parse(String(value)))).toContainEqual({
            event: 'operator_nonce_pending_observed',
            details: {
                method: 'finalize_publication',
                state: 'BROADCAST',
                ageMs: expect.any(Number),
            },
        });
        const second = await control.fetch(await finalizeRequest());
        expect(second.status).toBe(200);
        expect(await second.json()).toMatchObject({ finalized: true });
        expect(sent).toHaveLength(2);
        expect(sent[1]).toBe(sent[0]);
        const confirmed = testState.values.get('outbox:job-001:1:finalize') as Record<string, unknown>;
        expect(confirmed).toMatchObject({
            state: 'CONFIRMED',
            method: 'finalize_publication',
            confirmedAtMs: expect.any(Number),
            txHash: expect.any(String),
        });
        expect(confirmed).not.toHaveProperty('submission');
        expect(confirmed).not.toHaveProperty('nonce');
        expect(confirmed).not.toHaveProperty('blockHash');
        expect(confirmed).not.toHaveProperty('signedTxBase64');
    });

    it.each(['missing', 'published', 'unreadable', 'empty result', 'nonce consumed', 'RPC timeout', 'nonce race', 'changed transaction',
        'interrupted write', 'extra bytes', 'bad gateway', 'conflicting status', 'malformed result', 'bad nonce', 'stale', 'confirmed'] as const)(
        'reconciles a throttled publication after a status timeout with final state %s', async outcome => {
            const state = createState();
            const control = new StreamControl(state.state, createEnv());
            const sent: string[] = [];
            let timedOut = false;
            const rpc = operatorRpc();
            vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
                const { method, params } = JSON.parse(String(init?.body));
                if (method === 'send_tx') {
                    sent.push(params.signed_tx_base64);
                    if (sent.length === 1) return new Response(null, { status: 429 });
                    if (outcome === 'nonce race') return Response.json({ error: { cause: { name: 'InvalidNonce' } } });
                }
                if (method === 'tx') {
                    timedOut = true;
                    if (outcome === 'bad gateway') return new Response(null, { status: 502 });
                    if (outcome === 'conflicting status') return Response.json({ error: { message: 'not a timeout' } });
                    if (outcome === 'malformed result') return new Response('not json');
                    if (outcome === 'RPC timeout') return Response.json({ error: { cause: { name: 'TIMEOUT_ERROR' } } });
                    if (outcome === 'nonce race') return Response.json({ error: { cause: { name: 'UNKNOWN_TRANSACTION' } } });
                    throw new DOMException('Timeout', 'TimeoutError');
                }
                if (timedOut && params.method_name === 'get_publication') {
                    if (outcome === 'unreadable') return new Response(null, { status: 503 });
                    if (outcome === 'empty result') return Response.json({ result: { result: [] } });
                    if (outcome === 'published' || (outcome === 'missing' && sent.length === 2)) return rpcResult(contractPublication(publication()));
                }
                const response = await rpc(url, init);
                if (timedOut && ['nonce consumed', 'RPC timeout', 'bad nonce'].includes(outcome) && params.request_type === 'view_access_key') {
                    const data = await response.json() as { result: { nonce: number } };
                    data.result.nonce = outcome === 'bad nonce' ? -1 : 11;
                    return Response.json(data);
                }
                return response;
            });
            expect((await control.fetch(await finalizeRequest())).status).toBe(202);
            const record = state.values.get('outbox:job-001:1:finalize') as Record<string, unknown>;
            if (outcome === 'changed transaction') record.txHash = '1'.repeat(32);
            if (outcome === 'interrupted write') record.state = 'SIGNED';
            if (outcome === 'extra bytes') record.signedTxBase64 = btoa(atob(sent[0]) + 'x');
            if (outcome === 'stale') record.createdAtMs = Date.now() - 24 * 60 * 60_000;
            if (outcome === 'confirmed') {
                record.state = 'CONFIRMED';
                delete record.signedTxBase64;
            }
            const next = await control.fetch(await finalizeRequest());
            if (outcome === 'interrupted write') expect(timedOut).toBe(true);
            expect(sent).toHaveLength(['missing', 'nonce race', 'interrupted write'].includes(outcome) ? 2 : 1);
            expect(new Set(sent).size).toBe(1);
            if (outcome === 'missing' || outcome === 'published') {
                expect(await next.json()).toMatchObject({ finalized: true });
            } else if (outcome !== 'confirmed') {
                expect(state.values.get('outbox:job-001:1:finalize')).toMatchObject({ state: 'BROADCAST', signedTxBase64: record.signedTxBase64 });
            } else {
                expect(record.state).toBe('CONFIRMED');
            }
        },
    );

    it('only recovers the pinned, previously broadcast job while public routes stay closed', async () => {
        const state = createState();
        const market = 'v2-market-261215.youtick-dev-v3.testnet';
        const env = createEnv({ VIDEO_ENVIRONMENT: 'v2-testnet', MARKET_CONTRACT_ID: market });
        let published = false;
        let status = 'Authorized';
        const sent: string[] = [];
        const rpc = operatorRpc({
            onSend: bytes => sent.push(bytes),
            receiver: market,
            publicationFor: () => published ? contractPublication(publication()) : null,
            sendThrowsOnce: true,
        });
        vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
            const { params } = JSON.parse(String(init?.body));
            if (params.method_name === 'get_media_job') return rpcResult({ ...publication(), status });
            if (params.tx_hash) throw new DOMException('Timeout', 'TimeoutError');
            return rpc(url, init);
        });
        const control = new StreamControl(state.state, env);
        expect((await control.fetch(await finalizeRequest())).status).toBe(202);
        const job = createState();
        const { namespace, operatorCalls } = controlNamespace({
            operator: request => control.fetch(request),
            admission: { fetch: async request => (await request.json() as {state:string}).state === 'ONCHAIN_PUBLISHED'
                ? Response.json({ accepted: true }) : new Response(null, { status: 409 }) },
        });
        Object.assign(env, {
            STREAM_CONTROL: namespace, MEDIA_BRIDGE_ENABLED: 'false', MEDIA_NEW_UPLOADS_ENABLED: 'false',
            MEDIA_PROVIDER_MUTATIONS_ENABLED: 'false', MEDIA_PLAYBACK_ISSUANCE_ENABLED: 'false',
            MEDIA_PUBLICATION_RECOVERY_SHA256: await sha256('job-002'),
        });
        job.values.set('job:v1', streamJobRecord({
            state: 'FINALIZE_RETRY', contractId: market, creator: 'creator.testnet', publication: publication(),
        }));
        const alarm = new StreamControl(job.state, env);
        await alarm.alarm();
        expect(operatorCalls).toHaveLength(0);
        expect((await control.fetch(await finalizeRequest())).ok).toBe(false);
        env.MEDIA_PUBLICATION_RECOVERY_SHA256 = await sha256('job-001');
        const empty = createState();
        expect((await new StreamControl(empty.state, env).fetch(await finalizeRequest())).ok).toBe(false);
        expect(empty.values.size).toBe(0);
        status = 'Published';
        expect((await control.fetch(await finalizeRequest())).ok).toBe(false);
        expect(sent).toHaveLength(1);
        status = 'Authorized';
        await alarm.alarm();
        expect(sent).toEqual([sent[0], sent[0]]);
        expect(job.values.get('job:v1')).toMatchObject({ state: 'FINALIZE_QUEUED' });
        expect(job.alarms.at(-1)).toBeGreaterThan(Date.now());
        published = true;
        status = 'Published';
        await alarm.alarm();
        expect(job.values.get('job:v1')).toMatchObject({ state: 'ONCHAIN_PUBLISHED' });
        expect(state.values.get('outbox:job-001:1:finalize')).toMatchObject({ state: 'CONFIRMED' });
        await alarm.alarm();
        expect(sent).toHaveLength(2);
    });

    it('rejects another sales suspension before creating an operator outbox', async () => {
        const testState = createState();
        const rpc = operatorRpc();
        const control = new StreamControl(testState.state, createEnv({
            NEAR_NETWORK: 'mainnet', MEDIA_OPERATOR_JOB_ID: 'target-job',
        }));
        vi.stubGlobal('fetch', rpc);

        const denied = await control.fetch(await suspendSalesRequest('other-job'));

        expect(denied.status).toBe(403);
        expect(await denied.json()).toEqual({ error: 'operator_unauthorized' });
        expect(rpc).not.toHaveBeenCalled();
        expect([...testState.values]).toEqual([]);
    });

    it('blocks operator broadcast while keeping the outbox recoverable', async () => {
        const testState = createState();
        const env = createEnv({ MEDIA_OPERATOR_MUTATIONS_ENABLED: 'false' });
        const control = new StreamControl(testState.state, env);
        const sent: string[] = [];
        let finalized = false;
        vi.stubGlobal('fetch', operatorRpc({
            onSend: (signedTx) => {
                sent.push(signedTx);
                finalized = true;
            },
            publicationFor: () => finalized ? contractPublication(publication()) : null,
        }));

        const denied = await control.fetch(await finalizeRequest());
        expect(denied.status).toBe(503);
        expect(await denied.json()).toEqual({ error: 'operator_mutations_disabled' });
        expect(testState.values.get('outbox:job-001:1:finalize')).toMatchObject({ state: 'PENDING' });
        expect(sent).toHaveLength(0);

        env.MEDIA_OPERATOR_MUTATIONS_ENABLED = 'true';
        const resumed = await control.fetch(await finalizeRequest());
        expect(resumed.status).toBe(200);
        expect(await resumed.json()).toMatchObject({ finalized: true });
        expect(sent).toHaveLength(1);
    });

    it('does not create an operator outbox record above the object ceiling', async () => {
        const testState = createState();
        for (let index = 0; index < 256; index += 1) {
            testState.values.set(`existing:${String(index).padStart(3, '0')}`, { index });
        }
        const control = new StreamControl(testState.state, createEnv());
        const externalFetch = vi.fn();
        vi.stubGlobal('fetch', externalFetch);

        const response = await control.fetch(await finalizeRequest());

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'durable_object_record_limit' });
        expect(testState.values.size).toBe(256);
        expect(testState.values.has('outbox:job-001:1:finalize')).toBe(false);
        expect(externalFetch).not.toHaveBeenCalled();
    });

    it('rejects reuse of an operator idempotency key for another method', async () => {
        const testState = createState();
        const request = await finalizeRequest();
        const input = await request.clone().json() as {
            idempotencyKey: string;
            payloadSha256: string;
        };
        testState.values.set(`outbox:${input.idempotencyKey}`, {
            schema: 'youtick.livepeer-operator-outbox.v1',
            state: 'PENDING',
            method: 'suspend_sales',
            idempotencyKey: input.idempotencyKey,
            payloadSha256: input.payloadSha256,
            createdAtMs: Date.now(),
        });
        const control = new StreamControl(testState.state, createEnv());

        const response = await control.fetch(request);

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: 'outbox_conflict' });
    });

    describe('Market V2 operator outbox names', () => {
        const V2_KEY_METHODS = ['finalize_publication', 'suspend_sales', 'mark_watched', 'release_expired'];
        const v2Env = () => createEnv({ MARKET_PROTOCOL: 'v2', MEDIA_OPERATOR_JOB_ID: '' });
        const signedCall = (signedTx: string) => {
            const call = SignedTransaction.decode(Buffer.from(signedTx, 'base64')).transaction.actions[0].functionCall!;
            return {
                methodName: call.methodName,
                args: JSON.parse(new TextDecoder().decode(Uint8Array.from(call.args as ArrayLike<number>))),
            };
        };

        it('signs finalize_publication with the neutral profile id', async () => {
            const testState = createState();
            const value = publication('job-001', NEUTRAL_PROFILE_ID);
            const sent: string[] = [];
            vi.stubGlobal('fetch', operatorRpc({
                methodNames: V2_KEY_METHODS,
                onSend: (signedTx) => sent.push(signedTx),
                publicationFor: () => sent.length ? contractPublication(value) : null,
            }));

            const response = await new StreamControl(testState.state, v2Env()).fetch(await finalizeRequest(value));

            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ finalized: true });
            expect(sent).toHaveLength(1);
            expect(signedCall(sent[0])).toEqual({ methodName: 'finalize_publication', args: { submission: value } });
            expect(testState.values.get('outbox:job-001:1:finalize')).toMatchObject({
                state: 'CONFIRMED',
                method: 'finalize_publication',
            });
        });

        it('never broadcasts an unbound or rotated Studio intent, including a signed retry', async () => {
            const testState = createState();
            const env = { ...v2Env(), DIRECT_LOGIN_ENABLED: 'true' };
            const control = new StreamControl(testState.state, env);
            env.STREAM_CONTROL = controlNamespace({ operator: request => control.fetch(request) }).namespace;
            const value = publication();
            const key = KeyPair.fromRandom('ed25519').getPublicKey().toString();
            let active = key;
            let expires = String(Date.now() + 60_000);
            const submitted = () => sha256(key + '\n' + expires);
            const previous = { ...value, studio_upload_key_hash: await submitted() } as FinalizePublication;
            const sent: string[] = [];
            const rpc = operatorRpc({
                onSend: tx => sent.push(tx),
                publicationFor: () => sent.length === 2 ? contractPublication(value) : null,
            });
            vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body));
                if (body.params.method_name === 'get_media_job') {
                    expect(body.params.finality).toBe('final');
                    return rpcResult({ ...value, status: 'Authorized', upload_public_key: active, upload_key_expires_at_ms: expires });
                }
                return rpc(input, init);
            });
            expect((await control.fetch(await finalizeRequest(value))).ok).toBe(false);
            expect(sent).toHaveLength(0);
            expect((await forwardFinalize(env, previous)).status).toBe(202);
            expect(sent).toHaveLength(1);
            const firstHash = [...testState.values.keys()].find(id => id.startsWith('outbox:'))!;
            const pending = structuredClone(testState.values.get(firstHash));
            active = '';
            expect((await forwardFinalize(env, previous)).status).toBe(409);
            active = key;
            expires = String(Number(expires) + 1);
            expect((await forwardFinalize(env, previous)).status).toBe(409);
            expect(sent).toHaveLength(1);
            const next = { ...previous, studio_upload_key_hash: await submitted() };
            expect((await forwardFinalize(env, next)).status).toBe(200);
            expect(sent).toHaveLength(2);
            expect(signedCall(sent[1])).toEqual({ methodName: 'finalize_publication', args: { submission: next } });
            expect(testState.values.get(firstHash)).toEqual(pending);
        });

        it('signs suspend_sales', async () => {
            const testState = createState();
            let suspended = false;
            const sent: string[] = [];
            vi.stubGlobal('fetch', operatorRpc({
                methodNames: V2_KEY_METHODS,
                onSend: (signedTx) => {
                    sent.push(signedTx);
                    suspended = true;
                },
                publicationFor: () => ({
                    ...contractPublication(publication('job-001', NEUTRAL_PROFILE_ID)),
                    availability: suspended ? 'SALES_SUSPENDED' : 'ACTIVE',
                }),
            }));

            const response = await new StreamControl(testState.state, v2Env()).fetch(await suspendSalesRequest());

            expect(response.status).toBe(200);
            expect(sent).toHaveLength(1);
            expect(signedCall(sent[0])).toEqual({ methodName: 'suspend_sales', args: { publication_id: 'job-001' } });
            expect(testState.values.get('outbox:job-001:suspend-sales')).toMatchObject({
                state: 'CONFIRMED',
                method: 'suspend_sales',
            });
        });

        it.each([
            ['Market V2 refuses the pre-MC id', { MARKET_PROTOCOL: 'v2', MEDIA_OPERATOR_JOB_ID: '' }, LEGACY_PROFILE_ID],
        ] as const)('%s before any RPC', async (_case, overrides, profileId) => {
            const testState = createState();
            const rpc = operatorRpc({ methodNames: V2_KEY_METHODS });
            vi.stubGlobal('fetch', rpc);

            const response = await new StreamControl(testState.state, createEnv(overrides))
                .fetch(await finalizeRequest(publication('job-001', profileId)));

            expect(response.status).toBe(400);
            expect(await response.json()).toEqual({ error: 'invalid_finalize_request' });
            expect(rpc).not.toHaveBeenCalled();
            expect(testState.values.size).toBe(0);
        });

        it('refuses a key that still carries the V1 method names', async () => {
            const testState = createState();
            vi.stubGlobal('fetch', operatorRpc({ methodNames: ['finalize_livepeer_publication', 'suspend_livepeer_sales'], publicationFor: () => null }));

            const response = await new StreamControl(testState.state, v2Env())
                .fetch(await finalizeRequest(publication('job-001', NEUTRAL_PROFILE_ID)));

            expect(response.status).toBe(503);
            expect(await response.json()).toEqual({ error: 'runtime_not_configured' });
        });

    });

    it('archives a bounded confirmed operator record with a 90 day cleanup boundary', async () => {
        const testState = createState();
        const archive = createOperatorArchiveDatabase();
        const control = new StreamControl(testState.state, createEnv({
            OPERATOR_OUTBOX_ARCHIVE_ENABLED: 'true',
            MARKET_READ_MODEL: archive.database,
        }));
        let finalized = false;
        vi.stubGlobal('fetch', operatorRpc({
            onSend: () => { finalized = true; },
            publicationFor: () => finalized ? contractPublication(publication()) : null,
        }));

        expect((await control.fetch(await finalizeRequest())).status).toBe(200);
        const pending = testState.values.get('outbox:job-001:1:finalize') as {
            confirmedAtMs: number;
            archive: Record<string, unknown>;
        };
        expect(pending.archive).toMatchObject({ status: 'PENDING', attempts: 0 });
        expect(testState.values.get('operator:archive-scan:v1')).toEqual({});
        await control.alarm();

        const committed = testState.values.get('outbox:job-001:1:finalize') as {
            confirmedAtMs: number;
            archive: Record<string, unknown>;
        };
        expect(committed.archive).toMatchObject({
            status: 'COMMITTED',
            attempts: 1,
            archiveSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
            cleanupEligibleAtMs: committed.confirmedAtMs + 90 * 24 * 60 * 60 * 1000,
        });
        expect(archive.rows.size).toBe(1);
        const row = [...archive.rows.values()][0];
        expect(row).toMatchObject({
            method: 'finalize_publication',
            cleanup_eligible_at_ms: committed.confirmedAtMs + 90 * 24 * 60 * 60 * 1000,
        });
        expect(JSON.stringify(row)).not.toContain('playback-123');
        expect(JSON.stringify(row)).not.toContain('signedTxBase64');
        expect(testState.values.has('outbox:job-001:1:finalize')).toBe(true);
        await control.alarm();
        expect(archive.rows.size).toBe(1);
        expect(testState.values.has('outbox:job-001:1:finalize')).toBe(true);
    });

    it('keeps the confirmed operator record and backs off when D1 is unavailable', async () => {
        const testState = createState();
        const control = new StreamControl(testState.state, createEnv({
            OPERATOR_OUTBOX_ARCHIVE_ENABLED: 'true',
        }));
        let finalized = false;
        vi.stubGlobal('fetch', operatorRpc({
            onSend: () => { finalized = true; },
            publicationFor: () => finalized ? contractPublication(publication()) : null,
        }));

        expect((await control.fetch(await finalizeRequest())).status).toBe(200);
        await control.alarm();

        expect(testState.values.get('outbox:job-001:1:finalize')).toMatchObject({
            state: 'CONFIRMED',
            archive: {
                status: 'RETRY',
                attempts: 1,
                nextAttemptAtMs: expect.any(Number),
            },
        });
        const retryAtMs = (testState.values.get('outbox:job-001:1:finalize') as {
            archive: { nextAttemptAtMs: number };
        }).archive.nextAttemptAtMs;
        expect(testState.values.get('operator:archive-scan:v1')).toEqual({
            after: 'outbox:job-001:1:finalize',
            earliestRetryAtMs: retryAtMs,
        });
        await control.alarm();
        expect(testState.values.get('operator:archive-scan:v1')).toEqual({
            earliestRetryAtMs: retryAtMs,
        });
        expect(testState.values.has('outbox:job-001:1:finalize')).toBe(true);
    });

    it.each([
        [['finalize_livepeer_publication']],
        [['finalize_livepeer_publication', 'suspend_livepeer_sales', 'withdraw']],
    ])('rejects an operator key without the exact method allowlist', async (methodNames) => {
        const control = new StreamControl(createState().state, createEnv());
        vi.stubGlobal('fetch', operatorRpc({ methodNames }));

        const response = await control.fetch(await finalizeRequest());
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'runtime_not_configured' });
    });

    it('uses distinct nonces as the exact operator scope advances between jobs', async () => {
        const testState = createState();
        const env = createEnv();
        const control = new StreamControl(testState.state, env);
        const finalized = new Set<string>();
        const order = ['job-001', 'job-002'];
        const sent: string[] = [];
        vi.stubGlobal('fetch', operatorRpc({
            onSend: (signedTx) => {
                const jobId = order[sent.length];
                expect(testState.values.get(`outbox:${jobId}:1:finalize`)).toMatchObject({
                    state: 'SIGNED',
                    nonce: String(11 + sent.length),
                });
                sent.push(signedTx);
                finalized.add(order[sent.length - 1]);
            },
            publicationFor: (jobId) => finalized.has(jobId)
                ? contractPublication(publication(jobId))
                : null,
        }));

        const first = await control.fetch(await finalizeRequest(publication('job-001')));
        env.MEDIA_OPERATOR_JOB_ID = 'job-002';
        const second = await control.fetch(await finalizeRequest(publication('job-002')));
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(sent).toHaveLength(2);
        expect(sent[0]).not.toBe(sent[1]);
        expect(testState.values.get('operator:last-nonce')).toBe('12');
        expect(testState.values.get('outbox:job-001:1:finalize')).toMatchObject({ state: 'CONFIRMED' });
        expect(testState.values.get('outbox:job-002:1:finalize')).toMatchObject({ state: 'CONFIRMED' });
    });
});
