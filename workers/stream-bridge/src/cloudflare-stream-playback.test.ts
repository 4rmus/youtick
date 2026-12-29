import { KeyPair } from 'near-api-js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import handler, { StreamControl, type Env } from './index';
import { STREAM_PROFILE_HASH } from './media-provider';
import { canonicalPlaybackV3Message } from './playback-v3';
import { STREAM_TEST_VALUES as V } from './stream-test-fixtures';
import {
    API,
    CONTRACT_ID,
    DELIVERY_HOST,
    ORIGIN,
    controlNamespace,
    createState,
    createStreamKeys,
    rpcValue,
    signedStreamWebhook,
    streamBackend,
    streamEnv,
    streamVideo,
    verifiedClaims,
    type StreamBackend,
    type StreamKeys,
} from './stream-test-harness';

const TICKET_ID = 'a'.repeat(64);
const STUDIO_HASH = '96197f502ab9777df0e1c1360803461c3f7e2809495ad575bfe338bc69f5bf77';
let keys: StreamKeys;
beforeAll(async () => { keys = await createStreamKeys(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function base64(value: Uint8Array): string {
    return btoa(String.fromCharCode(...value));
}

async function v3(options: {
    status?: string;
    hash?: string;
    video?: Record<string, unknown> | null;
    env?: Partial<Env>;
} = {}) {
    const backend: StreamBackend = await streamBackend(keys, options.video === undefined ? {} : { video: options.video });
    const device = KeyPair.fromRandom('ed25519');
    const session = device.getPublicKey().toString();
    const views: string[] = [];
    backend.state.rpc = (body) => {
        views.push(String(body.params.method_name));
        if (body.params.method_name === 'get_ticket') {
            return rpcValue({
                ticket_id: TICKET_ID, publication_id: 'job-001', status: markWatched.mock.calls.length ? 'watched' : options.status ?? 'watched',
                devices: [{ session_public_key: session, expires_at_ms: String(Date.now() + 86_400_000) }],
            });
        }
        if (body.params.method_name === 'get_publication') {
            return rpcValue({
                publication_id: 'job-001', availability: 'ACTIVE', playback_id: V.UID,
                profile_id: 'paid-media-v1', profile_config_sha256: options.hash ?? STREAM_PROFILE_HASH,
            });
        }
        return null;
    };
    vi.stubGlobal('fetch', backend.fetch);
    const markWatched = vi.fn(async (_request: Request) => Response.json({ accepted: true, watched: true }));
    const env = streamEnv(keys, {
        CF_VERSION_METADATA: { id: `worker-version-stream-${Math.random()}`, tag: 'test', timestamp: '2026-10-22T00:00:00.000Z' },
        STREAM_CONTROL: controlNamespace({ operator: markWatched }).namespace,
        ...options.env,
    });
    const request = {
        network: 'testnet', contract_id: CONTRACT_ID, ticket_id: TICKET_ID, session_public_key: session,
        origin: ORIGIN, device_nonce: '0123456789abcdef0123456789abcdef', expires_at_ms: String(Date.now() + 60_000),
    };
    const call = (nonce = request.device_nonce) => {
        const fresh = { ...request, device_nonce: nonce };
        const signature = base64(device.sign(new TextEncoder().encode(canonicalPlaybackV3Message(fresh))).signature);
        return handler.fetch(new Request('https://bridge.test/v3/playback-tokens', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
            body: JSON.stringify({ request: fresh, signature }),
        }), env);
    };
    return { call, markWatched, backend, views, env, session };
}

describe('/v3/playback-tokens on a Stream publication', () => {
    it('signs an RS256 path token with the unchanged 180 s TTL and keeps schema v3', async () => {
        const now = Math.floor(Date.now() / 1000) * 1000;
        const run = await v3();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        const response = await run.call();
        expect(response.status).toBe(200);
        const body = await response.json() as Record<string, string>;
        expect(Object.keys(body)).toEqual(['schema', 'playback_id', 'token', 'expires_at_ms', 'hls_url', 'provider']);
        expect(body).toMatchObject({
            schema: 'youtick.livepeer-playback-token.v3',
            playback_id: V.UID,
            expires_at_ms: String((now / 1000 + 180) * 1000),
            provider: 'cloudflare-stream',
        });
        const hls = new URL(body.hls_url);
        expect(hls.hostname).toBe(DELIVERY_HOST);
        expect(hls.pathname).toBe(`/${body.token}/manifest/video.m3u8`);
        vi.restoreAllMocks();
        const claims = await verifiedClaims(keys, body.token);
        expect(claims).toEqual({ sub: V.UID, kid: 'feedfacefeedfacefeedfacefeedface', exp: now / 1000 + 180, nbf: now / 1000 - 60 });
        // One provider policy read (GET /stream/{uid}); no Studio host.
        expect(run.backend.calls.filter((call) => call.url === `${API}/${V.UID}`)).toHaveLength(1);
        expect(run.backend.calls.some((call) => call.url.includes('livepeer'))).toBe(false);
    });

    it('recovers a rate-limited first play through the operator and rechecks the ticket before issuing access', async () => {
        const { backend, call, env, session } = await v3();
        const control = new StreamControl(createState().state, env);
        env.STREAM_CONTROL = controlNamespace({ operator: request => control.fetch(request) }).namespace;
        const original = backend.state.rpc!;
        const sends: string[] = [];
        let status = 'purchased';
        const hits: number[] = [];
        backend.state.rpc = body => {
            if (body.method === 'send_tx') sends.push(String(body.params.signed_tx_base64));
            const now = Date.now();
            hits.push(now);
            // A synthetic per-second limit shared by the final reads and the transaction.
            if (hits.filter(at => now - at < 1000).length > 4) return new Response(null, { status: 429 });
            if (body.method === 'tx') return Response.json({ error: { cause: { name: 'UNKNOWN_TRANSACTION' } } });
            if (body.method === 'send_tx') {
                status = 'watched';
                return Response.json({ result: { status: { SuccessValue: '' } } });
            }
            if (body.params.request_type === 'view_access_key') {
                return Response.json({ result: { nonce: 5, block_hash: '1'.repeat(32), permission: { FunctionCall: {
                    allowance: '5000000', receiver_id: CONTRACT_ID,
                    method_names: ['finalize_publication', 'suspend_sales', 'mark_watched', 'release_expired'],
                } } } });
            }
            if (body.params.method_name === 'get_ticket') return rpcValue({
                ticket_id: TICKET_ID, publication_id: 'job-001', status, device_epoch: 0,
                devices: [{ session_public_key: session, expires_at_ms: String(Date.now() + 86_400_000) }],
            });
            return original(body);
        };
        const first = await call();
        expect(first.status).toBe(503);
        expect(await first.json()).toEqual({ error: 'playback_pending' });
        expect(sends).toHaveLength(1);
        await new Promise(resolve => setTimeout(resolve, 1200));
        const retry = await call('b'.repeat(32));
        expect(retry.status).toBe(200);
        expect(status).toBe('watched');
        expect(sends.length).toBe(2);
        expect(new Set(sends).size).toBe(1);
        status = 'voided';
        expect((await call('c'.repeat(32))).status).toBe(403);
        expect(sends.length).toBe(2);
    }, 15_000);

    it('refuses a removed device on the secondary lane before sending the first watch', async () => {
        const { backend, call, env, session } = await v3();
        // The ticket ends in a (10 mod 3 = 1).
        env.NEAR_OPERATOR_PRIVATE_KEY += ',' + [0, 1].map(() => KeyPair.fromRandom('ed25519')).join(',');
        const control = new StreamControl(createState().state, env);
        let removed = false, sends = 0;
        env.STREAM_CONTROL = controlNamespace({ operator: request => {
            removed = true;
            return control.fetch(request);
        } }).namespace;
        const original = backend.state.rpc!;
        backend.state.rpc = body => {
            if (body.params.method_name === 'get_ticket') return rpcValue({
                ticket_id: TICKET_ID, publication_id: 'job-001', status: sends ? 'watched' : 'purchased',
                device_epoch: removed ? 1 : 0, devices: removed ? [] : [
                    { session_public_key: session, expires_at_ms: String(Date.now() + 86_400_000) },
                ],
            });
            if (body.params.request_type === 'view_access_key') return Response.json({ result: {
                nonce: 5, block_hash: '1'.repeat(32), permission: { FunctionCall: {
                    allowance: '5000', receiver_id: CONTRACT_ID, method_names: ['mark_watched'],
                } },
            } });
            if (body.method === 'send_tx') {
                sends++;
                return Response.json({ result: { status: { SuccessValue: '' } } });
            }
            return original(body);
        };
        const response = await call();
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'playback_denied' });
        expect(sends).toBe(0);
    });

    it('finalizes mark_watched before the first Stream token', async () => {
        const run = await v3({ status: 'purchased' });
        const response = await run.call();
        expect(response.status).toBe(200);
        expect(run.markWatched).toHaveBeenCalledOnce();
        const order = run.backend.calls.map((call) => call.url);
        expect(order.indexOf(`${API}/${V.UID}`)).toBeGreaterThan(-1);
    });

    it.each([
        ['unsigned', { requireSignedURLs: false }],
        ['not ready to stream', { readyToStream: false }],
    ])('denies a Stream video that is %s', async (_case, overrides) => {
        const run = await v3({ video: await streamVideo('video-ready.json', overrides) });
        const response = await run.call();
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'playback_denied' });
    });

    it('denies a missing Stream video and maps a Stream outage to 503', async () => {
        const missing = await v3({ video: null });
        expect((await missing.call()).status).toBe(403);
        const outage = await v3();
        const original = outage.backend.fetch;
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => (
            String(input) === `${API}/${V.UID}` ? new Response(null, { status: 503 }) : original(input, init)
        ));
        expect((await outage.call()).status).toBe(503);
    });

    it('reads the Stream video once more after one outage answer, and no more', async () => {
        const run = await v3();
        const original = run.backend.fetch;
        let reads = 0;
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input) === `${API}/${V.UID}` && (reads += 1) === 1) return new Response(null, { status: 503 });
            return original(input, init);
        });
        expect((await run.call()).status).toBe(200);
        expect(reads).toBe(2);

        const down = await v3();
        let downReads = 0;
        const downOriginal = down.backend.fetch;
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => (
            String(input) === `${API}/${V.UID}` ? ((downReads += 1), new Response(null, { status: 503 })) : downOriginal(input, init)
        ));
        expect((await down.call()).status).toBe(503);
        expect(downReads).toBe(2);
    });

    it('reuses the 30-second provider-policy cache across tokens', async () => {
        const run = await v3();
        expect((await run.call()).status).toBe(200);
        expect((await run.call()).status).toBe(200);
        expect(run.backend.calls.filter((call) => call.url === `${API}/${V.UID}`)).toHaveLength(1);
    });

    it('fails closed for a Studio publication on a Stream-only Market V2', async () => {
        const run = await v3({ status: 'purchased', hash: STUDIO_HASH });
        expect((await run.call()).status).toBe(403);
        expect(run.markWatched).not.toHaveBeenCalled();
        expect(run.backend.calls.some(call => call.url.startsWith(API))).toBe(false);
    });
});

describe('/__health with the Stream adapter', () => {
    it('reports ready with only the Stream config on Market V2 and exposes the stream block', async () => {
        const admissionState = createState();
        let admission!: StreamControl;
        const { namespace } = controlNamespace({ admission: { fetch: (request) => admission.fetch(request) } });
        const env = streamEnv(keys, {
            STREAM_CONTROL: namespace,
        });
        admission = new StreamControl(admissionState.state, env);
        const backend = await streamBackend(keys);
        vi.stubGlobal('fetch', backend.fetch);

        // A signed delivery without routing metadata (the webhook canary) is accepted and advances lastWebhookAtMs.
        const canary = await streamVideo('webhook-error-nonvideo.json', { meta: {} });
        const before = Date.now();
        const accepted = await handler.fetch(await signedStreamWebhook(canary), env);
        expect(accepted.status).toBe(202);
        expect(await accepted.json()).toEqual({ accepted: true, ignored: true });
        const forged = await handler.fetch(await signedStreamWebhook(canary, { secret: 'wrong-secret-wrong-secret' }), env);
        expect(forged.status).toBe(403);
        // An authentic delivery whose body does not parse is still accepted and counted.
        const garbled = await signedStreamWebhook(canary);
        const garbledBody = (await garbled.clone().text()).slice(0, -1);
        const time = (garbled.headers.get('Webhook-Signature') || '').split(',')[0].slice(5);
        const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('test-stream-webhook-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        const sig = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${time}.${garbledBody}`))), (b) => b.toString(16).padStart(2, '0')).join('');
        const unparsable = await handler.fetch(new Request('https://bridge.youtick.net/v1/stream-webhooks', {
            method: 'POST', headers: { 'Webhook-Signature': `time=${time},sig1=${sig}` }, body: garbledBody,
        }), env);
        expect(unparsable.status).toBe(202);
        expect(await unparsable.json()).toEqual({ accepted: true, ignored: true });

        const response = await handler.fetch(new Request('https://bridge.test/__health'), env);
        const health = await response.json() as Record<string, any>;
        expect(health).toMatchObject({
            newUploadReady: true,
            controlPlaneReady: true,
            playbackReady: true,
            streamConfigured: true,
            mediaProvider: { kind: 'stream' },
        });
        expect(Object.keys(health.stream).sort()).toEqual([
            'lastStuckAtMs', 'lastWebhookAtMs', 'openReservedSeconds', 'reservationBudgetSeconds',
            'storageMinutesCapacity', 'storageMinutesUsed', 'stuckProcessingJobs',
        ]);
        expect(health.stream).toMatchObject({
            openReservedSeconds: 0, reservationBudgetSeconds: 7200, storageMinutesCapacity: 1000, stuckProcessingJobs: 0,
        });
        expect(health.stream.lastWebhookAtMs).toBeGreaterThanOrEqual(before);
        const lastAccepted = health.stream.lastWebhookAtMs;
        await handler.fetch(await signedStreamWebhook(canary, { secret: 'wrong-secret-wrong-secret' }), env);
        const again = await (await handler.fetch(new Request('https://bridge.test/__health'), env)).json() as Record<string, any>;
        expect(again.stream.lastWebhookAtMs).toBe(lastAccepted);
        // The health block names no secret, token, account id or customer code.
        const raw = JSON.stringify(health);
        for (const value of [V.ACCOUNT_ID, V.CUSTOMER_CODE, 'test-stream-api-token-0001', 'test-stream-webhook-secret']) {
            expect(raw).not.toContain(value);
        }
    });

    it('never reports streamConfigured with the flag off, and empty Stream values are not an error', async () => {
        const base = streamEnv(keys);
        const env: Env = {
            ...base,
            MEDIA_PROVIDER_STREAM_ENABLED: 'false',
            STREAM_ACCOUNT_ID: '', STREAM_CUSTOMER_CODE: '', STREAM_SIGNING_KEY_ID: '', STREAM_SIGNING_PUBLIC_KEY: '',
            STREAM_MAX_DURATION_SECONDS: '', STREAM_STORAGE_MINUTES_CAPACITY: '', STREAM_RESERVATION_SECONDS_BUDGET: '',
            STREAM_STUCK_TIMEOUT_MS: '', STREAM_API_TOKEN: undefined, STREAM_WEBHOOK_SECRET: undefined, STREAM_SIGNING_KEY_PEM: undefined,
        };
        const response = await handler.fetch(new Request('https://bridge.test/__health'), env);
        expect(response.status).toBe(200);
        const health = await response.json() as Record<string, any>;
        expect(health.streamConfigured).toBe(false);
        expect(health).not.toHaveProperty('stream');
        // A full Stream config with the flag off is still not "configured".
        const flagOff = await (await handler.fetch(new Request('https://bridge.test/__health'), {
            ...base, MEDIA_PROVIDER_STREAM_ENABLED: 'false',
        })).json() as Record<string, unknown>;
        expect(flagOff.streamConfigured).toBe(false);
    });

    it.each([
        ['account id', { STREAM_ACCOUNT_ID: 'not-hex' }],
        ['short webhook secret', { STREAM_WEBHOOK_SECRET: 'short' }],
        ['cap above the descriptor', { STREAM_MAX_DURATION_SECONDS: '7201' }],
        ['zero capacity', { STREAM_STORAGE_MINUTES_CAPACITY: '0' }],
        ['public key that is not SPKI', { STREAM_SIGNING_PUBLIC_KEY: btoa('-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(80)) }],
        ['missing PEM', { STREAM_SIGNING_KEY_PEM: undefined }],
        ['customer code placeholder', { STREAM_CUSTOMER_CODE: '<replace-with-stream-customer-code>' }],
    ])('reports not configured on a bad %s', async (_case, overrides) => {
        const env = streamEnv(keys, overrides as Partial<Env>);
        const health = await (await handler.fetch(new Request('https://bridge.test/__health'), env)).json() as Record<string, unknown>;
        expect(health.streamConfigured).toBe(false);
        expect(health.newUploadReady).toBe(false);
    });
});

it('closes retired media routes before parsing a body, regardless of old switches', async () => {
    const env = streamEnv(keys);
    for (const path of ['/v1/playback-tokens', '/v2/playback-tokens', '/v1/livepeer-webhooks',
        '/v1/creator-fee-quotes/near', '/v1/sponsored-upload-quotes', '/v1/sponsored-upload-relays']) {
        for (const method of ['POST', 'OPTIONS']) {
            const response = await handler.fetch(new Request('https://bridge.test' + path, { method, headers: { Origin: ORIGIN } }), env);
            expect(response.status, path).toBe(404);
        }
    }
});

it('cannot activate the retired deployment with its old flags', async () => {
    const env = streamEnv(keys, { MARKET_PROTOCOL: undefined });
    const health = await handler.fetch(new Request('https://bridge.test/__health'), env);
    expect(await health.json()).toMatchObject({
        stage: 'DISABLED', mediaRuntime: 'retired', providerMutationEnabled: false,
        operatorMutationEnabled: false, newUploadReady: false, playbackReady: false, streamConfigured: false,
    });
    for (const path of ['/v1/upload-intents', '/v1/stream-webhooks', '/v3/playback-tokens']) {
        for (const method of ['POST', 'OPTIONS']) {
            const response = await handler.fetch(new Request('https://bridge.test' + path, { method, headers: { Origin: ORIGIN } }), env);
            expect(response.status).toBe(404);
            expect(response.headers.has('Access-Control-Allow-Origin')).toBe(false);
        }
    }
});
