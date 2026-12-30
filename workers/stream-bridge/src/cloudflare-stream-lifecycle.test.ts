import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import handler, { StreamControl, type Env } from './index';
import { STREAM_TEST_VALUES as V } from './stream-test-fixtures';
import {
    API,
    CREATOR,
    controlNamespace,
    createState,
    createStreamKeys,
    finalJobRpc,
    internalStreamWebhook,
    signedStreamWebhook,
    rpcValue,
    streamBackend,
    streamCancellationRequest,
    streamEnv,
    streamIntentBody,
    streamIntentRequest,
    streamJobRecord,
    streamVideo,
    type StreamBackend,
    type StreamKeys,
} from './stream-test-harness';

let keys: StreamKeys;
beforeAll(async () => { keys = await createStreamKeys(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function admissionRequest(path: string, body: Record<string, unknown>): Request {
    return new Request(`https://object/internal/admission/${path}`, { method: 'POST', body: JSON.stringify(body) });
}

function candidate(jobId: string, creator: string, extra: Record<string, unknown> = {}) {
    return { jobId, generation: 1, creator, expectedSourceBytes: V.LENGTH, ...extra };
}

/** Real admission and job objects wired through one STREAM_CONTROL double. */
async function wired(options: { env?: Partial<Env>; backend?: Partial<StreamBackend['state']>; job?: Record<string, unknown> } = {}) {
    const backend = await streamBackend(keys, options.backend);
    backend.state.rpc = (body) => body.params.method_name === 'get_media_job' ? finalJobRpc(keys) : null;
    vi.stubGlobal('fetch', backend.fetch);
    const admissionState = createState();
    const jobState = createState();
    let admission!: StreamControl;
    const { namespace, operatorCalls } = controlNamespace({ admission: { fetch: (request) => admission.fetch(request) } });
    const env = streamEnv(keys, {
        MEDIA_CREATOR_ALLOWLIST: `${CREATOR},other.testnet,third.testnet`,
        STREAM_CONTROL: namespace,
        ...options.env,
    });
    admission = new StreamControl(admissionState.state, env);
    if (options.job) jobState.values.set('job:v1', streamJobRecord(options.job));
    const control = new StreamControl(jobState.state, env);
    const job = () => jobState.values.get('job:v1') as Record<string, unknown>;
    const admissionRecord = () => admissionState.values.get('admission:v1') as Record<string, any> | undefined;
    const calls = (predicate: (call: StreamBackend['calls'][number]) => boolean) => backend.calls.filter(predicate);
    return { backend, admission, admissionState, jobState, control, env, job, admissionRecord, calls, operatorCalls };
}

const isDelete = (call: { method: string; url: string }) => call.method === 'DELETE' && call.url === `${API}/${V.UID}`;
const isVideoGet = (call: { method: string; url: string }) => call.method === 'GET' && call.url === `${API}/${V.UID}`;
const isTusHead = (call: { method: string }) => call.method === 'HEAD';
const isFinalize = (request: Request) => new URL(request.url).pathname === '/internal/finalize';

async function seedReservation(run: Awaited<ReturnType<typeof wired>>, jobId = 'job-001') {
    const response = await run.admission.fetch(admissionRequest('reserve', candidate(jobId, CREATOR, { reservedSeconds: 7200 })));
    expect(response.status).toBe(200);
}

it('keeps a published job scheduled across the closed transfer and processes later failure notifications', async () => {
    const run = await wired({ job: { state: 'ONCHAIN_PUBLISHED', schema: 'youtick.livepeer-control-job.v2' } });
    const closed = new StreamControl(run.jobState.state, { ...run.env, MEDIA_BRIDGE_ENABLED: 'false' });
    await closed.alarm();
    expect(run.jobState.alarms.at(-1)).toBeGreaterThan(Date.now());
    expect(run.backend.calls).toHaveLength(0);
    const reopened = new StreamControl(run.jobState.state, run.env);
    const response = await reopened.fetch(internalStreamWebhook(await streamVideo('webhook-error-nonvideo.json')));
    expect(await response.json()).toMatchObject({ reconcile_triggered: true });
    expect(run.jobState.alarms.at(-1)).toBeLessThanOrEqual(Date.now());
    expect(run.job().state).toBe('ONCHAIN_PUBLISHED');
});

describe('Stream admission: reservation budget and storage headroom', () => {
    it('denies a second open reservation over the budget, admits Studio beside it, and releases at READY_VERIFIED', async () => {
        const run = await wired();
        await seedReservation(run);
        expect(run.admissionRecord()!.stream).toMatchObject({
            openReservedSeconds: 7200, verifiedStorageSeconds: 0,
            reservations: { 'job-001:1': { seconds: 7200 } },
        });
        expect(run.admissionRecord()!.schema).toBe('youtick.livepeer-admission.v2');

        const preflight = await run.admission.fetch(admissionRequest('preflight', candidate('job-002', 'other.testnet', { reservedSeconds: 7200 })));
        expect(preflight.status).toBe(409);
        expect(await preflight.json()).toEqual({ error: 'admission_denied', reason: 'reservation_budget' });
        const denied = await run.admission.fetch(admissionRequest('reserve', candidate('job-002', 'other.testnet', { reservedSeconds: 7200 })));
        expect(denied.status).toBe(409);

        // A Studio job (no reservation) shares the admission object and is not counted.
        const studio = await run.admission.fetch(admissionRequest('reserve', candidate('studio-job', 'third.testnet')));
        expect(studio.status).toBe(200);
        expect(run.admissionRecord()!.stream.openReservedSeconds).toBe(7200);
        expect(Object.keys(run.admissionRecord()!.reservations).sort()).toEqual(['job-001:1', 'studio-job:1']);

        const ready = await run.admission.fetch(admissionRequest('mark', { jobId: 'job-001', generation: 1, state: 'READY_VERIFIED', durationSeconds: 180 }));
        expect(ready.status).toBe(200);
        expect(run.admissionRecord()!.stream).toMatchObject({ openReservedSeconds: 0, verifiedStorageSeconds: 180, reservations: {} });
        // Idempotent: a second mark never counts the duration twice.
        await run.admission.fetch(admissionRequest('mark', { jobId: 'job-001', generation: 1, state: 'ONCHAIN_PUBLISHED' }));
        expect(run.admissionRecord()!.stream.verifiedStorageSeconds).toBe(180);
        await run.admission.fetch(admissionRequest('mark', { jobId: 'studio-job', generation: 1, state: 'PROVIDER_FAILED' }));

        const admitted = await run.admission.fetch(admissionRequest('reserve', candidate('job-002', 'other.testnet', { reservedSeconds: 7200 })));
        expect(admitted.status).toBe(200);
    });

    it('checks live Stream storage before requesting payment and leaves the slot free', async () => {
        const run = await wired();
        const storage = vi.fn();
        vi.stubGlobal('fetch', storage);
        const check = () => handler.fetch(new Request('https://bridge.youtick.net/v1/upload-preflight', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://app.youtick.net' },
            body: JSON.stringify({ creator_id: CREATOR, job_id: 'job-001', generation: 1, expected_source_bytes: V.LENGTH }),
        }), run.env);
        for (const [used, limit, status] of [[7.3, 0, 503], [881, 1000, 503], [880, 1000, 200]]) {
            storage.mockResolvedValueOnce(Response.json({ success: true,
                result: { totalStorageMinutes: used, totalStorageMinutesLimit: limit } }));
            const response = await check();
            expect(response.status).toBe(status);
            expect(await response.json()).toEqual(status === 200 ? { available: true } : { error: 'provider_admission_closed' });
        }
        storage.mockResolvedValueOnce(Response.json({ success: true, result: { totalStorageMinutes: 7.3 } }));
        expect((await check()).status).toBe(503);
        storage.mockResolvedValueOnce(new Response(null, { status: 503 }));
        expect((await check()).status).toBe(503);
        expect(storage).toHaveBeenCalledTimes(5);
        for (const [url, options] of storage.mock.calls) {
            expect(url).toBe(API + '/storage-usage');
            expect(options.method ?? 'GET').toBe('GET');
        }
        expect(run.admissionState.values.size).toBe(0);
        expect(run.operatorCalls).toHaveLength(0);
    });

    it('answers reservation_budget on the public preflight of a Stream-only Market V2', async () => {
        const run = await wired({ env: { MEDIA_BRIDGE_ENABLED: 'true' } });
        await seedReservation(run);
        const response = await handler.fetch(new Request('https://bridge.youtick.net/v1/upload-preflight', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: 'https://app.youtick.net' },
            body: JSON.stringify({ creator_id: 'other.testnet', job_id: 'job-002', generation: 1, expected_source_bytes: V.LENGTH }),
        }), run.env);
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: 'admission_denied', reason: 'reservation_budget' });
    });

    it.each(['UPLOAD_EXPIRED', 'PROVIDER_FAILED', 'CANCELLED'])('releases the reservation at %s', async (state) => {
        const run = await wired();
        await seedReservation(run);
        await run.admission.fetch(admissionRequest('mark', { jobId: 'job-001', generation: 1, state }));
        expect(run.admissionRecord()!.stream.openReservedSeconds).toBe(0);
    });

    it('drops a reservation Stream can no longer hold (24 h) and keeps the field through an admission reopen', async () => {
        const run = await wired();
        await seedReservation(run);
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + 24 * 60 * 60 * 1000 + 1);
        const status = await run.admission.fetch(new Request('https://object/internal/admission/stream-status'));
        expect(await status.json()).toMatchObject({ openReservedSeconds: 0, reservationBudgetSeconds: 7200, storageMinutesCapacity: 1000 });
    });

    it('never closes admission on the informational verified-storage counter, and a reopen resets it', async () => {
        const run = await wired({ env: { STREAM_STORAGE_MINUTES_CAPACITY: '120', STREAM_MAX_DURATION_SECONDS: '60', STREAM_RESERVATION_SECONDS_BUDGET: '7200' } });
        expect((await run.admission.fetch(admissionRequest('reserve', candidate('job-001', CREATOR, { reservedSeconds: 60, storageMinutesUsed: 5 })))).status).toBe(200);
        await run.admission.fetch(admissionRequest('mark', { jobId: 'job-001', generation: 1, state: 'READY_VERIFIED', durationSeconds: 9000 }));
        expect(run.admissionRecord()).toMatchObject({ status: 'OPEN', stream: { verifiedStorageSeconds: 9000 } });
        expect((await run.admission.fetch(admissionRequest('reserve', candidate('job-002', 'other.testnet', { reservedSeconds: 60 })))).status).toBe(200);
        // Any operator reopen restarts the counter from Stream's last reported usage (5 minutes).
        const record = run.admissionRecord()!;
        run.admissionState.values.set('admission:v1', { ...record, status: 'AUTO_CLOSED', closure: { code: 'provider_unavailable', observedAtMs: 1 } });
        const reopened = await run.admission.fetch(admissionRequest('reopen', {
            idempotencyKey: 'reopen-1', operatorId: 'paid-media-operator', closureCode: 'provider_unavailable',
            closureObservedAtMs: 1, incidentId: 'incident-1', evidenceSha256: 'e'.repeat(64),
            resolutionCode: 'INVENTORY_RECONCILED', jobId: null, generation: null,
        }));
        expect(reopened.status).toBe(201);
        expect(run.admissionRecord()).toMatchObject({ status: 'OPEN', stream: { verifiedStorageSeconds: 300 } });
    });

    it('counts our own open reservations and Stream\'s reported limit in the headroom, serialized with the budget', async () => {
        const run = await wired({ env: { STREAM_MAX_DURATION_SECONDS: '600', STREAM_RESERVATION_SECONDS_BUDGET: '7200' } });
        // 980 used + 0 open + 10 cap = 990 <= min(1000, 1000)
        expect((await run.admission.fetch(admissionRequest('reserve', candidate('job-001', CREATOR, { reservedSeconds: 600, storageMinutesUsed: 980, storageMinutesLimit: 1000 })))).status).toBe(200);
        // 980 used + 10 open + 10 cap = 1000 <= 1000
        expect((await run.admission.fetch(admissionRequest('reserve', candidate('job-002', 'other.testnet', { reservedSeconds: 600, storageMinutesUsed: 980 })))).status).toBe(200);
        await run.admission.fetch(admissionRequest('mark', { jobId: 'job-002', generation: 1, state: 'PROVIDER_FAILED' }));
        // Stream's own lower limit wins over the configured capacity.
        const limited = await run.admission.fetch(admissionRequest('reserve', candidate('job-003', 'third.testnet', { reservedSeconds: 600, storageMinutesUsed: 980, storageMinutesLimit: 995 })));
        expect(limited.status).toBe(503);
        expect(await limited.json()).toEqual({ error: 'provider_admission_closed' });
        expect(run.admissionRecord()!.status).toBe('OPEN');
    });

    it('refuses a Stream intent with provider_admission_closed when storage headroom is below the cap', async () => {
        const run = await wired({ backend: { storageMinutes: 881 } });
        // 881 used + 120 cap minutes > 1000: refused inside the admission object, no Stream creation.
        const response = await run.control.fetch(await streamIntentRequest(keys));
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'provider_admission_closed' });
        expect(run.job()).toMatchObject({ state: 'AUTHORIZED', provider: 'stream' });
        expect(run.calls((call) => call.method === 'POST' && call.url.endsWith('?direct_user=true'))).toHaveLength(0);
        expect(run.admissionRecord()?.stream?.openReservedSeconds ?? 0).toBe(0);
    });

    it.each([
        ['refuses an intent the account bucket denies', { limit: async () => ({ success: false }) } as RateLimit, 429, 'rate_limited'],
        ['fails closed on a V2 Bridge without the limiter binding', undefined, 503, 'runtime_not_configured'],
    ])('%s before any reservation or Stream creation', async (_case, limiter, status, error) => {
        const run = await wired({ env: { PUBLIC_BETA_RATE_LIMITER: limiter } });
        const response = await run.control.fetch(await streamIntentRequest(keys));
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({ error });
        expect(run.calls((call) => call.method === 'POST' && call.url.endsWith('?direct_user=true'))).toHaveLength(0);
        expect(run.admissionRecord()?.stream?.openReservedSeconds ?? 0).toBe(0);
    });

    it('admits a Stream intent with headroom, books the cap and records the observed usage', async () => {
        const run = await wired({ backend: { storageMinutes: 880 } });
        const response = await run.control.fetch(await streamIntentRequest(keys));
        expect(response.status).toBe(201);
        expect(run.admissionRecord()!.stream).toMatchObject({ openReservedSeconds: 7200, storageMinutesUsed: 880 });
        expect(run.jobState.alarms.length).toBeGreaterThan(0);
    });
});

describe('Stream lifecycle: bounded poll and deletion', () => {
    it('pins the first direct intent and rejects a delayed read of its old authorization after renewal', async () => {
        const run = await wired({ env: { DIRECT_LOGIN_ENABLED: 'true' } });
        const next = await createStreamKeys();
        const expires = Date.now() + 600_000;
        const approve = (key: StreamKeys, expiry: number) => {
            run.backend.state.rpc = body => body.params.method_name === 'get_media_job' ? rpcValue({
                ...streamIntentBody(), creator_id: CREATOR, status: 'Authorized', upload_key_expires_at_ms: String(expiry),
                upload_public_key: key.requestPublicKey,
            }) : null;
        };
        approve(keys, expires);
        expect((await run.control.fetch(await streamIntentRequest(keys))).status).toBe(201);
        expect(run.jobState.values.get('studio:intent:v1')).toMatchObject({ expiresAtMs: expires });
        approve(next, expires + 1);
        const renewal = await streamIntentRequest(next, streamIntentBody({ recovery: 'reconcile' }));
        expect((await run.control.fetch(renewal)).status).toBe(200);
        approve(keys, expires);
        expect((await run.control.fetch(await streamIntentRequest(keys))).status).toBe(409);
        expect(run.jobState.values.get('studio:intent:v1')).toMatchObject({ expiresAtMs: expires + 1 });
        expect(run.calls(call => call.method === 'POST' && call.url.endsWith('?direct_user=true'))).toHaveLength(1);
    });

    it('holds a ready direct upload until the new key signs a matching intent', async () => {
        const run = await wired({ env: { DIRECT_LOGIN_ENABLED: 'true' }, job: { state: 'UPLOADING' } });
        await seedReservation(run);
        await run.control.alarm();
        expect(run.operatorCalls.filter(isFinalize)).toHaveLength(0);
        expect(run.job().state).toBe('READY_VERIFIED');

        const replacement = await createStreamKeys();
        const expiry = String(Date.now() + 600_000);
        run.backend.state.rpc = body => body.params.method_name === 'get_media_job' ? rpcValue({
            ...streamIntentBody(), creator_id: CREATOR, status: 'Authorized', upload_key_expires_at_ms: expiry,
            upload_public_key: replacement.requestPublicKey,
        }) : null;
        const resume = streamIntentBody({ recovery: 'reconcile' });
        expect((await run.control.fetch(await streamIntentRequest(keys, resume))).status).toBe(409);
        expect((await run.control.fetch(await streamIntentRequest(replacement,
            { ...resume, source_fingerprint_sha256: 'f'.repeat(64) }))).status).toBe(409);
        expect(run.operatorCalls.filter(isFinalize)).toHaveLength(0);

        expect((await run.control.fetch(await streamIntentRequest(replacement, resume))).status).toBe(200);
        await run.control.alarm();
        expect(run.job().state).toBe('ONCHAIN_PUBLISHED');
        const sent = run.operatorCalls.filter(isFinalize);
        expect(sent).toHaveLength(1);
        const { submission } = await sent[0].json<{ submission: { studio_upload_key_hash?: string } }>();
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(replacement.requestPublicKey + '\n' + expiry));
        expect(submission.studio_upload_key_hash).toBe(Buffer.from(digest).toString('hex'));
        expect(run.calls(isDelete)).toHaveLength(0);
        expect(run.calls(call => call.method === 'POST' && call.url.endsWith('?direct_user=true'))).toHaveLength(0);
    });

    it('confirms an already published pre-upgrade direct job without another operator call', async () => {
        const run = await wired({ env: { DIRECT_LOGIN_ENABLED: 'true' }, job: { state: 'UPLOADING' } });
        await seedReservation(run);
        await run.control.alarm();
        expect(run.job().state).toBe('READY_VERIFIED');
        run.backend.state.rpc = body => body.params.method_name === 'get_publication' ? rpcValue({
            ...run.job().publication as Record<string, unknown>, publication_id: 'job-001', published_availability: 'ACTIVE',
        }) : null;
        await run.control.alarm();
        expect(run.job().state).toBe('ONCHAIN_PUBLISHED');
        expect(run.operatorCalls.filter(isFinalize)).toHaveLength(0);
    });

    it('finalizes through the poll when the ready webhook is lost', async () => {
        const run = await wired({ job: { state: 'UPLOADING' } });
        await seedReservation(run);
        await run.control.alarm();
        expect(run.job().state).toBe('ONCHAIN_PUBLISHED');
        expect(run.admissionRecord()!.stream).toMatchObject({ openReservedSeconds: 0, verifiedStorageSeconds: 180 });
        expect(run.operatorCalls.filter((request) => new URL(request.url).pathname === '/internal/finalize')).toHaveLength(1);
    });

    it('finalizes a 5-rendition ladder from one alarm with 13 provider requests, under the Workers Free 50', async () => {
        const run = await wired({ job: { state: 'UPLOADING' } });
        await seedReservation(run);
        run.backend.calls.length = 0;
        await run.control.alarm();
        expect(run.job().state).toBe('ONCHAIN_PUBLISHED');
        // The poll's video read, then one verification run: tus HEAD, video read, 10 delivery probes.
        expect(run.calls(isVideoGet)).toHaveLength(2);
        expect(run.calls((call) => call.method === 'HEAD')).toHaveLength(1);
        expect(run.backend.calls).toHaveLength(13);
        // Finalize and admission go to Durable Objects; together they still leave the alarm far below 50.
        expect(run.backend.calls.length + run.operatorCalls.length).toBeLessThan(50);
    });

    it('moves an uploading job to PROCESSING and polls again in a minute', async () => {
        const run = await wired({ job: { state: 'UPLOADING' }, backend: { video: await streamVideo('video-inprogress.json') } });
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        await run.control.alarm();
        expect(run.job().state).toBe('PROCESSING');
        expect(run.jobState.alarms.at(-1)).toBe(now + 60_000);
    });

    it('fails a job whose progress has not moved for STREAM_STUCK_TIMEOUT_MS, after one confirming read, and deletes it once', async () => {
        const stalledSince = Date.now() - 900_001;
        const run = await wired({
            env: { STREAM_STUCK_TIMEOUT_MS: '900000' },
            job: { state: 'PROCESSING', stateChangedAtMs: stalledSince, streamProgress: { state: 'inprogress', pctComplete: 0, changedAtMs: stalledSince } },
            backend: { video: await streamVideo('video-inprogress-lagging.json') },
        });
        await seedReservation(run);
        await run.control.alarm();
        expect(run.job()).toMatchObject({ state: 'PROVIDER_FAILED', providerDelete: { outcome: 'DELETED' } });
        expect(run.calls(isVideoGet)).toHaveLength(2);
        expect(run.calls(isDelete)).toHaveLength(1);
        const status = await (await run.admission.fetch(new Request('https://object/internal/admission/stream-status'))).json() as Record<string, unknown>;
        expect(status).toMatchObject({ openReservedSeconds: 0, stuckProcessingJobs: 1, lastStuckAtMs: expect.any(Number) });
        await run.control.alarm();
        expect(run.calls(isDelete)).toHaveLength(1);
        // A gauge: a stuck termination older than 24 h no longer counts.
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60 * 1000 + 1);
        expect(await (await run.admission.fetch(new Request('https://object/internal/admission/stream-status'))).json()).toMatchObject({ stuckProcessingJobs: 0 });
    });

    it('does not fail a long-processing job whose progress moved, nor one the confirming read shows moving', async () => {
        const long = Date.now() - 3_600_000;
        const moving = await wired({
            env: { STREAM_STUCK_TIMEOUT_MS: '900000' },
            job: { state: 'PROCESSING', stateChangedAtMs: long, streamProgress: { state: 'inprogress', pctComplete: 5, changedAtMs: long } },
            backend: { video: await streamVideo('video-inprogress.json') },
        });
        await moving.control.alarm();
        expect(moving.job()).toMatchObject({ state: 'PROCESSING', streamProgress: { pctComplete: 12 } });
        expect((moving.job().streamProgress as { changedAtMs: number }).changedAtMs).toBeGreaterThan(long);

        const confirm = await wired({
            env: { STREAM_STUCK_TIMEOUT_MS: '900000' },
            job: { state: 'PROCESSING', stateChangedAtMs: long, streamProgress: { state: 'inprogress', pctComplete: 12, changedAtMs: long } },
            backend: { video: await streamVideo('video-inprogress.json') },
        });
        const original = confirm.backend.fetch;
        let reads = 0;
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input) === `${API}/${V.UID}` && (init?.method ?? 'GET') === 'GET' && reads++ === 1) {
                return Response.json({ result: await streamVideo('video-inprogress.json', { status: { state: 'inprogress', pctComplete: '40.000000', errorReasonCode: '' } }) });
            }
            return original(input, init);
        });
        await confirm.control.alarm();
        expect(confirm.job()).toMatchObject({ state: 'PROCESSING', streamProgress: { pctComplete: 40 } });
        expect(confirm.calls(isDelete)).toHaveLength(0);
    });

    it('records progress from inprogress webhooks', async () => {
        const run = await wired({ job: { state: 'PROCESSING' } });
        await run.control.fetch(internalStreamWebhook(await streamVideo('webhook-inprogress.json', {
            status: { state: 'inprogress', pctComplete: '55.000000', errorReasonCode: '' },
        })));
        expect(run.job()).toMatchObject({ streamProgress: { state: 'inprogress', pctComplete: 55 } });
    });

    it('keeps polling a slow job that is making progress', async () => {
        const run = await wired({
            env: { STREAM_STUCK_TIMEOUT_MS: '900000' },
            job: { state: 'PROCESSING', stateChangedAtMs: Date.now() - 3_600_000 },
            backend: { video: await streamVideo('video-inprogress.json') },
        });
        await run.control.alarm();
        expect(run.job().state).toBe('PROCESSING');
    });

    it('fails an overflow the poll finds while Stream still transcodes, deletes the UID once and releases the reservation', async () => {
        const run = await wired({
            job: { state: 'PROCESSING' },
            backend: { video: await streamVideo('video-inprogress.json'), head: { status: 200, offset: '20262144', length: V.LENGTH } },
        });
        await seedReservation(run);
        await run.control.alarm();
        expect(run.job()).toMatchObject({ state: 'PROVIDER_FAILED', providerDelete: { outcome: 'DELETED' } });
        expect(run.calls(isTusHead)).toHaveLength(1);
        expect(run.calls(isDelete)).toHaveLength(1);
        expect(run.operatorCalls.filter(isFinalize)).toHaveLength(0);
        expect(run.admissionRecord()!.stream).toMatchObject({ openReservedSeconds: 0 });
        // Terminal: a later alarm reads nothing more and never deletes twice.
        await run.control.alarm();
        expect(run.calls(isTusHead)).toHaveLength(1);
        expect(run.calls(isDelete)).toHaveLength(1);
    });

    it.each([
        ['an upload URL the HEAD cannot read', { status: 503, offset: '', length: '' }],
        ['an upload URL already gone', { status: 404, offset: '', length: '' }],
        ['a complete upload', { status: 200, offset: V.LENGTH, length: V.LENGTH }],
    ])('keeps polling a transcoding job with %s: only the ready proof decides', async (_case, head) => {
        const run = await wired({ job: { state: 'PROCESSING' }, backend: { video: await streamVideo('video-inprogress.json'), head } });
        await run.control.alarm();
        expect(run.job().state).toBe('PROCESSING');
        expect(run.calls(isTusHead)).toHaveLength(1);
        expect(run.calls(isDelete)).toHaveLength(0);
    });

    it('fails an overflow through the poll when the ready webhook is lost, and never finalizes', async () => {
        const run = await wired({ job: { state: 'UPLOADING' }, backend: { head: { status: 200, offset: '20262144', length: V.LENGTH } } });
        await seedReservation(run);
        await run.control.alarm();
        expect(run.job()).toMatchObject({ state: 'PROVIDER_FAILED', providerDelete: { outcome: 'DELETED' } });
        expect(run.calls(isDelete)).toHaveLength(1);
        expect(run.operatorCalls.filter(isFinalize)).toHaveLength(0);
        expect(run.admissionRecord()!.stream).toMatchObject({ openReservedSeconds: 0 });
    });

    it('cancels a Stream upload the creator gives up before the bytes are in: UID deleted, reservation released at once', async () => {
        const body = streamIntentBody();
        const run = await wired({ job: { state: 'UPLOADING', jobId: body.job_id, generation: body.generation } });
        await seedReservation(run, body.job_id);
        const response = await run.control.fetch(await streamCancellationRequest(keys, body));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ cancelled: true, duplicate: false, refundable: false });
        expect(run.job()).toMatchObject({ state: 'CANCELLED', providerDelete: { outcome: 'DELETED' } });
        expect(run.calls(isDelete)).toHaveLength(1);
        expect(run.admissionRecord()!.stream).toMatchObject({ openReservedSeconds: 0 });
        // A second cancellation is a duplicate; a later alarm reads and deletes nothing more.
        const again = await run.control.fetch(await streamCancellationRequest(keys, body));
        expect(await again.json()).toMatchObject({ cancelled: true, duplicate: true });
        await run.control.alarm();
        expect(run.calls(isDelete)).toHaveLength(1);
        expect(run.calls(isTusHead)).toHaveLength(0);
    });

    it('refuses to cancel a Stream job once its bytes are in', async () => {
        const body = streamIntentBody();
        const run = await wired({
            job: { state: 'PROCESSING', jobId: body.job_id, generation: body.generation },
            backend: { video: await streamVideo('video-inprogress.json') },
        });
        const response = await run.control.fetch(await streamCancellationRequest(keys, body));
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: 'upload_cancel_denied' });
        expect(run.job().state).toBe('PROCESSING');
        expect(run.calls(isDelete)).toHaveLength(0);
    });

    it('fails a job the poll finds in error and deletes the UID', async () => {
        const run = await wired({ job: { state: 'PROCESSING' }, backend: { video: await streamVideo('webhook-error-duration.json') } });
        await seedReservation(run);
        await run.control.alarm();
        expect(run.job().state).toBe('PROVIDER_FAILED');
        expect(run.calls(isDelete)).toHaveLength(1);
    });

    it('expires an abandoned upload whose lease lapsed and releases its reservation', async () => {
        const run = await wired({
            job: { state: 'UPLOAD_READY', leaseExpiresAtMs: Date.now() - 1 },
            backend: { video: await streamVideo('video-pendingupload.json') },
        });
        await seedReservation(run);
        await run.control.alarm();
        expect(run.job()).toMatchObject({ state: 'UPLOAD_EXPIRED', providerDelete: { outcome: 'DELETED' } });
        expect(run.admissionRecord()!.stream.openReservedSeconds).toBe(0);
    });

    it('keeps an upload with a live lease', async () => {
        const run = await wired({ job: { state: 'UPLOAD_READY' }, backend: { video: await streamVideo('video-pendingupload.json') } });
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        await run.control.alarm();
        expect(run.job().state).toBe('UPLOAD_READY');
        expect(run.jobState.alarms.at(-1)).toBe(now + 5 * 60_000);
    });

    it('expires any pre-ready job past the 24 h URL life without a provider read', async () => {
        const created = Date.now() - 24 * 60 * 60 * 1000;
        const run = await wired({
            job: { state: 'PROCESSING', providerCreate: { attempts: 1, lastAttemptAtMs: created, retryPolicy: 'RECONCILE_ONLY', completedAtMs: created } },
        });
        await seedReservation(run);
        await run.control.alarm();
        expect(run.job().state).toBe('UPLOAD_EXPIRED');
        expect(run.calls(isVideoGet)).toHaveLength(0);
        expect(run.calls(isDelete)).toHaveLength(1);
    });

    it('records a missing UID on delete as MISSING, not an error', async () => {
        const run = await wired({ job: { state: 'PROCESSING' }, backend: { deleteStatus: 404 } });
        await seedReservation(run);
        await run.control.fetch(internalStreamWebhook(await streamVideo('webhook-error-nonvideo.json')));
        expect(run.job()).toMatchObject({ state: 'PROVIDER_FAILED', providerDelete: { outcome: 'MISSING' } });
    });

    it('closes admission after an ambiguous delete', async () => {
        const run = await wired({ job: { state: 'PROCESSING' }, backend: { deleteStatus: 500 } });
        await seedReservation(run);
        await run.control.fetch(internalStreamWebhook(await streamVideo('webhook-error-nonvideo.json')));
        expect(run.job()).toMatchObject({ providerDelete: { outcome: 'AMBIGUOUS' } });
        expect(run.admissionRecord()).toMatchObject({ status: 'AUTO_CLOSED' });
    });

    it('fails a job whose UID vanished before readiness', async () => {
        const run = await wired({ job: { state: 'PROCESSING' }, backend: { video: null, deleteStatus: 404 } });
        await seedReservation(run);
        await run.control.alarm();
        expect(run.job().state).toBe('PROVIDER_FAILED');
    });

    it('keeps the job object far below the record ceiling through a full Stream lifecycle', async () => {
        const run = await wired({ job: { state: 'UPLOADING' } });
        await seedReservation(run);
        await run.control.fetch(internalStreamWebhook(await streamVideo('webhook-inprogress.json')));
        await run.control.fetch(internalStreamWebhook(await streamVideo('webhook-ready.json')));
        expect(run.job().state).toBe('ONCHAIN_PUBLISHED');
        expect(run.jobState.values.size).toBeLessThanOrEqual(4);
        expect(JSON.stringify(run.job()).length).toBeLessThan(4096);
    });

    it('keeps the admission record bounded across many Stream cycles', async () => {
        const run = await wired({ env: { MEDIA_MONTHLY_OPERATION_BUDGET_USD_MICROS: '100000000000' } });
        let size = 0;
        for (let index = 0; index < 20; index += 1) {
            const jobId = `job-${index}`;
            const creator = index % 2 === 0 ? CREATOR : 'other.testnet';
            vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 1 + index));
            expect((await run.admission.fetch(admissionRequest('reserve', candidate(jobId, creator, { reservedSeconds: 7200 })))).status).toBe(200);
            await run.admission.fetch(admissionRequest('mark', { jobId, generation: 1, state: 'READY_VERIFIED', durationSeconds: 10 }));
            await run.admission.fetch(admissionRequest('mark', { jobId, generation: 1, state: 'ONCHAIN_PUBLISHED' }));
            const current = JSON.stringify(run.admissionRecord()).length;
            if (index === 1) size = current;
            if (index > 1) expect(current).toBeLessThanOrEqual(size + 64);
        }
        expect(run.admissionRecord()!.stream).toMatchObject({ openReservedSeconds: 0, verifiedStorageSeconds: 200, reservations: {} });
    });

    it('refuses the Stream signal record when the admission object is at its record ceiling', async () => {
        const run = await wired();
        for (let index = 0; index < 256; index += 1) run.admissionState.values.set(`filler:${index}`, index);
        const response = await run.admission.fetch(admissionRequest('stream-signal', { lastWebhookAtMs: Date.now() }));
        expect(await response.json()).toEqual({ error: 'durable_object_record_limit' });
    });
});

describe('Stream review fixes: expiry exits, Queue envelope, limits', () => {
    it('routes a job-deadline expiry of a Stream job through the UID delete', async () => {
        const run = await wired({ job: { state: 'PROCESSING', absoluteDeadlineAtMs: Date.now() - 1 } });
        await seedReservation(run);
        const response = await run.control.fetch(internalStreamWebhook(await streamVideo('webhook-inprogress.json')));
        expect(await response.json()).toEqual({ accepted: true, expired: true });
        expect(run.job()).toMatchObject({ state: 'UPLOAD_EXPIRED', providerDelete: { outcome: 'DELETED' } });
        expect(run.calls(isDelete)).toHaveLength(1);
    });

    it('carries the adapter and the signed time through the Queue so a Stream body is never parsed as Studio', async () => {
        const sent: unknown[] = [];
        const jobRequests: Request[] = [];
        const jobs = new Map([[`job:testnet:market-v2.testnet:job-001:1`, {
            fetch: async (request: Request) => {
                jobRequests.push(request.clone());
                // No job record yet: the job object must still parse the body with the Stream adapter.
                return new StreamControl(createState().state, env).fetch(request);
            },
        }]]);
        const { namespace } = controlNamespace({ jobs });
        const env = streamEnv(keys, {
            STREAM_CONTROL: namespace,
            MEDIA_WEBHOOK_QUEUE_ENABLED: 'true',
            MEDIA_EVENTS: { send: async (message: unknown) => { sent.push(message); } } as unknown as Queue,
            MEDIA_WEBHOOK_QUEUE_BATCH_SIZE: '10',
            MEDIA_WEBHOOK_QUEUE_BATCH_TIMEOUT_SECONDS: '5',
            MEDIA_WEBHOOK_QUEUE_MAX_RETRIES: '3',
            MEDIA_WEBHOOK_QUEUE_MAX_CONCURRENCY: '1',
            MEDIA_WEBHOOK_QUEUE_RETENTION_SECONDS: '345600',
            MEDIA_WEBHOOK_QUEUE_DLQ: 'youtick-stream-events-dlq-testnet',
        });
        const backend = await streamBackend(keys);
        vi.stubGlobal('fetch', backend.fetch);
        const time = Math.floor(Date.now() / 1000);
        const response = await handler.fetch(await signedStreamWebhook(await streamVideo('webhook-ready.json'), { timeSeconds: time }), env);
        expect(response.status).toBe(202);
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ schema: 'youtick.livepeer-webhook-queue.v1', provider: 'stream', signed_time_ms: String(time * 1000) });
        const ack = vi.fn();
        const retry = vi.fn();
        await handler.queue({ messages: [{ body: sent[0], ack, retry }] } as unknown as MessageBatch<unknown>, env);
        expect(ack).toHaveBeenCalledOnce();
        expect(retry).not.toHaveBeenCalled();
        expect(jobRequests[0].headers.get('X-YouTick-Provider')).toBe('stream');
        expect(jobRequests[0].headers.get('X-YouTick-Webhook-Time')).toBe(String(time * 1000));
        // A malformed optional field is a poison message (ACKed, never delivered).
        const poison = vi.fn();
        await handler.queue({ messages: [{ body: { ...(sent[0] as object), provider: 'studio' }, ack: poison, retry }] } as unknown as MessageBatch<unknown>, env);
        expect(poison).toHaveBeenCalledOnce();
        expect(jobRequests).toHaveLength(1);
    });

    it.each([
        ['a reservation budget below the cap', { STREAM_RESERVATION_SECONDS_BUDGET: '7199' }],
        ['a capacity below one cap', { STREAM_STORAGE_MINUTES_CAPACITY: '119' }],
    ])('treats %s as not configured', async (_case, overrides) => {
        const env = streamEnv(keys, overrides as Partial<Env>);
        const health = await (await handler.fetch(new Request('https://bridge.test/__health'), env)).json() as Record<string, unknown>;
        expect(health.streamConfigured).toBe(false);
        const consistent = await (await handler.fetch(new Request('https://bridge.test/__health'), streamEnv(keys, {
            STREAM_STORAGE_MINUTES_CAPACITY: '120', STREAM_RESERVATION_SECONDS_BUDGET: '7200',
        }))).json() as Record<string, unknown>;
        expect(consistent.streamConfigured).toBe(true);
    });
});

describe('Stream cron', () => {
    it('logs stream_storage_headroom every run and refreshes the health block', async () => {
        const run = await wired({ backend: { storageMinutes: 42 } });
        const logs: string[] = [];
        vi.spyOn(console, 'info').mockImplementation((line: string) => { logs.push(String(line)); });
        const pending: Promise<unknown>[] = [];
        await handler.scheduled({} as ScheduledController, run.env, { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as unknown as ExecutionContext);
        await Promise.all(pending);
        const headroom = logs.map((line) => JSON.parse(line)).find((line) => line.event === 'stream_storage_headroom');
        expect(headroom.details).toEqual({ totalStorageMinutes: 42, capacityMinutes: 1000, headroomMinutes: 958, uploadsThatFit: 7 });
        const status = await run.admission.fetch(new Request('https://object/internal/admission/stream-status'));
        expect(await status.json()).toMatchObject({ storageMinutesUsed: 42 });
    });

    it('does not read Stream when the flag is off', async () => {
        const run = await wired({ env: { MEDIA_PROVIDER_STREAM_ENABLED: 'false' } });
        const pending: Promise<unknown>[] = [];
        await handler.scheduled({} as ScheduledController, run.env, { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as unknown as ExecutionContext);
        await Promise.all(pending);
        expect(run.calls((call) => call.url.startsWith(API))).toHaveLength(0);
    });
});
