import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import target from '../../../protocol/youtick-market-v2/direct-testnet.json';
import handler, { jobObjectName, StreamControl, type Env } from './index';
import { JOB_KEY, STUDIO_INTENT_KEY } from './constants';
import { INTERNAL_WEBHOOK_PATH } from './storage-compatibility';
import { STREAM_TEST_VALUES as V } from './stream-test-fixtures';
import {
    API, controlNamespace, createState, createStreamKeys, signedStreamWebhook, streamBackend, streamEnv,
    streamJobRecord, streamVideo, type StreamKeys,
} from './stream-test-harness';
import { streamProvider } from './provider-registry';
import { STREAM_PROFILE_HASH } from './media-provider';

let keys: StreamKeys;
beforeAll(async () => { keys = await createStreamKeys(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const subscription = 'd'.repeat(32);
const queue = 'youtick-direct-01-stream-events-testnet';
const name = 'yt-direct-01-job-001-g1';
const creator = 'a'.repeat(64);
const ready = 'cf.stream.video_state.ready';
const errored = 'cf.stream.video_state.errored';

function event(type = ready) {
    return {
        type, source: { type: 'stream' },
        payload: { id: V.UID, meta: { name, jobid: V.JOB_ID, generation: '1' } },
        metadata: { accountId: V.ACCOUNT_ID, eventSubscriptionId: subscription,
            eventTimestamp: new Date().toISOString(), eventSchemaVersion: 1 },
    };
}

async function deliver(env: Env, body: unknown, from = queue) {
    const ack = vi.fn(), retry = vi.fn();
    await handler.queue({ queue: from, messages: [{ body, ack, retry }] } as unknown as MessageBatch, env);
    return [ack.mock.calls.length, retry.mock.calls.length];
}

async function fixture(overrides: Partial<Env> = {}) {
    const state = createState();
    state.values.set(JOB_KEY, streamJobRecord({ contractId: target.market, creator }));
    state.values.set(STUDIO_INTENT_KEY, { digest: 'a'.repeat(64), expiresAtMs: Date.now() + 60_000 });
    const backend = await streamBackend(keys, { video: await streamVideo('video-ready.json', { meta: { name } }) });
    vi.stubGlobal('fetch', backend.fetch);
    const jobs = new Map<string, StreamControl>();
    const { namespace, operatorCalls } = controlNamespace({ jobs, admission: { fetch: async () => Response.json({}) } });
    const env = streamEnv(keys, {
        MARKET_CONTRACT_ID: target.market, NEAR_OPERATOR_ACCOUNT_ID: target.bridge,
        ALLOWED_ORIGINS: target.webOrigin, MEDIA_CREATOR_ALLOWLIST: creator, STREAM_CONTROL: namespace,
        DIRECT_LOGIN_ENABLED: 'true', VIDEO_ENVIRONMENT: 'v2-testnet', MEDIA_WEBHOOK_QUEUE_ENABLED: 'false',
        STREAM_WEBHOOK_SECRET: undefined, DIRECT_STREAM_EVENTS_ENABLED: 'true',
        DIRECT_STREAM_SUBSCRIPTION_ID: subscription, ...overrides,
    });
    const control = new StreamControl(state.state, env);
    jobs.set(jobObjectName('testnet', target.market, V.JOB_ID, 1), control);
    const job = () => state.values.get(JOB_KEY) as Record<string, unknown>;
    const health = async () => (await handler.fetch(new Request('https://bridge.example/__health'), env)).json();
    const forwarded: unknown[] = [];
    const original = control.fetch.bind(control);
    const forwards = vi.spyOn(control, 'fetch').mockImplementation(async request => {
        if (request.body) forwarded.push(await request.clone().json());
        return original(request);
    });
    return { state, backend, operatorCalls, control, env, job, health, forwards, forwarded };
}

describe('direct-01 Stream subscriptions', () => {
    it('supports native notifications without a webhook secret and keeps both raw webhook ingress paths closed', async () => {
        const { health, env, control, state } = await fixture();
        expect(await health()).toMatchObject({ streamConfigured: true, controlPlaneReady: true, directStreamEventsReady: true,
            webhookQueueReady: false, playbackReady: true, newUploadReady: true });
        const webhook = await signedStreamWebhook(await streamVideo('webhook-error-nonvideo.json'));
        expect((await handler.fetch(webhook, env)).ok).toBe(false);
        for (const path of [INTERNAL_WEBHOOK_PATH, '/internal/direct-stream-wake']) {
            expect((await handler.fetch(new Request('https://bridge.example' + path, { method: 'POST' }), env)).ok).toBe(false);
        }
        expect((await control.fetch(new Request('https://object' + INTERNAL_WEBHOOK_PATH, { method: 'POST' }))).ok).toBe(false);
        expect(state.alarms).toHaveLength(0);
    });

    it('requires a matching mode, fixed deployment, independent delivery and provider identity', async () => {
        for (const change of [
            { DIRECT_STREAM_EVENTS_ENABLED: 'false' }, { DIRECT_STREAM_EVENTS_ENABLED: 'yes' },
            { DIRECT_STREAM_EVENTS_ENABLED: 'false', DIRECT_STREAM_SUBSCRIPTION_ID: undefined, STREAM_WEBHOOK_SECRET: 'x'.repeat(32) },
            { VIDEO_ENVIRONMENT: undefined, DIRECT_STREAM_EVENTS_ENABLED: undefined,
                DIRECT_STREAM_SUBSCRIPTION_ID: undefined, STREAM_WEBHOOK_SECRET: 'x'.repeat(32) },
            { DIRECT_STREAM_SUBSCRIPTION_ID: '' }, { DIRECT_STREAM_SUBSCRIPTION_ID: '0'.repeat(32) },
            { STREAM_ACCOUNT_ID: '0'.repeat(32) }, { MARKET_CONTRACT_ID: 'other.testnet' },
            { ALLOWED_ORIGINS: 'http://localhost:3000' }, { NEAR_OPERATOR_ACCOUNT_ID: 'other.testnet' },
            { VIDEO_ENVIRONMENT: 'preview' }, { NEAR_NETWORK: 'mainnet' }, { DIRECT_LOGIN_ENABLED: 'false' },
            { STREAM_WEBHOOK_SECRET: 'x'.repeat(32) }, { STREAM_WEBHOOK_SECRET_PREVIOUS: 'x'.repeat(32) },
            { MEDIA_WEBHOOK_QUEUE_ENABLED: 'true' }, { MEDIA_EVENTS: {} as Queue },
        ]) {
            const { health, env, forwards } = await fixture(change);
            expect(await health()).toMatchObject({ streamConfigured: false, directStreamEventsReady: false });
            expect(await deliver(env, event())).toEqual([0, 1]);
            expect(forwards).not.toHaveBeenCalled();
        }
        for (const change of [{ MEDIA_BRIDGE_ENABLED: 'false' }, { MEDIA_OPERATOR_MUTATIONS_ENABLED: 'false' },
            { MEDIA_PROVIDER_MUTATIONS_ENABLED: 'false' }, { MEDIA_CREATOR_ALLOWLIST: '*' }]) {
            const { health, env } = await fixture(change);
            expect(await health()).toMatchObject({ directStreamEventsReady: false, newUploadReady: false, controlPlaneReady: false });
            expect(await deliver(env, event())).toEqual([0, 1]);
            for (const path of ['/v1/upload-preflight', '/v1/upload-intents']) {
                const response = await handler.fetch(new Request('https://bridge.example' + path, {
                    method: 'POST', headers: { Origin: target.webOrigin }, body: '{}',
                }), env);
                expect(response.status).toBe(503);
            }
        }
    });

    it('never falls back to the classic webhook when a deployed direct subscription is missing', async () => {
        const { env, control, backend, job } = await fixture({
            DIRECT_STREAM_EVENTS_ENABLED: undefined, DIRECT_STREAM_SUBSCRIPTION_ID: undefined,
            STREAM_WEBHOOK_SECRET: 'x'.repeat(32),
        });
        const request = await signedStreamWebhook(await streamVideo('webhook-error-nonvideo.json'), { secret: 'x'.repeat(32) });
        expect((await handler.fetch(request, env)).ok).toBe(false);
        await control.alarm();
        expect(backend.calls).toHaveLength(0);
        expect(job().state).toBe('UPLOAD_READY');
    });

    it('rejects wrong queues and drops unrelated, oversized, ambiguous or stale messages before job lookup', async () => {
        const { env, state, backend, forwards, operatorCalls } = await fixture();
        expect(await deliver(env, event(), 'wrong-queue')).toEqual([0, 1]);
        const v = event();
        const dispatch = vi.spyOn(env.STREAM_CONTROL!, 'get');
        for (const body of [
            null, false, {}, 'invalid', { ...v, source: { type: 'other' } }, event('cf.stream.video_state.updated'),
            { ...v, raw: 'x'.repeat(65536) },
            ...[{ eventSchemaVersion: 2 }, { accountId: '1'.repeat(32) }, { eventSubscriptionId: '2'.repeat(32) },
                { eventTimestamp: 'bad' }, { eventTimestamp: new Date(Date.now() - 7 * 86400000).toISOString() },
                { eventTimestamp: new Date(Date.now() + 86400000).toISOString() },
            ].map(change => ({ ...v, metadata: { ...v.metadata, ...change } })),
            ...[{ id: 'invalid' }, { meta: { name: 'youtick-job-001-g1' } }, { meta: { jobid: V.JOB_ID, generation: 1 } },
                { meta: { ...v.payload.meta, generation: 2 } }, { meta: { ...v.payload.meta, job_id: 'other' } },
            ].map(change => ({ ...v, payload: { ...v.payload, ...change } })),
        ]) expect(await deliver(env, body)).toEqual([1, 0]);
        expect(dispatch).not.toHaveBeenCalled();
        expect(forwards).not.toHaveBeenCalled();
        expect(state.alarms).toHaveLength(0);
        expect(backend.calls).toHaveLength(0);
        expect(operatorCalls).toHaveLength(0);
    });

    it('only wakes an existing, authorized, live upload in the same account, Market and generation', async () => {
        const { env, state, job, backend, operatorCalls } = await fixture();
        const original = job();
        state.values.delete(JOB_KEY);
        expect(await deliver(env, event())).toEqual([1, 0]);
        expect(state.values.has(JOB_KEY)).toBe(false);
        for (const change of [
            { assetId: '1'.repeat(32) }, { playbackId: '1'.repeat(32) }, { generation: 2 }, { network: 'mainnet' },
            { projectId: '1'.repeat(32) }, { contractId: 'old.testnet' }, { creator: 'foreign.testnet' },
            { provider: 'other' }, { absoluteDeadlineAtMs: Date.now() - 1 }, { state: 'CANCELLED' },
            { state: 'ONCHAIN_PUBLISHED' }, { state: 'PROVIDER_FAILED' }, { state: 'FINALIZE_RETRY' },
            { state: 'UPLOAD_EXPIRED' }, { state: 'AUTHORIZED' }, { state: 'READY_VERIFIED' },
        ]) {
            state.values.set(JOB_KEY, { ...original, ...change });
            expect(await deliver(env, event())).toEqual([1, 0]);
            expect(job()).toEqual({ ...original, ...change });
        }
        state.values.set(JOB_KEY, original);
        state.values.delete(STUDIO_INTENT_KEY);
        expect(await deliver(env, event())).toEqual([1, 0]);
        expect(state.alarms).toHaveLength(0);
        expect(backend.calls).toHaveLength(0);
        expect(operatorCalls).toHaveLength(0);
    });

    it('coalesces repeated events, then verifies a ready asset on the alarm even after a late error', async () => {
        const { env, state, backend, operatorCalls, job, control, forwarded } = await fixture();
        const message = event();
        expect(await deliver(env, message)).toEqual([1, 0]);
        expect(await deliver(env, message)).toEqual([1, 0]);
        expect(await deliver(env, event(errored))).toEqual([1, 0]);
        expect(forwarded[0]).toEqual({ jobId: V.JOB_ID, generation: 1, assetId: V.UID });
        expect(state.alarms).toHaveLength(1);
        expect(state.alarms[0]).toBeLessThanOrEqual(Date.now());
        expect(job().state).toBe('UPLOAD_READY');
        expect(backend.calls).toHaveLength(0);
        expect(operatorCalls).toHaveLength(0);
        await control.alarm();
        expect(job().state).toBe('ONCHAIN_PUBLISHED');
        expect(backend.calls.filter(c => c.url === API + '/' + V.UID)).toHaveLength(2);
        expect(backend.calls.filter(c => c.method === 'HEAD')).toHaveLength(1);
        expect(operatorCalls.filter(c => c.url.endsWith('/internal/finalize'))).toHaveLength(1);
        expect(await deliver(env, event(errored))).toEqual([1, 0]);
        expect(job().state).toBe('ONCHAIN_PUBLISHED');
    });

    it('ignores a claimed ready status until provider confirmation and retries failed dispatch separately', async () => {
        const { env, state, backend, control, job, operatorCalls, forwards } = await fixture();
        forwards.mockRejectedValueOnce(new Error('unavailable'));
        expect(await deliver(env, event())).toEqual([0, 1]);
        expect(await deliver(env, event())).toEqual([1, 0]);
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('unavailable')));
        await control.alarm();
        expect(job().state).toBe('UPLOAD_READY');
        expect(state.alarms.at(-1)).toBeGreaterThan(Date.now());
        vi.stubGlobal('fetch', backend.fetch);
        backend.state.video = await streamVideo('video-inprogress.json', { meta: { name } });
        await control.alarm();
        expect(job().state).toBe('PROCESSING');
        expect(operatorCalls).toHaveLength(0);
    });

    it('does not overwrite a different generation that arrived during a provider read', async () => {
        const { env, state, backend, control, job, operatorCalls } = await fixture();
        await deliver(env, event(errored));
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
            const response = await backend.fetch(input, init);
            state.values.set(JOB_KEY, { ...job(), generation: 2 });
            return response;
        });
        backend.state.video = await streamVideo('webhook-error-nonvideo.json', { meta: { name } });
        await control.alarm();
        expect(job()).toMatchObject({ generation: 2, state: 'UPLOAD_READY' });
        expect(backend.calls.some(c => c.method === 'DELETE')).toBe(false);
        expect(operatorCalls).toHaveLength(0);
    });

    it('leaves an unrelated asset unchanged after provider metadata disagrees with the hint', async () => {
        const { env, backend, control, job, operatorCalls } = await fixture();
        backend.state.video = await streamVideo('webhook-error-nonvideo.json');
        await deliver(env, event());
        await control.alarm();
        expect(job().state).not.toBe('ONCHAIN_PUBLISHED');
        expect(backend.calls.some(c => c.method === 'DELETE')).toBe(false);
        expect(operatorCalls).toHaveLength(0);
    });

    it('still finalizes a matching upload from the ordinary poll if the queue delivery is lost', async () => {
        const { control, job, operatorCalls } = await fixture();
        await control.alarm();
        expect(job().state).toBe('ONCHAIN_PUBLISHED');
        expect(operatorCalls.filter(c => c.url.endsWith('/internal/finalize'))).toHaveLength(1);
    });

    it('marks direct uploads without making them routable by the previous classic webhook', async () => {
        const { env, backend } = await fixture();
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
            const response = await backend.fetch(input, init);
            if (init?.method === 'POST') {
                const metadata = new Headers(init.headers).get('Upload-Metadata')!;
                const encoded = metadata.split(',').find(value => value.startsWith('name '))!.slice(5);
                expect(atob(encoded)).toBe(name);
                backend.state.video = await streamVideo('video-pendingupload.json', { meta: { name } });
            }
            return response;
        });
        const result = await streamProvider(env).createUpload({
            jobId: V.JOB_ID, generation: 1, sourceType: 'mp4', expectedSourceBytes: V.LENGTH, profileConfigSha256: STREAM_PROFILE_HASH,
        });
        expect(result.assetId).toBe(V.UID);
        expect((await streamProvider(streamEnv(keys)).readVideo(V.UID)).route).toBeNull();
    });
});
