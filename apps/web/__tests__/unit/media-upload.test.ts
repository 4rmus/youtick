import streamProfile from '../../../../protocol/paid-media-v1/stream-profile.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tus = vi.hoisted(() => ({
    autoComplete: true,
    abort: vi.fn(),
    instances: [] as Array<{
        options: Record<string, unknown>;
        started: boolean;
    }>,
}));
vi.mock('tus-js-client', () => ({
    Upload: class {
        options: Record<string, unknown>;
        started = false;

        constructor(_file: File, options: Record<string, unknown>) {
            this.options = options;
            tus.instances.push(this);
        }

        start() {
            this.started = true;
            if (tus.autoComplete) (this.options.onSuccess as (() => void) | undefined)?.();
        }

        async abort(terminate: boolean) { tus.abort(terminate); }
    },
}));

vi.mock('@/lib/constants', () => ({
    APP_CONFIG: {
        publicAppUrl: 'https://app.youtick.net',
        mediaBridgeUrl: 'https://bridge.youtick.net',
    },
    FEATURE_FLAGS: { enableStream: true },
    MEDIA_UPLOAD_POLICY: {
        paidSourceMaxBytes: 20_000_000_000,
        mediaTusChunkBytes: 32 * 1024 * 1024,
    },
    GAS_CONSTANTS: { mediumGas: 100_000_000_000_000n },
    NEAR_CONFIG: {
        marketContractId: 'market.testnet',
        usdcContractId: 'usdc.testnet',
    },
    NEAR_NETWORK: 'testnet',
}));

import { KeyPair } from 'near-api-js';
import {
    persistMediaJobSessionKey,
    advanceMediaUploadDraftStage, cancelMediaUpload, clearMediaUploadDraft,
    fingerprintMediaSource, heartbeatMediaUploadLease, MediaAdmissionDeniedError,
    parseMediaPriceUsdc, preflightMediaUpload,
    requestMediaUploadIntent, readMediaUploadDraft, uploadMediaSource, validateMediaSourceFile,
    writeMediaUploadDraft, type MediaUploadIntent,
} from '@/lib/media-upload';

const profile = { profileId: 'paid-media-v1', profileConfigSha256: streamProfile.stream.hash };
function provisionJobSession(jobId = 'job-001') {
    const keyPair = KeyPair.fromRandom('ed25519');
    persistMediaJobSessionKey('creator.testnet', jobId, keyPair, String(Date.now() + 3600000));
    return keyPair.getPublicKey().toString();
}
const SOURCE_BYTES = 20 * 1024 * 1024;
const SOURCE_FINGERPRINT = 'a'.repeat(64);
const INTENT: MediaUploadIntent = {
    schema: 'youtick.livepeer-upload-intent.v2',
    job_id: 'job-001',
    generation: 1,
    expected_source_bytes: String(SOURCE_BYTES),
    source_type: 'mp4',
    chunk_bytes: 32 * 1024 * 1024,
    tus_endpoint: 'https://upload.cloudflarestream.com/tus/upload-123',
    lease_id: '00000000-0000-4000-8000-000000000001',
    lease_expires_at_ms: '999999999999999',
    heartbeat_interval_ms: 5 * 60 * 1000,
    created: true,
};

describe('Media browser upload', () => {
    beforeEach(() => {
        tus.instances.length = 0;
        tus.autoComplete = true;
        tus.abort.mockClear();
        vi.restoreAllMocks();
        sessionStorage.clear();
        localStorage.clear();
    });

    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

    it('does not resurrect the heartbeat when its in-flight promise settles after upload completion', async () => {
        vi.useFakeTimers();
        tus.autoComplete = false;
        let release!: () => void;
        const heartbeat = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
        const file = new File(['video'], 'video.mp4', { type: 'video/mp4' });
        const transfer = uploadMediaSource(file, { ...INTENT, expected_source_bytes: '5' }, { heartbeat });
        await vi.advanceTimersByTimeAsync(INTENT.heartbeat_interval_ms);
        expect(heartbeat).toHaveBeenCalledOnce();
        (tus.instances[0].options.onSuccess as () => void)();
        await transfer;
        release();
        await vi.advanceTimersByTimeAsync(INTENT.heartbeat_interval_ms * 2);
        expect(heartbeat).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('aborts a transfer without deleting its TUS resource or scheduling more heartbeats', async () => {
        vi.useFakeTimers();
        tus.autoComplete = false;
        const controller = new AbortController();
        const heartbeat = vi.fn();
        const transfer = uploadMediaSource(new File(['video'], 'video.mp4', { type: 'video/mp4' }),
            { ...INTENT, expected_source_bytes: '5' }, { signal: controller.signal, heartbeat });
        const rejected = expect(transfer).rejects.toThrow('media_upload_aborted');
        controller.abort();
        await rejected;
        await vi.advanceTimersByTimeAsync(INTENT.heartbeat_interval_ms * 2);
        expect(tus.abort).toHaveBeenCalledWith(false);
        expect(heartbeat).not.toHaveBeenCalled();
    });

    it('only accepts the Stream descriptor and the exact Stream upload host', async () => {
        provisionJobSession();
        const input = { ...profile, accountId: 'creator.testnet', jobId: 'job-001', generation: 1,
            expectedSourceBytes: SOURCE_BYTES, sourceFingerprintSha256: SOURCE_FINGERPRINT, sourceType: 'mp4' as const };
        const mock = vi.fn();
        vi.stubGlobal('fetch', mock);
        await expect(requestMediaUploadIntent({ ...input, profileConfigSha256: '0'.repeat(64) })).rejects.toThrow('media_paid_job_conflict');
        await expect(requestMediaUploadIntent({ ...input, profileId: 'paid-media-livepeer-v1' })).rejects.toThrow('media_paid_job_conflict');
        expect(mock).not.toHaveBeenCalled();
        for (const endpoint of ['https://origin.livepeer.com/upload', 'https://upload.cloudflarestream.com.fake.test/tus',
            'https://user@upload.cloudflarestream.com/tus', 'http://upload.cloudflarestream.com/tus']) {
            mock.mockResolvedValueOnce(Response.json({ ...INTENT, tus_endpoint: endpoint }));
            await expect(requestMediaUploadIntent(input)).rejects.toThrow('invalid_media_upload_intent');
        }
        mock.mockResolvedValueOnce(Response.json(INTENT));
        await expect(requestMediaUploadIntent(input)).resolves.toMatchObject({ tus_endpoint: INTENT.tus_endpoint });
    });

    it('reads only bounded status for the same signed job without wallet or payment calls', async () => {
        provisionJobSession();
        const status = { job_id: 'job-001', generation: 1, state: 'PROVIDER_FAILED' };
        const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(status))
            .mockResolvedValueOnce(Response.json({ ...status, job_id: 'other-job' }));
        vi.stubGlobal('fetch', fetchMock);
        const input = {
            accountId: 'creator.testnet', jobId: 'job-001', generation: 1,
            expectedSourceBytes: SOURCE_BYTES, sourceFingerprintSha256: SOURCE_FINGERPRINT,
            ...profile, sourceType: 'mp4' as const, recovery: 'reconcile' as const,
        };
        await expect(requestMediaUploadIntent(input)).resolves.toEqual(status);
        await expect(requestMediaUploadIntent(input)).rejects.toThrow('media_upload_status_unavailable');
        expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).body.recovery).toBe('reconcile');
    });

    it('accepts pre-allocation states and rejects an ambiguous Stream creation on a status probe', async () => {
        provisionJobSession();
        const input = { ...profile, accountId: 'creator.testnet', jobId: 'job-001', generation: 1, recovery: 'reconcile' as const,
            expectedSourceBytes: SOURCE_BYTES, sourceFingerprintSha256: SOURCE_FINGERPRINT, sourceType: 'mp4' as const };
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        for (const state of ['AUTHORIZED', 'LEASED', 'CREATE_AMBIGUOUS']) {
            fetchMock.mockResolvedValueOnce(Response.json({ job_id: input.jobId, generation: 1, state }));
            const request = requestMediaUploadIntent(input);
            if (state === 'CREATE_AMBIGUOUS') await expect(request).rejects.toThrow('media_upload_status_unavailable');
            else await expect(request).resolves.toMatchObject({ state });
        }
    });

    it('signs a lease heartbeat with the same session-only upload key', async () => {
        provisionJobSession();
        const fetchMock = vi.fn().mockResolvedValue(Response.json({
            schema: 'youtick.livepeer-upload-lease.v1',
            job_id: INTENT.job_id,
            generation: INTENT.generation,
            lease_id: INTENT.lease_id,
            expires_at_ms: '999999999999999',
            heartbeat_interval_ms: INTENT.heartbeat_interval_ms,
        }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(heartbeatMediaUploadLease({
            accountId: 'creator.testnet',
            intent: INTENT,
        })).resolves.toBe('999999999999999');
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://bridge.youtick.net/v1/upload-heartbeats');
        const request = JSON.parse(String(init.body));
        expect(request.body).toEqual({
            job_id: INTENT.job_id,
            generation: INTENT.generation,
            lease_id: INTENT.lease_id,
        });
        expect(request.envelope).toMatchObject({
            route: '/v1/upload-heartbeats',
            resource: 'job:job-001:1',
        });
    });

    it('signs a non-refundable pre-provider cancellation with the job session key', async () => {
        const publicKey = provisionJobSession();
        const fetchMock = vi.fn().mockResolvedValue(Response.json({
            cancelled: true,
            duplicate: false,
            refundable: false,
        }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(cancelMediaUpload({
            accountId: 'creator.testnet',
            jobId: 'job-001',
            generation: 1,
        })).resolves.toBeUndefined();

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://bridge.youtick.net/v1/upload-cancellations');
        expect((init.headers as Record<string, string>)['X-Youtick-Signature'])
            .toMatch(/^[A-Za-z0-9+/]+=*$/);
        const request = JSON.parse(String(init.body));
        expect(request.body).toEqual({ job_id: 'job-001', generation: 1 });
        expect(request.envelope).toMatchObject({
            version: '2',
            route: '/v1/upload-cancellations',
            resource: 'job:job-001:1',
            session_public_key: publicKey,
        });
    });

    it.each(['http://localhost:3000', 'http://127.0.0.1:3000'])(
        'signs the exact local origin %s used by the configured runtime',
        async (origin) => {
            const originalWindow = globalThis.window;
            globalThis.window = { location: { origin } } as Window & typeof globalThis;
            try {
                provisionJobSession();
                const fetchMock = vi.fn().mockResolvedValue(Response.json(INTENT, { status: 201 }));
                vi.stubGlobal('fetch', fetchMock);

                await requestMediaUploadIntent({
            ...profile,
                    accountId: 'creator.testnet',
                    jobId: 'job-001',
                    generation: 1,
                    expectedSourceBytes: SOURCE_BYTES,
                    sourceFingerprintSha256: SOURCE_FINGERPRINT,
                    sourceType: 'mp4',
                });

                const request = JSON.parse(fetchMock.mock.calls[0][1].body as string);
                expect(request.envelope.origin).toBe(origin);
            } finally {
                globalThis.window = originalWindow;
                vi.unstubAllGlobals();
            }
        },
    );

    it('checks upload admission without creating a reservation', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(Response.json({ available: true }))
            .mockResolvedValueOnce(Response.json({ error: 'admission_closed' }, { status: 503 }));
        vi.stubGlobal('fetch', fetchMock);
        const input = {
            accountId: 'creator.testnet',
            jobId: 'job-preflight',
            generation: 1,
            expectedSourceBytes: SOURCE_BYTES,
        };

        await expect(preflightMediaUpload(input)).resolves.toBeUndefined();
        expect(fetchMock).toHaveBeenNthCalledWith(
            1,
            'https://bridge.youtick.net/v1/upload-preflight',
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({
                    creator_id: 'creator.testnet',
                    job_id: 'job-preflight',
                    generation: 1,
                    expected_source_bytes: String(SOURCE_BYTES),
                }),
            }),
        );
        await expect(preflightMediaUpload(input)).rejects.toThrow('admission_closed');
    });

    it('keeps the admission_denied code and carries the Bridge reason and retry time', async () => {
        const input = { accountId: 'creator.testnet', jobId: 'job-preflight', generation: 1, expectedSourceBytes: SOURCE_BYTES };
        const deny = (body: Record<string, unknown>) => vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status: 409 })));
        deny({ error: 'admission_denied', reason: 'active_upload', retry_at_ms: 1_790_841_127_708 });
        const active = await preflightMediaUpload(input).catch((error: unknown) => error);
        expect(active).toBeInstanceOf(MediaAdmissionDeniedError);
        expect(active).toMatchObject({ message: 'admission_denied', reason: 'active_upload', retryAtMs: 1_790_841_127_708 });
        deny({ error: 'admission_denied' });
        await expect(preflightMediaUpload(input)).rejects.toMatchObject({ message: 'admission_denied', reason: null, retryAtMs: null });
        // Stream-only V2 Bridge: the platform-wide reservation budget, without a retry time.
        deny({ error: 'admission_denied', reason: 'reservation_budget' });
        await expect(preflightMediaUpload(input)).rejects.toMatchObject({ message: 'admission_denied', reason: 'reservation_budget', retryAtMs: null });
        deny({ error: 'admission_denied', reason: 'something_new', retry_at_ms: 'soon' });
        await expect(preflightMediaUpload(input)).rejects.toMatchObject({ reason: null, retryAtMs: null });
    });

    it('accepts exact 20 GB and rejects one byte more before bridge use', async () => {
        provisionJobSession('job-max');
        const exactIntent = {
            ...INTENT,
            job_id: 'job-max',
            expected_source_bytes: '20000000000',
        };
        const fetchMock = vi.fn<(
            input: RequestInfo | URL,
            init?: RequestInit,
        ) => Promise<Response>>().mockResolvedValue(Response.json(exactIntent, { status: 201 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(requestMediaUploadIntent({
            ...profile,
            accountId: 'creator.testnet',
            jobId: 'job-max',
            generation: 1,
            expectedSourceBytes: 20_000_000_000,
            sourceFingerprintSha256: SOURCE_FINGERPRINT,
            sourceType: 'mp4',
        })).resolves.toEqual(exactIntent);
        await expect(requestMediaUploadIntent({
            ...profile,
            accountId: 'creator.testnet',
            jobId: 'job-too-large',
            generation: 1,
            expectedSourceBytes: 20_000_000_001,
            sourceFingerprintSha256: SOURCE_FINGERPRINT,
            sourceType: 'mp4',
        })).rejects.toThrow('source_limit_exceeded');
        await expect(requestMediaUploadIntent({
            ...profile,
            accountId: 'creator.testnet',
            jobId: 'job-max',
            generation: 1,
            expectedSourceBytes: 20_000_000_000,
            sourceFingerprintSha256: 'not-a-fingerprint',
            sourceType: 'mp4',
        })).rejects.toThrow('invalid_source_fingerprint');
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it('accepts the bounded Media source formats and exact micro-USDC prices', () => {
        const formats = [
            ['video.mp4', 'video/mp4', 'mp4'],
            ['video.mov', 'video/quicktime', 'mov'],
            ['video.avi', 'video/x-msvideo', 'avi'],
            ['video.webm', 'video/webm', 'webm'],
            ['video.wmv', 'video/x-ms-wmv', 'wmv'],
            ['video.mkv', 'video/x-matroska', 'mkv'],
            ['video.flv', 'video/x-flv', 'flv'],
        ] as const;
        for (const [name, type, sourceType] of formats) {
            expect(validateMediaSourceFile({ name, size: 1, type })).toEqual({ ok: true, sourceType });
        }
        expect(validateMediaSourceFile({ size: 0, type: 'video/mp4' }))
            .toEqual({ ok: false, error: 'empty_file' });
        expect(validateMediaSourceFile({ size: 20_000_000_001, type: 'video/mp4' }))
            .toEqual({ ok: false, error: 'source_limit_exceeded' });
        expect(validateMediaSourceFile({ name: 'video.mp4', size: 1, type: 'video/quicktime' }))
            .toEqual({ ok: false, error: 'unsupported_video_type' });
        expect(validateMediaSourceFile({ name: 'video.mpeg', size: 1, type: 'video/mpeg' }))
            .toEqual({ ok: false, error: 'unsupported_video_type' });
        expect(parseMediaPriceUsdc('2')).toBe('2000000');
        expect(parseMediaPriceUsdc('2.000001')).toBe('2000001');
        expect(() => parseMediaPriceUsdc('1.999999')).toThrow('invalid_ticket_price');
        expect(() => parseMediaPriceUsdc('2.0000001')).toThrow('invalid_ticket_price');
    });

    it('restores only the same fingerprinted file and job after a wallet redirect', async () => {
        const file = new File(['video'], 'video.mp4', { type: 'video/mp4', lastModified: 123 });
        const draft = {
            schema: 'youtick.stream-ui-draft.v2' as const,
            stage: 'payment_pending' as const,
            jobId: 'job-001',
            title: 'Paid video',
            price: '2.00',
            sourceBytes: file.size,
            sourceName: file.name,
            sourceLastModified: file.lastModified,
            // Recorded by the deployed client before the Stream Bridge upgrade.
            sourceFingerprintSha256: '59aacbe7d77dd5d32d18cccabf743cb9bf0b072ec08dfc87553bca307dabe731',
        };
        expect(await fingerprintMediaSource(file)).toBe(draft.sourceFingerprintSha256);
        writeMediaUploadDraft('creator.testnet', draft);

        await expect(readMediaUploadDraft('creator.testnet', file)).resolves.toEqual(draft);
        advanceMediaUploadDraftStage('creator.testnet', 'job-001', 'upload_ready');
        advanceMediaUploadDraftStage('creator.testnet', 'job-001', 'authorized');
        await expect(readMediaUploadDraft('creator.testnet', file)).resolves.toEqual({
            ...draft,
            stage: 'upload_ready',
        });
        writeMediaUploadDraft('creator.testnet', draft);
        await expect(readMediaUploadDraft('creator.testnet', file)).resolves.toEqual({
            ...draft,
            stage: 'upload_ready',
        });
        await expect(readMediaUploadDraft(
            'creator.testnet',
            new File(['other'], 'other.mp4', { type: 'video/mp4', lastModified: 456 }),
        )).resolves.toBeNull();
        await expect(readMediaUploadDraft(
            'creator.testnet',
            new File(['other'], 'video.mp4', { type: 'video/mp4', lastModified: 123 }),
        )).resolves.toBeNull();
        clearMediaUploadDraft('creator.testnet');
        await expect(readMediaUploadDraft('creator.testnet', file)).resolves.toBeNull();
    });

    it('uses one sequential 32 MiB TUS stream and does not retry an offset conflict', async () => {
        const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const sourceBytes = 80 * 1024 * 1024;
        const file = new File([new Uint8Array(sourceBytes)], 'video.mp4', { type: 'video/mp4' });
        const onProgress = vi.fn();

        await uploadMediaSource(file, {
            ...INTENT,
            expected_source_bytes: String(sourceBytes),
        }, { onProgress });

        const instance = tus.instances[0];
        expect(instance.started).toBe(true);
        expect(instance.options.uploadUrl).toBe(INTENT.tus_endpoint);
        expect(instance.options.endpoint).toBeUndefined();
        expect(instance.options.storeFingerprintForResuming).toBe(false);
        expect(instance.options.chunkSize).toBe(32 * 1024 * 1024);
        expect(instance.options.parallelUploads).toBe(1);
        // About 100 s of retries, so a short connection drop does not end a paid upload.
        const retryDelays = instance.options.retryDelays as number[];
        expect(retryDelays[0]).toBe(0);
        expect(retryDelays.reduce((sum, delay) => sum + delay, 0)).toBeGreaterThanOrEqual(90_000);
        expect(log.mock.calls.map(([value]) => JSON.parse(String(value))))
            .toContainEqual(expect.objectContaining({
                phase: 'source_transfer', outcome: 'completed', sourceBytes, durationMs: expect.any(Number),
            }));
        expect(JSON.stringify(log.mock.calls)).not.toContain(INTENT.tus_endpoint);
        expect(file.size % Number(instance.options.chunkSize)).toBe(16 * 1024 * 1024);
        (instance.options.onProgress as (uploaded: number, total: number) => void)(12, 34);
        expect(onProgress).toHaveBeenCalledWith(12, 34);
        const shouldRetry = instance.options.onShouldRetry as (error: unknown) => boolean;
        const error = (status: number) => ({
            originalResponse: { getStatus: () => status },
        });
        expect(shouldRetry(error(409))).toBe(false);
        expect(shouldRetry(error(503))).toBe(true);
        expect(shouldRetry(error(0))).toBe(true);
        expect(shouldRetry(error(423))).toBe(true);
        expect(shouldRetry(error(400))).toBe(false);

        await expect(uploadMediaSource(
            new File(['video'], 'video.mov', { type: 'video/quicktime' }),
            { ...INTENT, expected_source_bytes: '5' },
        )).rejects.toThrow('invalid_media_upload');
    });

});
