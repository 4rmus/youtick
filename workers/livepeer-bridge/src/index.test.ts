import { CREATOR, streamEnvelope, streamIntentBody, createStreamKeys, streamBackend, streamEnv, streamIntentRequest, finalJobRpc, streamCancellationRequest, type StreamKeys } from './stream-test-harness';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    KeyPair,
} from 'near-api-js';
import handler, {
    LivepeerControl,
    formatLog,
    forwardUploadIntent,
    type Env,
} from './index';
const ORIGIN = 'https://app.youtick.net';
const RPC_URL = 'https://rpc.testnet.near.org';
const CONTRACT_ID = 'market-v2.testnet';
const OPERATOR_ID = 'paid-media-operator.testnet';
const OPERATOR_TOKEN = 'test-paid-media-operator-token-32-bytes';
const OPERATOR_TOKEN_PREVIOUS = 'previous-paid-media-operator-token-32-bytes';
const OPERATOR_PRIVATE_KEY = KeyPair.fromRandom('ed25519').toString();
let requestKey: CryptoKeyPair;
let nonceCounter = 0;

type TestState = {
    state: DurableObjectState;
    values: Map<string, unknown>;
    alarms: number[];
};

function admissionRequest(
    path: 'preflight' | 'reserve' | 'mark' | 'heartbeat' | 'reopen',
    body: Record<string, unknown>,
): Request {
    return new Request(`https://object/internal/admission/${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
    });
}

function createState(): TestState {
    const values = new Map<string, unknown>();
    const alarms: number[] = [];
    let transactionTail = Promise.resolve();
    const get = async <T>(key: string) => structuredClone(values.get(key)) as T | undefined;
    const put = async (key: string, value: unknown) => {
        values.set(key, structuredClone(value));
    };
    const remove = async (key: string | string[]) => {
        const keys = Array.isArray(key) ? key : [key];
        return keys.reduce((count, entry) => count + Number(values.delete(entry)), 0);
    };
    const list = async (options?: { prefix?: string; limit?: number }) => new Map(
        [...values.entries()]
            .filter(([key]) => !options?.prefix || key.startsWith(options.prefix))
            .slice(0, options?.limit ?? values.size),
    );
    const storage = {
        get,
        put,
        delete: remove,
        deleteAll: async () => values.clear(),
        list,
        setAlarm: async (at: number | Date) => alarms.push(Number(at)),
        transaction: async <T>(callback: (transaction: {
            get: typeof get;
            put: typeof put;
            delete: typeof remove;
            list: typeof list;
        }) => Promise<T>) => {
            const run = transactionTail.then(() => callback({ get, put, list, delete: remove }));
            transactionTail = run.then(() => undefined, () => undefined);
            return run;
        },
    };
    return {
        state: { storage } as unknown as DurableObjectState,
        values,
        alarms,
    };
}

function createEnv(overrides?: Partial<Env>): Env {
    return {
        MARKET_PROTOCOL: 'v2',
        MEDIA_PROVIDER_STREAM_ENABLED: 'true',
        PUBLIC_BETA_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) } as RateLimit,
        CF_VERSION_METADATA: {
            id: 'worker-version-test',
            tag: 'test',
            timestamp: '2026-08-08T00:00:00.000Z',
        },
        LIVEPEER_BRIDGE_ENABLED: 'false',
        LIVEPEER_NEW_UPLOADS_ENABLED: 'true',
        LIVEPEER_PROVIDER_MUTATIONS_ENABLED: 'true',
        LIVEPEER_OPERATOR_MUTATIONS_ENABLED: 'true',
        ALLOWED_ORIGINS: ORIGIN,
        NEAR_NETWORK: 'testnet',
        NEAR_RPC_URL: RPC_URL,
        MARKET_CONTRACT_ID: CONTRACT_ID,
        LIVEPEER_CREATOR_ALLOWLIST: CREATOR,
        LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS: '1000000000',
        LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS: '100000000',
        LIVEPEER_WEBHOOK_QUEUE_BATCH_SIZE: '10',
        LIVEPEER_WEBHOOK_QUEUE_BATCH_TIMEOUT_SECONDS: '5',
        LIVEPEER_WEBHOOK_QUEUE_MAX_RETRIES: '3',
        LIVEPEER_WEBHOOK_QUEUE_MAX_CONCURRENCY: '1',
        LIVEPEER_WEBHOOK_QUEUE_RETENTION_SECONDS: '345600',
        LIVEPEER_WEBHOOK_QUEUE_DLQ: 'youtick-livepeer-events-dlq-testnet',
        LIVEPEER_CONTROL: {
            idFromName: (name: string) => ({ toString: () => name }),
            get: () => ({ fetch: async () => Response.json({
                accepted: true,
                lease_id: '00000000-0000-4000-8000-000000000001',
                expires_at_ms: '999999999999999',
                heartbeat_interval_ms: 5 * 60 * 1000,
            }) }),
        } as unknown as DurableObjectNamespace,
        ...overrides,
    };
}

function createArchiveDatabase(): {
    database: D1Database;
    rows: Map<string, Record<string, unknown>>;
} {
    const rows = new Map<string, Record<string, unknown>>();
    const statement = (sql: string, values: unknown[] = []): D1PreparedStatement => ({
        bind: (...next: unknown[]) => statement(sql, next),
        run: async () => {
            if (!sql.includes('INSERT INTO upload_job_archives')) throw new Error('unexpected_d1_run');
            const key = JSON.stringify(values.slice(0, 4));
            if (!rows.has(key)) {
                rows.set(key, {
                    creator_id: values[4],
                    terminal_state: values[5],
                    terminal_at_ms: values[6],
                    expected_source_bytes: values[7],
                    source_fingerprint_sha256: values[8],
                    asset_id_sha256: values[9],
                    project_id_sha256: values[10],
                    archive_requested_at_ms: values[11],
                    cleanup_eligible_at_ms: values[12],
                    archive_sha256: values[13],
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

function uploadPreflightRequest(
    body?: Record<string, unknown>,
    origin = ORIGIN,
): Request {
    return new Request('https://bridge.youtick.net/v1/upload-preflight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({
            creator_id: CREATOR,
            job_id: 'job-preflight',
            generation: 1,
            expected_source_bytes: '1000',
            ...body,
        }),
    });
}

async function controlRequest(overrides?: {
    body?: Record<string, unknown>;
    envelope?: Record<string, unknown>;
    signature?: Uint8Array;
    keyPair?: CryptoKeyPair;
}): Promise<Request> {
    const input = { body: streamIntentBody(), envelope: streamEnvelope } as {
        body: Record<string, unknown>;
        envelope: Record<string, unknown>;
    };
    const body = { ...input.body, ...overrides?.body };
    const bodyHash = await sha256Hex(canonicalJson(body));
    const keyPair = overrides?.keyPair ?? requestKey;
    const rawPublicKey = new Uint8Array(
        await crypto.subtle.exportKey('raw', keyPair.publicKey) as ArrayBuffer,
    );
    nonceCounter += 1;
    const envelope: Record<string, unknown> = {
        ...input.envelope,
        session_public_key: `ed25519:${base58Encode(rawPublicKey)}`,
        device_nonce: base64UrlEncode(new Uint8Array(32).fill(nonceCounter)),
        expires_at_ms: String(Date.now() + 5 * 60 * 1000),
        body_sha256: bodyHash,
        ...overrides?.envelope,
    };
    const signature = overrides?.signature ?? new Uint8Array(await crypto.subtle.sign(
        'Ed25519',
        keyPair.privateKey,
        new TextEncoder().encode(canonicalControlMessage(envelope)),
    ));
    return new Request(`https://bridge.youtick.net${String(envelope.route)}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Origin: String(envelope.origin),
            'X-Youtick-Signature': base64Encode(signature),
        },
        body: JSON.stringify({ body, envelope }),
    });
}

function base58Encode(value: Uint8Array): string {
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    let number = BigInt(`0x${hexEncode(value)}`);
    let encoded = '';
    while (number > 0n) {
        encoded = alphabet[Number(number % 58n)] + encoded;
        number /= 58n;
    }
    for (const byte of value) {
        if (byte !== 0) break;
        encoded = `1${encoded}`;
    }
    return encoded;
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

function canonicalControlMessage(envelope: Record<string, unknown>): string {
    return [
        'domain', 'version', 'method', 'route', 'network', 'contract_id', 'account_id',
        'resource', 'session_public_key', 'origin', 'device_nonce', 'expires_at_ms', 'body_sha256',
    ].map((key) => String(envelope[key])).join('\n');
}

async function sha256Hex(value: string): Promise<string> {
    return hexEncode(new Uint8Array(await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(value),
    )));
}

function base64Encode(value: Uint8Array): string {
    return btoa(Array.from(value, (byte) => String.fromCharCode(byte)).join(''));
}

function base64UrlEncode(value: Uint8Array): string {
    return base64Encode(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hexEncode(value: Uint8Array): string {
    return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

let keys: StreamKeys;
beforeAll(async () => {
    keys = await createStreamKeys();
    requestKey = await crypto.subtle.generateKey(
        'Ed25519', true, ['sign', 'verify'],
    ) as CryptoKeyPair;
});
beforeEach(() => {
    vi.restoreAllMocks();
});

describe('V2 Bridge controls', () => {
    it('lets the configured web origins read /__health cross-origin, GET only and without credentials', async () => {
        const health = (headers: Record<string, string> = {}, method = 'GET') => handler.fetch(
            new Request('https://bridge.youtick.net/__health', { method, headers }), createEnv(),
        );
        const plain = await health();
        const allowed = await health({ Origin: ORIGIN });
        expect(allowed.status).toBe(200);
        expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
        expect(allowed.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS');
        expect(allowed.headers.get('Access-Control-Allow-Credentials')).toBeNull();
        expect(allowed.headers.get('Vary')).toBe('Origin');
        expect(allowed.headers.get('Cache-Control')).toBe('no-store');
        // The body is the same with or without an Origin.
        expect(await allowed.json()).toEqual(await plain.json());

        const preflight = await health({ Origin: ORIGIN, 'Access-Control-Request-Method': 'GET' }, 'OPTIONS');
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
        expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS');
        expect(preflight.headers.get('Access-Control-Allow-Headers')).toBeNull();
        expect(preflight.headers.get('Access-Control-Allow-Credentials')).toBeNull();

        // Another origin still gets the body, with no CORS header; its preflight is refused.
        const foreign = await health({ Origin: 'https://evil.example' });
        expect(foreign.status).toBe(200);
        expect(foreign.headers.get('Access-Control-Allow-Origin')).toBeNull();
        expect(foreign.headers.get('Access-Control-Allow-Methods')).toBeNull();
        expect(await foreign.json()).toMatchObject({ status: 'ok', streamConfigured: false });
        const foreignPreflight = await health({ Origin: 'https://evil.example' }, 'OPTIONS');
        expect(foreignPreflight.status).toBe(403);
        expect(foreignPreflight.headers.get('Access-Control-Allow-Origin')).toBeNull();
        expect(plain.headers.get('Access-Control-Allow-Origin')).toBeNull();
    });

    it('applies the native limiter to Market V2 and fails closed there without the binding', async () => {
        const v2Env = (overrides?: Partial<Env>) => createEnv({
            MARKET_PROTOCOL: 'v2',
            VIDEO_ENVIRONMENT: 'v2-testnet',
            LIVEPEER_BRIDGE_ENABLED: 'true',
            LIVEPEER_NEW_UPLOADS_ENABLED: 'true',
            LIVEPEER_CREATOR_ALLOWLIST: 'creator.testnet',
            ...overrides,
        });
        expect(await (await handler.fetch(new Request('https://bridge.youtick.net/__health'), v2Env())).json())
            .toMatchObject({ publicBetaRateLimitReady: true });
        const missing = v2Env({ PUBLIC_BETA_RATE_LIMITER: undefined });
        expect(await (await handler.fetch(new Request('https://bridge.youtick.net/__health'), missing)).json())
            .toMatchObject({ publicBetaRateLimitReady: false });
        const unavailable = await handler.fetch(uploadPreflightRequest(), missing);
        expect(unavailable.status).toBe(503);
        expect(await unavailable.json()).toEqual({ error: 'runtime_not_configured' });

        const limit = vi.fn().mockResolvedValue({ success: false });
        const limited = await handler.fetch(uploadPreflightRequest(), v2Env({ PUBLIC_BETA_RATE_LIMITER: { limit } as RateLimit }));
        expect(limited.status).toBe(429);
        expect(limited.headers.get('Retry-After')).toBe('60');
        expect(limit).toHaveBeenCalledWith({ key: expect.stringMatching(/^\/v1\/upload-preflight:ip:/) });

        // A V1 deployment outside the public-beta packet stays unlimited, as before.
        const untouched = vi.fn().mockResolvedValue({ success: false });
        await handler.fetch(uploadPreflightRequest(), v2Env({ MARKET_PROTOCOL: undefined, PUBLIC_BETA_RATE_LIMITER: { limit: untouched } as RateLimit }));
        expect(untouched).not.toHaveBeenCalled();
    });

    it('logs bounded request completion fields without the query string', async () => {
        vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_012);
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const request = new Request('https://bridge.youtick.net/__health?token=secret', {
            headers: { 'CF-Ray': 'ray-test' },
        });
        Object.defineProperty(request, 'cf', { value: {} });

        expect((await handler.fetch(request, createEnv())).status).toBe(200);
        expect(info).toHaveBeenCalledOnce();
        const log = JSON.parse(String(info.mock.calls[0][0]));
        expect(log).toEqual({
            event: 'edge_request_completed',
            details: {
                requestId: 'ray-test',
                environment: 'testnet',
                releaseVersion: 'worker-version-test',
                route: '/__health',
                method: 'GET',
                httpCode: 200,
                latencyMs: 12,
                coldStart: true,
            },
        });
        expect(info.mock.calls[0][0]).not.toContain('secret');
    });

    it('marks only the first edge request in a fresh isolate as a cold start', async () => {
        vi.resetModules();
        const { default: freshHandler } = await import('./index');
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const requests = [1, 2].map((suffix) => {
            const request = new Request(`https://bridge.youtick.net/__health?request=${suffix}`);
            Object.defineProperty(request, 'cf', { value: {} });
            return request;
        });

        expect((await freshHandler.fetch(requests[0], createEnv())).status).toBe(200);
        expect((await freshHandler.fetch(requests[1], createEnv())).status).toBe(200);

        const logs = info.mock.calls.map(([value]) => JSON.parse(String(value)));
        expect(logs.map((entry) => entry.details.coldStart)).toEqual([true, false]);
    });

    it('purges expired control nonces without deleting the upload job', async () => {
        const backend = await streamBackend(keys, { video: null });
        backend.state.rpc = body => body.params.method_name === 'get_media_job' ? finalJobRpc(keys) : null;
        vi.stubGlobal('fetch', backend.fetch);
        const state = createState();
        const control = new LivepeerControl(state.state, streamEnv(keys, { LIVEPEER_CONTROL: createEnv().LIVEPEER_CONTROL }));
        const legacyCreatedAtMs = Date.now();

        expect((await control.fetch(await streamIntentRequest(keys))).status).toBe(201);
        state.values.set('nonce:legacy', legacyCreatedAtMs);
        const nonceKeys = [...state.values.keys()].filter((key) => key.startsWith('nonce:'));
        const expiry = Math.max(...nonceKeys.map((key) => {
            const value = state.values.get(key) as number | { expiresAtMs: number };
            return typeof value === 'number' ? value + 5 * 60 * 1000 : value.expiresAtMs;
        }));
        vi.spyOn(Date, 'now').mockReturnValue(expiry);

        await control.alarm();

        expect([...state.values.keys()].filter((key) => key.startsWith('nonce:'))).toEqual([]);
        expect(state.values.get('job:v1')).toMatchObject({ state: 'UPLOAD_READY' });
    });

    it('continues expired control nonce cleanup in bounded 128-record batches', async () => {
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        const state = createState();
        for (let index = 0; index < 129; index += 1) {
            state.values.set(`nonce:${String(index).padStart(3, '0')}`, { expiresAtMs: now });
        }
        const control = new LivepeerControl(state.state, createEnv());

        await control.alarm();
        expect([...state.values.keys()].filter((key) => key.startsWith('nonce:'))).toHaveLength(1);
        expect(state.alarms.at(-1)).toBe(now);

        await control.alarm();
        expect([...state.values.keys()].filter((key) => key.startsWith('nonce:'))).toEqual([]);
    });

    it('persists one idempotent outbox record and rejects a conflict', async () => {
        const testState = createState();
        const control = new LivepeerControl(testState.state, createEnv());
        const outbox = {
            idempotencyKey: 'job-001:1:finalize',
            method: 'finalize_livepeer_publication',
            jobId: 'job-001',
            generation: 1,
            payloadSha256: 'b'.repeat(64),
        };
        const request = (payload = outbox) => new Request('https://object/internal/outbox', {
            method: 'POST',
            body: JSON.stringify(payload),
        });

        expect((await control.fetch(request())).status).toBe(201);
        const replay = await control.fetch(request());
        expect(replay.status).toBe(200);
        expect(await replay.json()).toMatchObject({ created: false, state: 'PENDING' });

        const conflict = await control.fetch(request({ ...outbox, payloadSha256: 'c'.repeat(64) }));
        expect(conflict.status).toBe(409);
        expect(await conflict.json()).toEqual({ error: 'outbox_conflict' });
    });

    it('rejects a new persistent record above the 256-record object ceiling', async () => {
        const testState = createState();
        for (let index = 0; index < 256; index += 1) {
            testState.values.set(`existing:${String(index).padStart(3, '0')}`, { index });
        }
        const control = new LivepeerControl(testState.state, createEnv());
        const payload = {
            idempotencyKey: 'job-001:1:finalize',
            method: 'finalize_livepeer_publication',
            jobId: 'job-001',
            generation: 1,
            payloadSha256: 'b'.repeat(64),
        };
        const request = () => new Request('https://object/internal/outbox', {
            method: 'POST',
            body: JSON.stringify(payload),
        });
        const response = await control.fetch(request());

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'durable_object_record_limit' });
        expect(testState.values.size).toBe(256);
        expect(testState.values.has('outbox:job-001:1:finalize')).toBe(false);

        testState.values.delete('existing:000');
        testState.values.set('outbox:job-001:1:finalize', {
            schema: 'youtick.livepeer-control-outbox.v1',
            state: 'PENDING',
            ...payload,
            createdAtMs: Date.now(),
        });
        const replay = await control.fetch(request());
        expect(replay.status).toBe(200);
        expect(await replay.json()).toMatchObject({ created: false, state: 'PENDING' });
        expect(testState.values.size).toBe(256);
    });

    it('rejects protocol drift and redacts sensitive log fields', async () => {
        const invalid = await forwardUploadIntent(await controlRequest({
            envelope: { body_sha256: '0'.repeat(64) },
        }), createEnv({
            LIVEPEER_CONTROL: {} as DurableObjectNamespace,
        }));
        expect(invalid.status).toBe(400);

        const log = formatLog('failed', {
            authorization: 'Bearer secret',
            url: 'https://tus.example/upload/1',
            signedTransaction: 'signed-bytes',
            nested: {
                privateKey: 'key',
                [`upload${'upload'.repeat(1_000)}Url`]: 'slow-pattern-secret',
                jobId: 'job-001',
            },
        });
        expect(log).not.toContain('Bearer secret');
        expect(log).not.toContain('tus.example');
        expect(log).not.toContain('signed-bytes');
        expect(log).not.toContain('"key"');
        expect(log).not.toContain('slow-pattern-secret');
        expect(log).toContain('job-001');
    });

    it('archives a terminal job in D1 without scheduling destructive cleanup', async () => {
        const admissionState = createState();
        let admission!: LivepeerControl;
        const namespace = {
            idFromName: (name: string) => ({ toString: () => name }),
            get: () => ({ fetch: (request: Request) => admission.fetch(request) }),
        } as unknown as DurableObjectNamespace;
        const archive = createArchiveDatabase();
        const env = streamEnv(keys, {
            LIVEPEER_CREATOR_ALLOWLIST: '',
            LIVEPEER_CONTROL: namespace,
            UPLOAD_JOB_ARCHIVE_ENABLED: 'true',
            MARKET_READ_MODEL: archive.database,
        });
        admission = new LivepeerControl(admissionState.state, env);
        const state = createState();
        const control = new LivepeerControl(state.state, env);
        const backend = await streamBackend(keys, { video: null });
        backend.state.rpc = body => body.params.method_name === 'get_media_job' ? finalJobRpc(keys) : null;
        vi.stubGlobal('fetch', backend.fetch);

        expect((await control.fetch(await streamIntentRequest(keys))).status).toBe(503);
        expect((await control.fetch(await streamCancellationRequest(keys))).status).toBe(200);
        await control.alarm();

        const job = state.values.get('job:v1') as {
            terminalAtMs: number;
            terminalArchive: Record<string, unknown>;
        };
        expect(job.terminalArchive).toMatchObject({
            status: 'COMMITTED',
            attempts: 1,
            archiveSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
            committedAtMs: expect.any(Number),
            cleanupEligibleAtMs: job.terminalAtMs + 14 * 24 * 60 * 60 * 1000,
        });
        expect(archive.rows.size).toBe(1);
        expect([...archive.rows.values()][0]).toMatchObject({
            terminal_state: 'CANCELLED',
            cleanup_eligible_at_ms: job.terminalAtMs + 14 * 24 * 60 * 60 * 1000,
        });
        expect(JSON.stringify([...archive.rows.values()][0])).not.toContain(keys.requestPublicKey);
        expect(state.values.has('job:v1')).toBe(true);
        await control.alarm();
        expect(archive.rows.size).toBe(1);
        expect(state.values.has('job:v1')).toBe(true);
    });

    it('keeps a terminal job and backs off when the D1 archive is unavailable', async () => {
        const admissionState = createState();
        let admission!: LivepeerControl;
        const namespace = {
            idFromName: (name: string) => ({ toString: () => name }),
            get: () => ({ fetch: (request: Request) => admission.fetch(request) }),
        } as unknown as DurableObjectNamespace;
        const env = streamEnv(keys, {
            LIVEPEER_CREATOR_ALLOWLIST: '',
            LIVEPEER_CONTROL: namespace,
            UPLOAD_JOB_ARCHIVE_ENABLED: 'true',
        });
        admission = new LivepeerControl(admissionState.state, env);
        const state = createState();
        const control = new LivepeerControl(state.state, env);
        const backend = await streamBackend(keys, { video: null });
        backend.state.rpc = body => body.params.method_name === 'get_media_job' ? finalJobRpc(keys) : null;
        vi.stubGlobal('fetch', backend.fetch);

        expect((await control.fetch(await streamIntentRequest(keys))).status).toBe(503);
        expect((await control.fetch(await streamCancellationRequest(keys))).status).toBe(200);
        await control.alarm();

        const job = state.values.get('job:v1') as {
            terminalArchive: { status: string; attempts: number; nextAttemptAtMs: number };
        };
        expect(job.terminalArchive).toMatchObject({
            status: 'RETRY',
            attempts: 1,
            nextAttemptAtMs: expect.any(Number),
        });
        expect(state.alarms.at(-1)).toBe(job.terminalArchive.nextAttemptAtMs);
        expect(state.values.has('job:v1')).toBe(true);
    });

    it('rejects a non-allowlisted preflight without state or provider mutation', async () => {
        const admissionState = createState();
        let admission!: LivepeerControl;
        const namespace = {
            idFromName: (name: string) => ({ toString: () => name }),
            get: () => ({ fetch: (request: Request) => admission.fetch(request) }),
        } as unknown as DurableObjectNamespace;
        const env = createEnv({
            LIVEPEER_BRIDGE_ENABLED: 'true',
            LIVEPEER_CONTROL: namespace,
        });
        admission = new LivepeerControl(admissionState.state, env);
        const externalFetch = vi.fn();
        vi.stubGlobal('fetch', externalFetch);

        const response = await handler.fetch(uploadPreflightRequest({
            creator_id: 'soteri.testnet',
        }), env);

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'admission_closed' });
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
        expect(admissionState.values.size).toBe(0);
        expect(externalFetch).not.toHaveBeenCalled();
    });

    it('admits a NEAR Auth implicit account named in the V2 testnet creator allowlist (E5b.3)', async () => {
        // Invited creators sign in with Google or a passkey and hold a 64-hex implicit account; the
        // static allowlist (decision D11) names them next to the wallet test accounts.
        const creator = 'a3f1c0b2d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f';
        const admissionState = createState();
        let admission!: LivepeerControl;
        const namespace = {
            idFromName: (name: string) => ({ toString: () => name }),
            get: () => ({ fetch: (request: Request) => admission.fetch(request) }),
        } as unknown as DurableObjectNamespace;
        const env = createEnv({
            LIVEPEER_BRIDGE_ENABLED: 'true',
            MARKET_PROTOCOL: 'v2',
            VIDEO_ENVIRONMENT: 'v2-testnet',
            LIVEPEER_CREATOR_ALLOWLIST: `ticks.testnet, ${creator}`,
            LIVEPEER_CONTROL: namespace,
        });
        admission = new LivepeerControl(admissionState.state, env);

        const available = await handler.fetch(uploadPreflightRequest({ creator_id: creator }), env);
        expect(available.status).toBe(200);
        expect(await available.json()).toEqual({ available: true });

        const other = await handler.fetch(uploadPreflightRequest({ creator_id: 'b'.repeat(64) }), env);
        expect(other.status).toBe(503);
        expect(await other.json()).toEqual({ error: 'admission_closed' });

        // One malformed entry disables the whole list (the wildcard is refused later, at the on-chain job check).
        const closed = await handler.fetch(uploadPreflightRequest({ creator_id: creator }), { ...env, LIVEPEER_CREATOR_ALLOWLIST: `${creator},Not An Account` });
        expect(closed.status).toBe(503);
        expect(await closed.json()).toEqual({ error: 'runtime_not_configured' });
        expect(admissionState.values.size).toBe(0);
    });

    it('checks active capacity without reserving the preflight job', async () => {
        const admissionState = createState();
        let admission!: LivepeerControl;
        const namespace = {
            idFromName: (name: string) => ({ toString: () => name }),
            get: () => ({ fetch: (request: Request) => admission.fetch(request) }),
        } as unknown as DurableObjectNamespace;
        const env = createEnv({
            LIVEPEER_BRIDGE_ENABLED: 'true',
            LIVEPEER_CONTROL: namespace,
        });
        admission = new LivepeerControl(admissionState.state, env);

        const available = await handler.fetch(uploadPreflightRequest(), env);
        expect(available.status).toBe(200);
        expect(await available.json()).toEqual({ available: true });
        expect(admissionState.values.size).toBe(0);

        expect((await admission.fetch(admissionRequest('reserve', {
            jobId: 'job-active',
            generation: 1,
            creator: CREATOR,
            expectedSourceBytes: '1000',
        }))).status).toBe(200);
        const before = structuredClone(admissionState.values.get('admission:v1'));
        const blocked = await handler.fetch(uploadPreflightRequest({ job_id: 'job-next' }), env);

        expect(blocked.status).toBe(409);
        const leaseEnd = (before as { reservations: Record<string, { expiresAtMs: number }> })
            .reservations['job-active:1'].expiresAtMs;
        expect(await blocked.json()).toEqual({ error: 'admission_denied', reason: 'active_upload', retry_at_ms: leaseEnd });
        expect(admissionState.values.get('admission:v1')).toEqual(before);
    });

    it('does not create an admission record above the object ceiling', async () => {
        const admissionState = createState();
        for (let index = 0; index < 256; index += 1) {
            admissionState.values.set(`existing:${String(index).padStart(3, '0')}`, { index });
        }
        const admission = new LivepeerControl(admissionState.state, createEnv());

        const response = await admission.fetch(admissionRequest('reserve', {
            jobId: 'job-at-capacity',
            generation: 1,
            creator: CREATOR,
            expectedSourceBytes: '1000',
        }));

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'durable_object_record_limit' });
        expect(admissionState.values.size).toBe(256);
        expect(admissionState.values.has('admission:v1')).toBe(false);
    });

    it('enforces one active job and two UTC-day attempts per creator', async () => {
        const creator = CREATOR;
        const control = new LivepeerControl(createState().state, createEnv());
        const reserve = (jobId: string) => control.fetch(admissionRequest('reserve', {
            jobId,
            generation: 1,
            creator,
            expectedSourceBytes: '1000',
        }));
        const release = (jobId: string, state = 'ONCHAIN_PUBLISHED') => control.fetch(admissionRequest('mark', {
            jobId,
            generation: 1,
            state,
        }));

        const preflight = async (jobId: string) => (await control.fetch(admissionRequest('preflight', {
            jobId, generation: 1, creator, expectedSourceBytes: '1000',
        }))).json();

        expect((await reserve('job-a')).status).toBe(200);
        const activeLimit = await reserve('job-b');
        expect(activeLimit.status).toBe(409);
        expect(await activeLimit.json()).toEqual({ error: 'admission_denied' });
        expect(await preflight('job-b')).toEqual({
            error: 'admission_denied', reason: 'active_upload', retry_at_ms: expect.any(Number),
        });
        expect((await release('job-a', 'UPLOAD_EXPIRED')).status).toBe(200);
        expect((await release('job-a', 'UPLOAD_EXPIRED')).status).toBe(200);
        expect((await reserve('job-b')).status).toBe(200);
        expect((await release('job-b', 'PROVIDER_FAILED')).status).toBe(200);
        expect((await release('job-b', 'PROVIDER_FAILED')).status).toBe(200);
        const dailyLimit = await reserve('job-c');
        expect(dailyLimit.status).toBe(409);
        expect(await dailyLimit.json()).toEqual({ error: 'admission_denied' });
        const nextUtcDay = new Date();
        nextUtcDay.setUTCHours(24, 0, 0, 0);
        expect(await preflight('job-c')).toEqual({
            error: 'admission_denied', reason: 'daily_limit', retry_at_ms: nextUtcDay.getTime(),
        });
    });

    it('admits two different creators concurrently and rejects a third', async () => {
        let now = 1_785_600_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const creators = [
            CREATOR,
            'soteri.testnet',
            'terenti.testnet',
        ];
        const state = createState();
        const control = new LivepeerControl(state.state, createEnv({
            LIVEPEER_CREATOR_ALLOWLIST: creators.join(','),
        }));
        const reserve = (jobId: string, creator: string) => control.fetch(admissionRequest('reserve', {
            jobId,
            generation: 1,
            creator,
            expectedSourceBytes: '1000',
        }));

        expect((await reserve('job-concurrent-a', creators[0])).status).toBe(200);
        now += 5 * 60 * 1000;
        expect((await reserve('job-concurrent-b', creators[1])).status).toBe(200);
        const third = await reserve('job-concurrent-c', creators[2]);

        expect(third.status).toBe(409);
        expect(await third.json()).toEqual({ error: 'admission_denied' });
        // Capacity is shared, so the creator gets no timing derived from other creators' leases.
        expect(await (await control.fetch(admissionRequest('preflight', {
            jobId: 'job-concurrent-c', generation: 1, creator: creators[2], expectedSourceBytes: '1000',
        }))).json()).toEqual({ error: 'admission_denied', reason: 'capacity' });
        expect(Object.keys((state.values.get('admission:v1') as {
            reservations: Record<string, unknown>;
        }).reservations)).toHaveLength(2);
        expect(state.alarms.at(-1)).toBe(1_785_600_000_000 + 30 * 60 * 1000);
    });

    it('renews a normal lease every five minutes and releases it after thirty', async () => {
        let now = 1_785_600_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const creator = CREATOR;
        const state = createState();
        const control = new LivepeerControl(state.state, createEnv());
        const reserved = await control.fetch(admissionRequest('reserve', {
            jobId: 'job-leased', generation: 1, creator, expectedSourceBytes: '1000',
        }));
        const lease = await reserved.json() as {
            lease_id: string;
            expires_at_ms: string;
            heartbeat_interval_ms: number;
        };
        expect(lease.lease_id).toMatch(/^[0-9a-f-]{36}$/);
        expect(lease.expires_at_ms).toBe(String(now + 30 * 60 * 1000));
        expect(lease.heartbeat_interval_ms).toBe(5 * 60 * 1000);

        now += 5 * 60 * 1000;
        const wrongLease = await control.fetch(admissionRequest('heartbeat', {
            jobId: 'job-leased', generation: 1,
            leaseId: '00000000-0000-4000-8000-000000000099',
        }));
        expect(wrongLease.status).toBe(409);
        const heartbeat = await control.fetch(admissionRequest('heartbeat', {
            jobId: 'job-leased', generation: 1, leaseId: lease.lease_id,
        }));
        expect(await heartbeat.json()).toMatchObject({
            lease_id: lease.lease_id,
            expires_at_ms: String(now + 30 * 60 * 1000),
            heartbeat_interval_ms: 5 * 60 * 1000,
        });
        expect(state.values.get('admission:v1')).toMatchObject({
            reservations: {
                'job-leased:1': {
                    state: 'UPLOADING',
                    expiresAtMs: now + 30 * 60 * 1000,
                    lastHeartbeatAtMs: now,
                },
            },
        });

        now += 29 * 60 * 1000;
        await control.alarm();
        expect((state.values.get('admission:v1') as { reservations: object }).reservations)
            .toHaveProperty('job-leased:1');
        now += 60 * 1000;
        await control.alarm();
        expect(state.values.get('admission:v1')).toMatchObject({ reservations: {} });
        expect((await control.fetch(admissionRequest('reserve', {
            jobId: 'job-after-lease', generation: 1, creator, expectedSourceBytes: '1000',
        }))).status).toBe(200);
    });

    it('does not let one allowlisted creator exhaust another creator daily quota', async () => {
        const firstCreator = CREATOR;
        const secondCreator = 'soteri.testnet';
        const control = new LivepeerControl(createState().state, createEnv({
            LIVEPEER_CREATOR_ALLOWLIST: `${firstCreator},${secondCreator}`,
        }));
        const reserve = (jobId: string, creator: string) => control.fetch(admissionRequest('reserve', {
            jobId,
            generation: 1,
            creator,
            expectedSourceBytes: '1000',
        }));
        const release = (jobId: string) => control.fetch(admissionRequest('mark', {
            jobId,
            generation: 1,
            state: 'ONCHAIN_PUBLISHED',
        }));

        expect((await reserve('job-first-a', firstCreator)).status).toBe(200);
        expect((await release('job-first-a')).status).toBe(200);
        expect((await reserve('job-first-b', firstCreator)).status).toBe(200);
        expect((await release('job-first-b')).status).toBe(200);

        const available = await control.fetch(admissionRequest('preflight', {
            jobId: 'job-second-a',
            generation: 1,
            creator: secondCreator,
            expectedSourceBytes: '1000',
        }));
        expect(available.status).toBe(200);
        expect(await available.json()).toEqual({ available: true });
        expect((await reserve('job-second-a', secondCreator)).status).toBe(200);
    });

    it('reopens AUTO_CLOSED only with operator auth, matching closure evidence and idempotency', async () => {
        const now = 1_785_589_310_000;
        vi.spyOn(Date, 'now').mockReturnValue(now);
        const creator = CREATOR;
        const admissionState = createState();
        let admission!: LivepeerControl;
        const admissionFetch = vi.fn((request: Request) => admission.fetch(request));
        const namespace = {
            idFromName: (name: string) => ({ toString: () => name }),
            get: () => ({ fetch: admissionFetch }),
        } as unknown as DurableObjectNamespace;
        const env = createEnv({
            LIVEPEER_BRIDGE_ENABLED: 'true',
            LIVEPEER_PAID_MEDIA_OPERATOR_ID: OPERATOR_ID,
            LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN: OPERATOR_TOKEN,
            LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN_PREVIOUS: OPERATOR_TOKEN_PREVIOUS,
            LIVEPEER_CONTROL: namespace,
        });
        admission = new LivepeerControl(admissionState.state, env);
        expect((await admission.fetch(admissionRequest('reserve', {
            jobId: 'job-reopen', generation: 1, creator, expectedSourceBytes: '1000',
        }))).status).toBe(200);
        expect((await admission.fetch(admissionRequest('mark', {
            jobId: 'job-reopen', generation: 1, state: 'CREATE_AMBIGUOUS',
        }))).status).toBe(200);
        expect((await admission.fetch(admissionRequest('mark', {
            jobId: 'job-reopen', generation: 1, state: 'AUTO_CLOSED',
        }))).status).toBe(200);
        const closure = (admissionState.values.get('admission:v1') as {
            closure: { code: string; observedAtMs: number };
        }).closure;
        const body = {
            idempotency_key: 'reopen-incident-001',
            network: 'testnet',
            contract_id: CONTRACT_ID,
            closure_code: closure.code,
            closure_observed_at_ms: String(closure.observedAtMs),
            incident_id: 'incident-001',
            evidence_sha256: 'a'.repeat(64),
            resolution_code: 'TUS_TERMINATION_CONFIRMED',
            job_id: 'job-reopen',
            generation: 1,
        };
        const request = (requestBody: Record<string, unknown>, token?: string) => new Request(
            'https://bridge.youtick.net/v1/operations/admission-reopen',
            {
                method: 'POST',
                headers: token ? { Authorization: `Bearer ${token}` } : undefined,
                body: JSON.stringify(requestBody),
            },
        );

        const unauthorized = await handler.fetch(request(body), env);
        expect(unauthorized.status).toBe(403);
        expect(await unauthorized.json()).toEqual({ error: 'operator_unauthorized' });

        const stale = await handler.fetch(request({
            ...body,
            closure_observed_at_ms: String(closure.observedAtMs - 1),
        }, OPERATOR_TOKEN), env);
        expect(stale.status).toBe(403);
        expect(await stale.json()).toEqual({ error: 'admission_reopen_denied' });

        const reopened = await handler.fetch(request(body, OPERATOR_TOKEN_PREVIOUS), env);
        expect(reopened.status).toBe(201);
        expect(await reopened.json()).toEqual({ accepted: true, reopened: true, replayed: false });
        expect(admissionState.values.get('admission:v1')).toMatchObject({
            status: 'OPEN',
            reservations: {},
        });
        expect(admissionState.values.get('admission:reopen:reopen-incident-001')).toMatchObject({
            schema: 'youtick.livepeer-admission-reopen.v1',
            operatorId: OPERATOR_ID,
            incidentId: 'incident-001',
            evidenceSha256: 'a'.repeat(64),
        });
        expect(admissionState.alarms.at(-1)).toBe(now + 90 * 24 * 60 * 60 * 1000);

        const replay = await handler.fetch(request(body, OPERATOR_TOKEN), env);
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual({ accepted: true, reopened: true, replayed: true });
        const conflict = await handler.fetch(request({
            ...body,
            evidence_sha256: 'b'.repeat(64),
        }, OPERATOR_TOKEN), env);
        expect(conflict.status).toBe(409);
        expect(await conflict.json()).toEqual({ error: 'admission_reopen_conflict' });

        vi.spyOn(Date, 'now').mockReturnValue(now + 90 * 24 * 60 * 60 * 1000);
        await admission.alarm();
        expect(admissionState.values.has('admission:reopen:reopen-incident-001')).toBe(false);
        expect(admissionState.values.has('admission:v1')).toBe(true);
    });

    it('exposes read-only admission status only to the operator', async () => {
        const admissionState = createState();
        const now = Date.now();
        admissionState.values.set('admission:v1', {
            schema: 'youtick.livepeer-admission.v2',
            status: 'AUTO_CLOSED',
            reservations: {
                'job-status:1': {
                    creator: 'creator.testnet',
                    expectedSourceBytes: '1000',
                    estimatedProviderCostUsdMicros: '100000000',
                    state: 'CREATE_AMBIGUOUS',
                    createdAtMs: now - 1000,
                    ambiguousAtMs: now,
                },
            },
            daily: {
                utcDay: '2026-08-07',
                globalAttempts: 1,
                creatorAttempts: { 'creator.testnet': 1 },
            },
            monthly: { utcMonth: '2026-08', reservedBudgetUsdMicros: '100000000' },
            closure: { code: 'create_ambiguous_timeout', observedAtMs: now },
        });
        let admission!: LivepeerControl;
        const env = createEnv({
            LIVEPEER_BRIDGE_ENABLED: 'true',
            LIVEPEER_PAID_MEDIA_OPERATOR_ID: OPERATOR_ID,
            LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN: OPERATOR_TOKEN,
            LIVEPEER_CONTROL: {
                idFromName: (name: string) => ({ toString: () => name }),
                get: () => ({ fetch: (request: Request) => admission.fetch(request) }),
            } as unknown as DurableObjectNamespace,
        });
        admission = new LivepeerControl(admissionState.state, env);
        const request = (token?: string) => new Request(
            'https://bridge.youtick.net/v1/operations/admission-status',
            { headers: token ? { Authorization: `Bearer ${token}` } : undefined },
        );

        const unauthorized = await handler.fetch(request(), env);
        expect(unauthorized.status).toBe(403);
        expect(await unauthorized.json()).toEqual({ error: 'operator_unauthorized' });

        const response = await handler.fetch(request(OPERATOR_TOKEN), env);
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).toEqual({
            schema: 'youtick.livepeer-admission-status.v1',
            status: 'AUTO_CLOSED',
            limits: {
                globalConcurrency: 2,
                creatorConcurrency: 1,
                creatorDailyAttempts: 2,
                ambiguousTimeoutMs: 15 * 60 * 1000,
                leaseTtlMs: 30 * 60 * 1000,
                leaseHeartbeatMs: 5 * 60 * 1000,
                providerFailureLimit: 2,
                providerFailureWindowMs: 60 * 1000,
            },
            closure: { code: 'create_ambiguous_timeout', observedAtMs: now },
            providerFailures: null,
            reservations: {
                'job-status:1': {
                    creator: 'creator.testnet',
                    expectedSourceBytes: '1000',
                    estimatedProviderCostUsdMicros: '100000000',
                    state: 'CREATE_AMBIGUOUS',
                    createdAtMs: now - 1000,
                    ambiguousAtMs: now,
                },
            },
            daily: {
                utcDay: '2026-08-07',
                globalAttempts: 1,
                creatorAttempts: { 'creator.testnet': 1 },
            },
            monthly: {
                current: { utcMonth: '2026-08', reservedBudgetUsdMicros: '100000000' },
                configuredBudgetUsdMicros: '1000000000',
                configuredJobReservationUsdMicros: '100000000',
            },
        });
        expect(JSON.stringify(body)).not.toContain(OPERATOR_TOKEN);
    });

    it('keeps operator-outbox status read-only while runtime flags are disabled', async () => {
        const operatorState = createState();
        const now = Date.now();
        operatorState.values.set('outbox:archive-status-1', {
            schema: 'youtick.livepeer-operator-outbox.v1',
            state: 'CONFIRMED',
            method: 'finalize_livepeer_publication',
            idempotencyKey: 'archive-status-1',
            payloadSha256: 'a'.repeat(64),
            createdAtMs: now - 2_000,
            txHash: 'sensitive-test-transaction',
            confirmedAtMs: now - 1_000,
            archive: {
                status: 'PENDING',
                attempts: 0,
                createdAtMs: now - 1_000,
                nextAttemptAtMs: now - 1_000,
            },
        });
        let control!: LivepeerControl;
        const env = createEnv({
            LIVEPEER_BRIDGE_ENABLED: 'false',
            OPERATOR_OUTBOX_ARCHIVE_ENABLED: 'false',
            LIVEPEER_PAID_MEDIA_OPERATOR_ID: OPERATOR_ID,
            LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN: OPERATOR_TOKEN,
            NEAR_OPERATOR_ACCOUNT_ID: OPERATOR_ID,
            NEAR_OPERATOR_PRIVATE_KEY: OPERATOR_PRIVATE_KEY,
            NEAR_OPERATOR_KEY_EPOCH: '1',
            LIVEPEER_CONTROL: {
                idFromName: (name: string) => ({ toString: () => name }),
                get: () => ({ fetch: (request: Request) => control.fetch(request) }),
            } as unknown as DurableObjectNamespace,
        });
        control = new LivepeerControl(operatorState.state, env);
        const request = (token?: string) => new Request(
            'https://bridge.youtick.net/v1/operations/operator-outbox-status',
            { headers: token ? { Authorization: `Bearer ${token}` } : undefined },
        );
        const before = structuredClone([...operatorState.values]);

        delete env.LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN;
        const unconfigured = await handler.fetch(request(OPERATOR_TOKEN), env);
        expect(unconfigured.status).toBe(503);
        expect(await unconfigured.json()).toEqual({ error: 'runtime_not_configured' });
        env.LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN = OPERATOR_TOKEN;

        const unauthorized = await handler.fetch(request(), env);
        expect(unauthorized.status).toBe(403);
        expect(await unauthorized.json()).toEqual({ error: 'operator_unauthorized' });

        const response = await handler.fetch(request(OPERATOR_TOKEN), env);
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).toEqual({
            schema: 'youtick.livepeer-operator-outbox-status.v1',
            totalRecords: 1,
            invalidRecords: 0,
            confirmedRecords: 1,
            pendingRecords: 1,
            retryRecords: 0,
            committedRecords: 0,
            uncommittedRecords: 1,
            eligibleRecords: 1,
            scanActive: false,
        });
        expect([...operatorState.values]).toEqual(before);
        expect(operatorState.alarms).toEqual([]);
        expect(JSON.stringify(body)).not.toContain(OPERATOR_TOKEN);
        expect(JSON.stringify(body)).not.toContain(env.NEAR_OPERATOR_PRIVATE_KEY);
        expect(JSON.stringify(body)).not.toContain('sensitive-test-transaction');
    });

    it.each(['v2'])('counts operator records of both method generations as valid (MARKET_PROTOCOL=%s)', async (protocol) => {
        const operatorState = createState();
        const now = Date.now();
        const methods = ['finalize_livepeer_publication', 'suspend_livepeer_sales', 'finalize_publication', 'suspend_sales'];
        for (const [index, method] of methods.entries()) {
            operatorState.values.set(`outbox:generation-${index}`, {
                schema: 'youtick.livepeer-operator-outbox.v1',
                state: index % 2 ? 'PENDING' : 'CONFIRMED',
                method,
                idempotencyKey: `generation-${index}`,
                payloadSha256: 'a'.repeat(64),
                createdAtMs: now - 2_000,
                ...(index % 2 ? {} : {
                    confirmedAtMs: now - 1_000,
                    archive: { status: 'COMMITTED', attempts: 1, createdAtMs: now - 1_000, nextAttemptAtMs: now - 1_000 },
                }),
            });
        }
        for (const [method, idempotencyKey] of [
            ['mark_watched', 'a'.repeat(64) + ':mark-watched'],
            ['release_expired', 'release:' + 'b'.repeat(64)],
            ['mark_watched', 'bad:mark-watched'],
            ['release_expired', 'release:bad'],
        ]) {
            operatorState.values.set('outbox:' + idempotencyKey, {
                schema: 'youtick.livepeer-operator-outbox.v1', state: 'BROADCAST', method,
                idempotencyKey, payloadSha256: 'c'.repeat(64), createdAtMs: now,
            });
        }
        operatorState.values.set('outbox:unknown-method', {
            schema: 'youtick.livepeer-operator-outbox.v1',
            state: 'PENDING',
            method: 'withdraw',
            idempotencyKey: 'unknown-method',
            payloadSha256: 'a'.repeat(64),
            createdAtMs: now - 2_000,
        });
        let control!: LivepeerControl;
        const env = createEnv({
            MARKET_PROTOCOL: protocol,
            LIVEPEER_BRIDGE_ENABLED: 'false',
            OPERATOR_OUTBOX_ARCHIVE_ENABLED: 'false',
            LIVEPEER_PAID_MEDIA_OPERATOR_ID: OPERATOR_ID,
            LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN: OPERATOR_TOKEN,
            NEAR_OPERATOR_ACCOUNT_ID: OPERATOR_ID,
            NEAR_OPERATOR_PRIVATE_KEY: OPERATOR_PRIVATE_KEY,
            NEAR_OPERATOR_KEY_EPOCH: '1',
            LIVEPEER_CONTROL: {
                idFromName: (name: string) => ({ toString: () => name }),
                get: () => ({ fetch: (request: Request) => control.fetch(request) }),
            } as unknown as DurableObjectNamespace,
        });
        control = new LivepeerControl(operatorState.state, env);

        const response = await handler.fetch(new Request(
            'https://bridge.youtick.net/v1/operations/operator-outbox-status',
            { headers: { Authorization: `Bearer ${OPERATOR_TOKEN}` } },
        ), env);

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            totalRecords: 9,
            invalidRecords: 3,
            confirmedRecords: 2,
            committedRecords: 2,
        });
    });

    it('does not archive a preexisting operator record without an explicit scan marker', async () => {
        const operatorState = createState();
        const now = Date.now();
        const record = {
            schema: 'youtick.livepeer-operator-outbox.v1',
            state: 'CONFIRMED',
            method: 'finalize_livepeer_publication',
            idempotencyKey: 'archive-marker-required-1',
            payloadSha256: 'a'.repeat(64),
            createdAtMs: now - 2_000,
            confirmedAtMs: now - 1_000,
            archive: {
                status: 'PENDING',
                attempts: 0,
                createdAtMs: now - 1_000,
                nextAttemptAtMs: now - 1_000,
            },
        };
        operatorState.values.set(`outbox:${record.idempotencyKey}`, record);
        let d1Calls = 0;
        const control = new LivepeerControl(operatorState.state, createEnv({
            OPERATOR_OUTBOX_ARCHIVE_ENABLED: 'true',
            MARKET_READ_MODEL: {
                prepare: () => {
                    d1Calls += 1;
                    throw new Error('unexpected_d1_access');
                },
            } as unknown as D1Database,
        }));

        await control.alarm();

        expect(operatorState.values.get(`outbox:${record.idempotencyKey}`)).toEqual(record);
        expect(operatorState.values.has('operator:archive-scan:v1')).toBe(false);
        expect(operatorState.alarms).toEqual([]);
        expect(d1Calls).toBe(0);
    });

    it('starts an operator-outbox archive scan only for exactly one eligible record', async () => {
        const operatorState = createState();
        const now = Date.now();
        const record = (idempotencyKey: string) => ({
            schema: 'youtick.livepeer-operator-outbox.v1',
            state: 'CONFIRMED',
            method: 'finalize_livepeer_publication',
            idempotencyKey,
            payloadSha256: 'a'.repeat(64),
            createdAtMs: now - 2_000,
            confirmedAtMs: now - 1_000,
            archive: {
                status: 'PENDING',
                attempts: 0,
                createdAtMs: now - 1_000,
                nextAttemptAtMs: now - 1_000,
            },
        });
        let d1Calls = 0;
        let control!: LivepeerControl;
        const env = createEnv({
            LIVEPEER_BRIDGE_ENABLED: 'false',
            OPERATOR_OUTBOX_ARCHIVE_ENABLED: 'false',
            LIVEPEER_PAID_MEDIA_OPERATOR_ID: OPERATOR_ID,
            LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN: OPERATOR_TOKEN,
            NEAR_OPERATOR_ACCOUNT_ID: OPERATOR_ID,
            NEAR_OPERATOR_PRIVATE_KEY: OPERATOR_PRIVATE_KEY,
            NEAR_OPERATOR_KEY_EPOCH: '1',
            MARKET_READ_MODEL: {
                prepare: () => {
                    d1Calls += 1;
                    throw new Error('unexpected_d1_access');
                },
            } as unknown as D1Database,
            LIVEPEER_CONTROL: {
                idFromName: (name: string) => ({ toString: () => name }),
                get: () => ({ fetch: (request: Request) => control.fetch(request) }),
            } as unknown as DurableObjectNamespace,
        });
        control = new LivepeerControl(operatorState.state, env);
        const request = () => new Request(
            'https://bridge.youtick.net/v1/operations/operator-outbox-archive-scan',
            { method: 'POST', headers: { Authorization: `Bearer ${OPERATOR_TOKEN}` } },
        );

        const disabled = await handler.fetch(request(), env);
        expect(disabled.status).toBe(503);
        expect(await disabled.json()).toEqual({ error: 'runtime_not_configured' });
        expect(operatorState.alarms).toEqual([]);

        env.OPERATOR_OUTBOX_ARCHIVE_ENABLED = 'true';
        const empty = await handler.fetch(request(), env);
        expect(empty.status).toBe(409);
        expect(await empty.json()).toEqual({ error: 'operator_archive_eligible_count_invalid' });
        expect(operatorState.alarms).toEqual([]);

        operatorState.values.set('outbox:archive-scan-1', record('archive-scan-1'));
        operatorState.values.set('outbox:archive-scan-2', record('archive-scan-2'));
        const ambiguous = await handler.fetch(request(), env);
        expect(ambiguous.status).toBe(409);
        expect(await ambiguous.json()).toEqual({ error: 'operator_archive_eligible_count_invalid' });
        expect(operatorState.alarms).toEqual([]);

        operatorState.values.delete('outbox:archive-scan-2');
        const accepted = await handler.fetch(request(), env);
        expect(accepted.status).toBe(202);
        expect(await accepted.json()).toEqual({ accepted: true, eligibleRecords: 1 });
        expect(operatorState.values.get('operator:archive-scan:v1')).toEqual({});
        expect(operatorState.alarms).toHaveLength(1);
        expect(d1Calls).toBe(0);

        const duplicate = await handler.fetch(request(), env);
        expect(duplicate.status).toBe(409);
        expect(await duplicate.json()).toEqual({ error: 'operator_archive_scan_active' });
        expect(operatorState.alarms).toHaveLength(1);
        expect(d1Calls).toBe(0);

        await control.alarm();
        expect(d1Calls).toBe(1);
        expect(operatorState.values.get('outbox:archive-scan-1')).toMatchObject({
            archive: { status: 'RETRY', attempts: 1 },
        });
    });
});

describe('closed testnet queue check', () => {
    const request = (token = OPERATOR_TOKEN, method = 'GET') => new Request('https://bridge.test/v1/operations/queue-status', {
        method, headers: { Authorization: `Bearer ${token}` },
    });

    it.each([
        ['testnet', 'previous.testnet', 'false'],
        ['testnet', 'previous.testnet', 'true'],
        ['mainnet', CONTRACT_ID, 'true'],
    ])('ignores a foreign job alarm (%s, %s, enabled=%s)', async (network, contractId, enabled) => {
        const state = createState();
        state.values.set('job:v1', { provider: 'stream', network, contractId,
            state: 'ONCHAIN_PUBLISHED', publication: {}, jobId: 'old-job', generation: 1, creator: CREATOR });
        state.values.set('outbox:old-job:suspend-sales', { state: 'PENDING' });
        const before = structuredClone([...state.values]);
        const env = createEnv({ LIVEPEER_BRIDGE_ENABLED: enabled });
        const forward = vi.spyOn(env.LIVEPEER_CONTROL!, 'get');
        await new LivepeerControl(state.state, env).alarm();
        expect(forward).not.toHaveBeenCalled();
        expect([...state.values]).toEqual(before);
        expect(state.alarms).toEqual([]);
    });

    it('reports only safe diagnostics and never enables admission or changes records', async () => {
        const admission = createState();
        const operator = createState();
        const catalog = vi.fn().mockResolvedValue({ jobs: 1, unpublished: 0 });
        const bind = vi.fn().mockReturnValue({ first: catalog });
        const env = createEnv({
            MARKET_READ_MODEL: { prepare: () => ({ bind }) } as unknown as D1Database,
            VIDEO_ENVIRONMENT: 'v2-testnet', NEAR_OPERATOR_KEY_EPOCH: '2', NEAR_OPERATOR_ACCOUNT_ID: OPERATOR_ID,
            NEAR_OPERATOR_PRIVATE_KEY: OPERATOR_PRIVATE_KEY, LIVEPEER_PAID_MEDIA_OPERATOR_ID: OPERATOR_ID,
            LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN: OPERATOR_TOKEN,
            LIVEPEER_CONTROL: {
                idFromName: (name: string) => name,
                get: (name: string) => new LivepeerControl(name.startsWith('operator:') ? operator.state : admission.state, env),
            } as unknown as DurableObjectNamespace,
        });
        expect((await handler.fetch(request('wrong'), env)).status).toBe(403);
        expect((await handler.fetch(request(), env)).status).toBe(503);
        const record = { schema: 'youtick.livepeer-admission.v2', status: 'OPEN', reservations: {} };
        admission.values.set('admission:v1', record);
        const empty = await handler.fetch(request(), env);
        expect(empty.headers.get('cache-control')).toBe('no-store');
        expect(await empty.json()).toEqual({ market: CONTRACT_ID, epoch: '2', unpublished: 0, activeUploads: 0, unconfirmed: 0, invalid: 0 });
        expect(bind).toHaveBeenCalledWith('testnet', CONTRACT_ID);
        catalog.mockResolvedValueOnce({ jobs: 2, unpublished: 1 });
        expect(await (await handler.fetch(request(), env)).json()).toMatchObject({ unpublished: 1 });
        catalog.mockRejectedValueOnce(new Error('D1 unavailable'));
        expect((await handler.fetch(request(), env)).status).toBe(503);
        admission.values.set('admission:v1', { ...record, reservations: { privateJob: { creator: CREATOR } } });
        operator.values.set('outbox:privateJob', { unexpected: true });
        expect(await (await handler.fetch(request(), env)).json()).toEqual({
            market: CONTRACT_ID, epoch: '2', unpublished: 0, activeUploads: 1, unconfirmed: 1, invalid: 1,
            inspections: ['INVALID'],
        });
        expect((await handler.fetch(new Request('https://bridge.test/v1/operations/admission-status'), env)).status).toBe(503);
        expect((await handler.fetch(request(OPERATOR_TOKEN, 'POST'), env)).ok).toBe(false);
        for (const override of [{ NEAR_NETWORK: 'mainnet' }, { VIDEO_ENVIRONMENT: 'preview' }, { LIVEPEER_BRIDGE_ENABLED: 'true' }]) {
            expect((await handler.fetch(request(), { ...env, ...override })).ok).toBe(false);
        }
        operator.values.clear();
        const ticketArgs = JSON.stringify({ ticket_id: 'a'.repeat(64) });
        const publicationArgs = JSON.stringify({ submission: { generation: 1, job_id: 'privateJob' } });
        for (const [index, method] of ['mark_watched', 'finalize_publication', 'suspend_sales', 'release_expired'].entries()) {
            const idempotencyKey = ['a'.repeat(64) + ':mark-watched', 'privateJob:1:finalize',
                'privateJob:suspend-sales', 'release:' + 'c'.repeat(64)][index];
            operator.values.set('outbox:' + idempotencyKey, {
                schema: 'youtick.livepeer-operator-outbox.v1', method, idempotencyKey,
                state: index === 3 ? 'PENDING' : 'BROADCAST', createdAtMs: Date.now(),
                txHash: index === 3 ? undefined : String(index + 1).repeat(44),
                payloadSha256: await sha256Hex(index === 0 ? ticketArgs : publicationArgs), signedTxBase64: 'private-signed-bytes',
            });
        }
        const before = structuredClone([...operator.values]);
        const rpc = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
            const { params } = JSON.parse(String(init?.body));
            if (params.tx_hash.startsWith('3')) throw new Error('private-error');
            const watched = params.tx_hash.startsWith('1');
            const method = watched ? 'mark_watched' : 'finalize_publication';
            return Response.json({ result: {
                final_execution_status: 'FINAL',
                transaction: { hash: params.tx_hash, signer_id: OPERATOR_ID, receiver_id: CONTRACT_ID,
                    actions: [{ FunctionCall: { method_name: method, args: btoa(watched ? ticketArgs : publicationArgs), deposit: '0' } }] },
                status: watched ? { SuccessValue: '' } : { Failure: { error: 'private-error' } },
            } });
        });
        expect(await (await handler.fetch(request(), env)).json()).toEqual({
            market: CONTRACT_ID, epoch: '2', unpublished: 0, activeUploads: 1, unconfirmed: 4, invalid: 0,
            inspections: ['mark_watched BROADCAST SUCCESS', 'finalize_publication BROADCAST FAILURE',
                'suspend_sales BROADCAST UNKNOWN', 'release_expired PENDING NO_HASH'],
        });
        expect(rpc).toHaveBeenCalledTimes(3);
        for (const [, init] of rpc.mock.calls) {
            expect(JSON.parse(String(init?.body))).toMatchObject({
                method: 'tx', params: { sender_account_id: OPERATOR_ID, wait_until: 'FINAL' },
            });
        }
        rpc.mockResolvedValueOnce(Response.json({ result: { final_execution_status: 'EXECUTED_OPTIMISTIC' } }))
            .mockResolvedValueOnce(Response.json({ result: { final_execution_status: 'FINAL', transaction: { hash: 'wrong' } } }));
        expect(await (await handler.fetch(request(), env)).json()).toMatchObject({
            unconfirmed: 4, invalid: 0, inspections: ['mark_watched BROADCAST UNKNOWN',
                'finalize_publication BROADCAST MISMATCH', 'suspend_sales BROADCAST UNKNOWN', 'release_expired PENDING NO_HASH'],
        });
        expect([...operator.values]).toEqual(before);
        rpc.mockRestore();
        expect(admission.alarms).toEqual([]);
        expect(operator.alarms).toEqual([]);
    });
});

describe('closed testnet operator reconciliation', () => {
    const market = 'v2-market-261215.youtick-dev-v3.testnet';
    const signer = 'v2-bridge-261215.youtick-dev-v3.testnet';
    const oldMarket = 'v2-market-261007.youtick-dev-v3.testnet';
    const receipt = 'operator:reconciliation:50030009519';
    const ticket = 'a'.repeat(64);
    const request = (digest?: string, token = OPERATOR_TOKEN) => new Request('https://bridge.test/v1/operations/operator-reconciliation', {
        method: digest === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token,
            ...(digest === undefined ? {} : { 'If-Match': '"' + digest + '"' }) },
    });

    async function setup() {
        const operator = createState();
        const env = createEnv({
            VIDEO_ENVIRONMENT: 'v2-testnet', MARKET_CONTRACT_ID: market, NEAR_OPERATOR_ACCOUNT_ID: signer,
            NEAR_OPERATOR_KEY_EPOCH: '2', NEAR_OPERATOR_PRIVATE_KEY: OPERATOR_PRIVATE_KEY,
            LIVEPEER_PAID_MEDIA_OPERATOR_ID: OPERATOR_ID, LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN: OPERATOR_TOKEN,
            LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN_PREVIOUS: OPERATOR_TOKEN_PREVIOUS,
            LIVEPEER_NEW_UPLOADS_ENABLED: 'false', LIVEPEER_PROVIDER_MUTATIONS_ENABLED: 'false',
            LIVEPEER_OPERATOR_MUTATIONS_ENABLED: 'false', LIVEPEER_PLAYBACK_ISSUANCE_ENABLED: 'false',
            LIVEPEER_PLAYBACK_V3_ENABLED: 'false', MARKET_V2_RELEASE_ENABLED: 'false',
            OPERATOR_OUTBOX_ARCHIVE_ENABLED: 'false',
            LIVEPEER_CONTROL: { idFromName: (name: string) => name, get: () => control } as unknown as DurableObjectNamespace,
        });
        const control = new LivepeerControl(operator.state, env);
        const txs = new Map();
        for (const [i, id] of [ticket, 'private1', 'private2', 'private3'].entries()) {
            const method = i === 0 ? 'mark_watched' : 'suspend_sales';
            const args = JSON.stringify(i === 0 ? { ticket_id: id } : { publication_id: id });
            const idempotencyKey = id + (i === 0 ? ':mark-watched' : ':suspend-sales');
            const hash = String(i + 1).repeat(43);
            operator.values.set('outbox:' + idempotencyKey, { schema: 'youtick.livepeer-operator-outbox.v1',
                state: 'BROADCAST', method, idempotencyKey, payloadSha256: await sha256Hex(args),
                txHash: hash, createdAtMs: Date.parse('2026-12-16T12:00:00Z'), signedTxBase64: 'private-original' });
            txs.set(hash, { final_execution_status: 'FINAL', status: i === 0 ? { SuccessValue: 'dHJ1ZQ==' }
                : { Failure: { ActionError: {} } }, transaction: { hash, signer_id: signer, receiver_id: market,
                    actions: [{ FunctionCall: { method_name: method, args: btoa(args), deposit: '0' } }] } });
        }
        operator.values.set('operator:last-nonce', '17');
        const evidence = { unknown: false, active: false, wrongTicket: false, missingOld: false, job: false,
            empty: false, bom: false, badStatus: false, badAvailability: false, badFailure: false };
        const current = { refunded: false, suspended: false };
        const rpc = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
            const { method, params } = JSON.parse(String(init?.body));
            if (method === 'tx' && evidence.badFailure && params.tx_hash.startsWith('2')) {
                return Response.json({ result: { ...txs.get(params.tx_hash), status: { Failure: [] } } });
            }
            if (method === 'tx') return Response.json({ result: evidence.unknown && params.tx_hash.startsWith('2')
                ? undefined : txs.get(params.tx_hash) });
            if (method !== 'query') throw new Error('unexpected send');
            const { publication_id } = JSON.parse(atob(params.args_base64));
            const value = params.method_name === 'get_ticket' ? { ticket_id: evidence.wrongTicket ? 'wrong' : ticket,
                status: evidence.badStatus ? ['watched'] : current.refunded ? 'refunded' : 'watched' }
                : params.method_name === 'get_media_job' ? (evidence.job ? {} : null)
                : params.account_id === oldMarket ? (evidence.missingOld ? null : { publication_id, generation: 1 })
                : current.suspended || evidence.badAvailability ? { publication_id, generation: 1,
                    availability: evidence.badAvailability ? ['SALES_SUSPENDED'] : 'SALES_SUSPENDED' }
                : evidence.active ? { publication_id, availability: 'ACTIVE' } : null;
            return Response.json({ result: { block_hash: '1'.repeat(32),
                result: evidence.empty && value === null ? [] : evidence.bom && value === null ? [239, 187, 191]
                    : [...new TextEncoder().encode(JSON.stringify(value))] } });
        });
        rpc.mockClear();
        return { env, operator, evidence, txs, rpc, current };
    }

    it('previews without writes, preserves all four originals once and issues no transaction', async () => {
        const { env, operator, rpc } = await setup();
        const queue = async () => {
            const response = await handler.fetch(new Request('https://bridge.test/v1/operations/operator-outbox-status',
                { headers: { Authorization: 'Bearer ' + OPERATOR_TOKEN } }), env);
            return response.json();
        };
        expect(await queue()).toMatchObject({ totalRecords: 4, confirmedRecords: 0, invalidRecords: 0 });
        const before = structuredClone([...operator.values]);
        const preview = await handler.fetch(request(), env);
        expect(preview.status).toBe(200);
        const plan = await preview.json<{ digest: string; outcomes: string[] }>();
        expect(plan.digest).toMatch(/^[0-9a-f]{64}$/);
        expect(plan.outcomes).toEqual(['WATCH_CONFIRMED', 'RETIRED_MARKET', 'RETIRED_MARKET', 'RETIRED_MARKET']);
        expect(JSON.stringify(plan)).not.toMatch(/private|a{64}|1{43}/);
        expect([...operator.values]).toEqual(before);
        const apply = await handler.fetch(request(plan.digest), env);
        expect(await apply.json()).toEqual({ status: 'APPLIED', count: 4, digest: plan.digest });
        expect(operator.values.size).toBe(2);
        expect(operator.values.get('operator:last-nonce')).toBe('17');
        expect(operator.values.get(receipt)).toMatchObject({ records: before.slice(0, 4), digest: plan.digest });
        expect(await queue()).toMatchObject({ totalRecords: 0, confirmedRecords: 0, invalidRecords: 0 });
        expect(await (await handler.fetch(request(), env)).json()).toEqual({ status: 'APPLIED', count: 4, digest: plan.digest });
        expect((await handler.fetch(request(plan.digest), env)).ok).toBe(false);
        expect(operator.values.size).toBe(2);
        for (const [, init] of rpc.mock.calls) expect(['tx', 'query']).toContain(JSON.parse(String(init?.body)).method);
    });

    it('uses the archive only for historical suspension receipts and rechecks them before applying', async () => {
        const { env, operator, rpc, txs } = await setup();
        const archive = 'https://archival-rpc.testnet.fastnear.com';
        const backend = rpc.getMockImplementation()!;
        const archived: string[] = [];
        rpc.mockImplementation(async (url, init) => {
            const { method, params } = JSON.parse(String(init?.body));
            if (method === 'tx' && params.tx_hash !== '1'.repeat(43)) {
                if (url !== archive) return new Response(null, { status: 408 });
                archived.push(params.tx_hash);
            }
            return backend(url, init);
        });
        const plan = await (await handler.fetch(request(), env)).json<{ status: string; digest: string }>();
        expect(plan.status).toBe('READY');
        expect(archived).toHaveLength(3);
        const before = structuredClone([...operator.values]);
        txs.get(archived[0]).transaction.receiver_id = oldMarket;
        expect((await handler.fetch(request(plan.digest), env)).status).toBe(409);
        expect(archived).toHaveLength(6);
        expect([...operator.values]).toEqual(before);
        for (const [url, init] of rpc.mock.calls) {
            const { method, params } = JSON.parse(String(init?.body));
            if (url === archive) {
                expect(method).toBe('tx');
                expect(init?.redirect).toBe('error');
                expect(params).toEqual({ tx_hash: expect.stringMatching(/^[234]{43}$/), sender_account_id: signer, wait_until: 'FINAL' });
                expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
            } else {
                expect(url).toBe(env.NEAR_RPC_URL);
            }
        }
    });

    it('blocks unknown or conflicting evidence, stale approval and changing records without partial writes', async () => {
        const { env, operator, evidence, txs } = await setup();
        const before = structuredClone([...operator.values]);
        const { digest } = await (await handler.fetch(request(), env)).json<{ digest: string }>();
        for (const flag of Object.keys(evidence) as (keyof typeof evidence)[]) {
            evidence[flag] = true;
            expect((await handler.fetch(request(digest), env)).ok).toBe(false);
            await expect((await handler.fetch(request(), env)).json()).resolves.not.toHaveProperty('digest');
            evidence[flag] = false;
        }
        expect((await handler.fetch(request('0'.repeat(64)), env)).ok).toBe(false);
        txs.get('2'.repeat(43)).transaction.receiver_id = oldMarket;
        expect((await handler.fetch(request(digest), env)).ok).toBe(false);
        expect([...operator.values]).toEqual(before);
        txs.get('2'.repeat(43)).transaction.receiver_id = market;
        operator.values.set('outbox:other', {});
        expect((await handler.fetch(request(digest), env)).ok).toBe(false);
        expect(operator.values.has(receipt)).toBe(false);
    });

    it('binds the current state to approval and checks the snapshot again inside the write transaction', async () => {
        const { env, operator, current } = await setup();
        const first = await (await handler.fetch(request(), env)).json<{ digest: string }>();
        current.refunded = current.suspended = true;
        const second = await (await handler.fetch(request(), env)).json<{ digest: string; outcomes: string[] }>();
        expect(second.outcomes).toEqual(['WATCH_SUPERSEDED', 'SALES_CLOSED', 'SALES_CLOSED', 'SALES_CLOSED']);
        expect((await handler.fetch(request(first.digest), env)).ok).toBe(false);
        const transact = operator.state.storage.transaction.bind(operator.state.storage);
        vi.spyOn(operator.state.storage, 'transaction').mockImplementationOnce(async callback => {
            operator.values.set('outbox:concurrent-change', {});
            return transact(callback);
        });
        expect((await handler.fetch(request(second.digest), env)).ok).toBe(false);
        expect(operator.values.size).toBe(6);
        expect(operator.values.has(receipt)).toBe(false);
    });

    it('requires the current operator, explicit closed flags and the exact incident environment', async () => {
        const { env, operator, rpc } = await setup();
        for (const token of ['wrong', OPERATOR_TOKEN_PREVIOUS]) {
            expect((await handler.fetch(request(undefined, token), env)).ok).toBe(false);
            expect((await handler.fetch(request('a'.repeat(64), token), env)).ok).toBe(false);
        }
        const browser = request('a'.repeat(64));
        browser.headers.set('Origin', ORIGIN);
        expect((await handler.fetch(browser, env)).ok).toBe(false);
        for (const override of [{ NEAR_NETWORK: 'mainnet' }, { MARKET_CONTRACT_ID: oldMarket }, { NEAR_OPERATOR_KEY_EPOCH: '3' },
            { LIVEPEER_BRIDGE_ENABLED: 'true' }, { LIVEPEER_OPERATOR_MUTATIONS_ENABLED: 'true' }, { VIDEO_ENVIRONMENT: 'preview' }]) {
            expect((await handler.fetch(request(), { ...env, ...override })).ok).toBe(false);
        }
        expect((await handler.fetch(request(''), env)).ok).toBe(false);
        expect(rpc).not.toHaveBeenCalled();
        expect(operator.values.size).toBe(5);
    });
});
