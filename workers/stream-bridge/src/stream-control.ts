import { BRIDGE_SCHEMA, INTERNAL_WEBHOOK_PATH } from './storage-compatibility';
import { MEDIA_WIRE } from '../../../protocol/paid-media-v1/compatibility';
import type { CreateUploadResult, NormalizedWebhookEvent } from './media-provider';
import {
    MEDIA_PROVIDER_HEADER,
    MEDIA_WEBHOOK_TIME_HEADER,
    mediaProviderKind,
} from './media-provider';
import {
    CloudflareStreamProvider,
    STREAM_TUS_URL_LIFETIME_MS,
    STREAM_UPLOAD_EXPIRY_MS,
} from './cloudflare-stream-provider';
import { assertDurableObjectRecordCapacity } from './durable-object-capacity';
import {
    isProcessingEvent,
    isProviderFailureEvent,
    isReadinessEvent,
    synthesizedProviderEvent,
} from './provider-webhook';
import { expirePaymentRateLimit, paymentRateLimit } from './payments';
import type { Env } from './env';
import type { JobRecord, StudioIntent, ReconcileRecord, OutboxRecord, AdmissionRecord, AdmissionLease } from './types';
import {
    MAX_CONTROL_BODY_BYTES,
    STREAM_DEFAULT_STUCK_TIMEOUT_MS,
    JOB_KEY,
    STUDIO_INTENT_KEY,
    RECONCILE_KEY,
    RECONCILE_HEALTHY_INTERVAL_MS,
    ADMISSION_KEY,
    ADMISSION_LEASE_HEARTBEAT_MS,
} from './constants';
import {
    formatLog,
    readJsonObject,
    sha256Hex,
    errorStatus,
    safeErrorCode,
    json,
} from './helpers';
import {
    isMarketV2, operatorSigners, streamStuckTimeoutMs, creatorAllowed, directStreamEventsReady, requiresDirectStreamEvents,
} from './config';
import { DIRECT_STREAM_WAKE } from './direct-stream-events';
import {
    readFinalMediaJob,
} from './near-rpc';
import {
    enforceAccountRateLimit,
    uploadDeadlineExpired,
} from './request-limits';
import { mediaProvider, jobProviderKind } from './provider-registry';
import { ensureReconcileScheduled, scheduleReconcile, scheduleAlarmNoLaterThan } from './alarm-schedule';
import {
    parseUploadIntentRequest,
    parseUploadHeartbeatRequest,
    parseUploadCancellationRequest,
    verifyControlSignature,
} from './control-requests';
import {
    recordStreamSignal,
    readStreamAdmissionStatus,
    requestAdmission,
    heartbeatAdmissionLease,
    updateAdmission,
    preflightAdmission,
    reserveAdmission,
    markAdmission,
    heartbeatAdmission,
    maintainAdmissionLifecycle,
    reopenAdmission,
    readAdmissionStatus,
} from './admission';
import {
    parseOutboxInput,
    sameOutbox,
    parseMarkWatchedInput,
    processMarkWatchedOutbox,
    archiveVoidedWatch,
    checkPendingWatches,
    parseReleaseExpiredInput,
    processReleaseExpiredOutbox,
    parseSuspendSalesInput,
    parseFinalizeInput,
    processFinalizeOutbox,
    processSuspendSalesOutbox,
} from './operator-outbox';
import {
    readOperatorOutboxStatus,
    startOperatorOutboxArchiveScan,
    advanceOperatorArchiveScan,
} from './operator-archive-scan';
import {
    reconcilePublishedJob,
    persistUploadVerificationResult,
    verifyReadyProviderAsset,
} from './reconcile';
import {
    logJobStateTransition,
    transitionJob,
    uploadIntentResponse,
    requireHeartbeatChainJob,
    requireCancellationChainJob,
    requireExactChainJob,
    jobRecord,
    sameJob,
} from './job-state';
import {
    streamUploadOverflowed,
    trackStreamProgress,
    terminateStreamJob,
    readStreamStorage,
    purgeExpiredWebhookDedup,
    purgeExpiredControlNonces,
    scheduleTerminalArchive,
    advanceTerminalArchive,
    advanceFinalization,
} from './upload-job-lifecycle';

// Bounded Stream poll: every 5 minutes while the creator uploads, every minute while processing.
const STREAM_UPLOAD_POLL_MS = 5 * 60 * 1000;
const STREAM_PROCESSING_POLL_MS = 60 * 1000;

export class StreamControl {
    private operatorTail = Promise.resolve();
    private lastDirectWake = 0;
    private readonly watchTails = new Map<number, Promise<void>>();

    constructor(
        private readonly state: DurableObjectState,
        private readonly env: Env,
    ) {}

    // A ticket always waits behind its own key. Maintenance and non-watch work
    // wait for all signers and block new watches until the shared state is safe.
    private enqueueOperator<T>(task: () => Promise<T>, lane?: number): Promise<T> {
        const ready = lane === undefined ? Promise.all([this.operatorTail, ...this.watchTails.values()])
            : this.watchTails.get(lane) ?? this.operatorTail;
        const run = ready.then(task);
        const tail = run.then(() => undefined, () => undefined);
        if (lane === undefined) {
            this.watchTails.clear();
            this.operatorTail = tail;
        } else this.watchTails.set(lane, tail);
        return run;
    }

    async alarm(): Promise<void> {
        return this.enqueueOperator(() => this.advanceAlarm());
    }

    private async advanceAlarm(): Promise<void> {
        if (!isMarketV2(this.env)) return;
        if (await expirePaymentRateLimit(this.state)) return;
        if (await this.state.storage.get<AdmissionRecord>(ADMISSION_KEY)) {
            await maintainAdmissionLifecycle(this.state);
            return;
        }
        await purgeExpiredControlNonces(this.state);
        await purgeExpiredWebhookDedup(this.state);
        const job = await this.state.storage.get<JobRecord>(JOB_KEY);
        if (!job) await checkPendingWatches(this.state, this.env);
        if (await advanceOperatorArchiveScan(this.state, this.env)) return;
        if (job && (job.provider !== 'stream' || job.network !== this.env.NEAR_NETWORK
            || job.contractId !== this.env.MARKET_CONTRACT_ID)) return;
        if (job?.terminalArchive
            && job.terminalArchive.status !== 'COMMITTED'
            && this.env.UPLOAD_JOB_ARCHIVE_ENABLED === 'true') {
            if (job.terminalArchive.nextAttemptAtMs > Date.now()) {
                await this.state.storage.setAlarm(job.terminalArchive.nextAttemptAtMs);
                return;
            }
            await advanceTerminalArchive(this.state, this.env, job);
            return;
        }
        if (!job) return;
        if (requiresDirectStreamEvents(this.env) && !directStreamEventsReady(this.env)) {
            await scheduleReconcile(this.state, Date.now() + RECONCILE_HEALTHY_INTERVAL_MS);
            return;
        }
        if (this.env.MEDIA_BRIDGE_ENABLED !== 'true') {
            // Only the reviewed paid job may use its existing alarm in a recovery release.
            if (this.env.MEDIA_PUBLICATION_RECOVERY_SHA256 && job.publication?.job_id === job.jobId
                && ['FINALIZE_RETRY', 'FINALIZE_QUEUED'].includes(job.state) && !uploadDeadlineExpired(job)
                && await sha256Hex(job.jobId) === this.env.MEDIA_PUBLICATION_RECOVERY_SHA256) {
                await advanceFinalization(this.state, this.env, job);
                return;
            }
            await scheduleReconcile(this.state, Date.now() + RECONCILE_HEALTHY_INTERVAL_MS);
            return;
        }
        if (!job.publication) {
            if (job.providerVerification && ['UPLOAD_READY', 'UPLOADING', 'PROCESSING'].includes(job.state)) {
                const event = await synthesizedProviderEvent({
                    provider: jobProviderKind(job), event: 'processing', assetId: job.assetId!, phase: 'ready',
                    nowMs: Date.now(),
                }, sha256Hex);
                await this.handleProviderEvent(event, await this.state.storage.get<JobRecord>(JOB_KEY));
                return;
            }
            await this.pollStreamUpload(job);
            return;
        }
        if (job.state === 'FINALIZE_RETRY'
            && job.finalizeRetry
            && job.finalizeRetry.nextAttemptAtMs > Date.now()) {
            await scheduleReconcile(this.state, job.finalizeRetry.nextAttemptAtMs);
            return;
        }
        if (['READY_VERIFIED', 'FINALIZE_QUEUED', 'FINALIZE_RETRY'].includes(job.state)) {
            await advanceFinalization(this.state, this.env, job);
            return;
        }
        if (job.state !== 'ONCHAIN_PUBLISHED') return;
        await reconcilePublishedJob(this.state, this.env, job);
    }

    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        try {
            if (!isMarketV2(this.env)) return json({ error: 'not_found' }, 404);
            if (request.method === 'POST' && url.pathname === '/v1/upload-intents') {
                return await this.reserveUploadIntent(request);
            }
            if (request.method === 'POST' && url.pathname === '/v1/upload-heartbeats') {
                return await this.heartbeatUploadLease(request);
            }
            if (request.method === 'POST' && url.pathname === '/v1/upload-cancellations') {
                return await this.enqueueOperator(() => this.cancelUpload(request));
            }
            if (request.method === 'POST' && this.env.DIRECT_LOGIN_ENABLED === 'true'
                && (url.pathname === '/internal/report-nonce' || url.pathname === '/internal/studio-playback-nonce')) {
                const { salt, expiresAtMs } = await request.json<{ salt: string; expiresAtMs: number }>();
                if (!/^[a-f0-9]{32}$/.test(salt) || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now()
                    || expiresAtMs > Date.now() + 360_000) return json({ error: 'invalid_request' }, 400);
                const accepted = await this.state.storage.transaction(async tx => {
                    if (await tx.get('nonce:' + salt)) return false;
                    await tx.put('nonce:' + salt, { expiresAtMs });
                    return true;
                });
                if (!accepted) return json({ error: 'report_replayed' }, 401);
                await scheduleAlarmNoLaterThan(this.state, expiresAtMs);
                return json({ accepted: true });
            }
            if (request.method === 'POST' && url.pathname === '/internal/outbox') {
                return await this.enqueueOutbox(request);
            }
            if (request.method === 'POST' && url.pathname === DIRECT_STREAM_WAKE && directStreamEventsReady(this.env)) {
                const hint = await readJsonObject(request);
                return await this.enqueueOperator(() => this.wakeDirectUpload(hint));
            }
            if (request.method === 'POST' && url.pathname === INTERNAL_WEBHOOK_PATH
                && !requiresDirectStreamEvents(this.env)) {
                return await this.handleStreamWebhook(request);
            }
            if (request.method === 'POST' && url.pathname === '/internal/finalize') {
                return await this.enqueueOperator(() => this.finalizePublication(request));
            }
            if (request.method === 'POST' && url.pathname === '/internal/mark-watched') {
                const input = await parseMarkWatchedInput(await readJsonObject(request));
                const lane = parseInt(input.ticketId.slice(-8), 16) % operatorSigners(this.env).length;
                return await this.enqueueOperator(() => processMarkWatchedOutbox(this.state, this.env, input, lane), lane);
            }
            if (request.method === 'POST' && url.pathname === '/internal/release-expired') {
                return await this.enqueueOperator(() => this.releaseExpired(request));
            }
            if (request.method === 'POST' && url.pathname === '/internal/suspend-sales') {
                return await this.enqueueOperator(() => this.suspendSales(request));
            }
            if (request.method === 'POST' && url.pathname === '/internal/admission/reserve') {
                return await reserveAdmission(this.state, this.env, await readJsonObject(request));
            }
            if (request.method === 'POST' && url.pathname === '/internal/admission/preflight') {
                return await preflightAdmission(this.state, this.env, await readJsonObject(request));
            }
            if (request.method === 'POST' && url.pathname === '/internal/admission/mark') {
                return await markAdmission(this.state, await readJsonObject(request));
            }
            if (request.method === 'POST' && url.pathname === '/internal/admission/stream-signal') {
                return await recordStreamSignal(this.state, await readJsonObject(request));
            }
            if (request.method === 'GET' && url.pathname === '/internal/admission/stream-status') {
                return await readStreamAdmissionStatus(this.state, this.env);
            }
            if (request.method === 'POST' && url.pathname === '/internal/admission/heartbeat') {
                return await heartbeatAdmission(this.state, await readJsonObject(request));
            }
            if (request.method === 'POST' && url.pathname === '/internal/payment-rate-limit') {
                return await paymentRateLimit(this.state, request);
            }
            if (request.method === 'POST' && url.pathname === '/internal/admission/reopen') {
                return await reopenAdmission(this.state, await readJsonObject(request));
            }
            if (request.method === 'GET' && url.pathname === '/internal/admission/queue-count') {
                const record = await this.state.storage.get<AdmissionRecord>(ADMISSION_KEY);
                const reservations = record?.reservations;
                if (record?.schema !== BRIDGE_SCHEMA.admission || !reservations || typeof reservations !== 'object'
                    || Array.isArray(reservations)) return json({ error: 'queue_unavailable' }, 503);
                const held = record.stream?.reservations;
                if (record.stream && (!held || typeof held !== 'object' || Array.isArray(held))) return json({ error: 'queue_unavailable' }, 503);
                const active = new Set([...Object.keys(reservations), ...Object.keys(held ?? {})]);
                return json({ activeUploads: active.size });
            }
            if (request.method === 'GET' && url.pathname === '/internal/admission/status') {
                return await readAdmissionStatus(this.state, this.env);
            }
            if (request.method === 'POST' && url.pathname === '/internal/archive-voided-watch') {
                return await this.enqueueOperator(() => archiveVoidedWatch(this.state, this.env,
                    '9212c3a7ef7802310eb7b024b2c3a15cc51c5df2e7c0026f0b0f46f9b3a272d0'));
            }
            if (request.method === 'GET' && url.pathname === '/internal/operator-outbox/status') {
                const inspect = url.search === '?inspect' && this.env.VIDEO_ENVIRONMENT === 'v2-testnet'
                    && this.env.NEAR_NETWORK === 'testnet' && this.env.MEDIA_BRIDGE_ENABLED === 'false';
                // The protected 261215 queue check must find the original operator, even with zero pending work.
                if (inspect && this.env.MARKET_CONTRACT_ID === 'v2-market-261215.youtick-dev-v3.testnet') {
                    const receipt = await this.state.storage.get<{ digest: string; records: unknown[] }>('operator:reconciliation:50030009519');
                    if (receipt?.digest !== 'db2d6cf3aca2cb9e489307eeb9e5a15e0636f625da23c172329eb85b95b9520e'
                        || !Array.isArray(receipt.records) || receipt.records.length !== 4) {
                        return json({ error: 'queue_unavailable' }, 503);
                    }
                }
                return await readOperatorOutboxStatus(this.state, inspect ? this.env : undefined);
            }
            if (request.method === 'POST'
                && url.pathname === '/internal/operator-outbox/archive-scan') {
                return await startOperatorOutboxArchiveScan(this.state, this.env);
            }
            return json({ error: 'not_found' }, 404);
        } catch (error) {
            const code = safeErrorCode(error);
            console.error(formatLog('media_control_request_failed', { code }));
            return json({
                error: code,
            }, errorStatus(code));
        }
    }

    // Only a signed, paid upload can have a matching Studio intent and a reserved Stream UID.
    // Never pass event payloads to webhook handling or use them to set lifecycle state.
    private async wakeDirectUpload(hint: Record<string, unknown>): Promise<Response> {
        const job = await this.state.storage.get<JobRecord>(JOB_KEY);
        if (!job || job.network !== this.env.NEAR_NETWORK || job.contractId !== this.env.MARKET_CONTRACT_ID
            || job.jobId !== hint.jobId || job.generation !== hint.generation || job.provider !== 'stream'
            || !job.assetId || job.assetId !== hint.assetId || job.playbackId !== job.assetId
            || job.projectId !== this.env.STREAM_ACCOUNT_ID || !creatorAllowed(this.env, job.creator)
            || job.publication || job.providerVerification || uploadDeadlineExpired(job)
            || !['UPLOAD_READY', 'UPLOADING', 'PROCESSING'].includes(job.state)) return new Response(null, { status: 204 });
        const intent = await this.state.storage.get<StudioIntent>(STUDIO_INTENT_KEY);
        const now = Date.now();
        if (intent && intent.expiresAtMs > now && now - this.lastDirectWake >= 5_000) {
            await scheduleAlarmNoLaterThan(this.state, now);
            this.lastDirectWake = now;
        }
        return new Response(null, { status: 204 });
    }

    private async reserveUploadIntent(request: Request): Promise<Response> {
        const startedAtMs = Date.now();
        const input = await parseUploadIntentRequest(request, this.env);
        await verifyControlSignature(request, input.envelope);
        const { job: chainJob } = await readFinalMediaJob(this.env, input.body.job_id);
        requireExactChainJob(input, chainJob);
        // Only a signature by the job's registered upload key may consume the creator's bucket.
        await enforceAccountRateLimit(this.env, '/v1/upload-intents', input.envelope.account_id);
        const candidate = jobRecord(input);
        // Pin the key and its exact authorization from this verified intent only. Webhooks,
        // heartbeats and provider status must never adopt a replacement key automatically.
        const studio = this.env.DIRECT_LOGIN_ENABLED === 'true' && this.env.NEAR_NETWORK === 'testnet'
            ? { digest: await sha256Hex(input.envelope.session_public_key + '\n' + chainJob.upload_key_expires_at_ms),
                expiresAtMs: Number(chainJob.upload_key_expires_at_ms) } : undefined;
        const result = await this.state.storage.transaction(async (transaction) => {
            const nonceKey = `nonce:${input.envelope.device_nonce}`;
            if (await transaction.get(nonceKey)) throw new Error('device_nonce_replayed');
            const existing = await transaction.get<JobRecord>(JOB_KEY);
            const keys = [nonceKey, JOB_KEY, RECONCILE_KEY];
            if (studio) keys.push(STUDIO_INTENT_KEY);
            await assertDurableObjectRecordCapacity(transaction, keys, 'upload_job');
            if (existing && !sameJob(existing, candidate)) throw new Error('reservation_conflict');
            if (!existing && input.body.recovery) throw new Error('provider_recovery_not_ready');
            if (!existing && this.env.MEDIA_NEW_UPLOADS_ENABLED !== 'true') throw new Error('admission_closed');
            if (studio) {
                const previous = await transaction.get<StudioIntent>(STUDIO_INTENT_KEY);
                if (previous && (previous.expiresAtMs > studio.expiresAtMs
                    || (previous.expiresAtMs === studio.expiresAtMs && previous.digest !== studio.digest))) {
                    throw new Error('on_chain_job_mismatch');
                }
                await transaction.put(STUDIO_INTENT_KEY, studio);
            }
            await transaction.put(nonceKey, { expiresAtMs: Number(input.envelope.expires_at_ms) });
            if (existing) return { record: existing, created: false };
            await transaction.put(JOB_KEY, candidate);
            return { record: candidate, created: true };
        });
        await scheduleAlarmNoLaterThan(this.state, Number(input.envelope.expires_at_ms));
        if (result.created) logJobStateTransition(null, candidate.state);

        let record = result.record;
        if (studio && record.publication && ['READY_VERIFIED', 'FINALIZE_QUEUED', 'FINALIZE_RETRY'].includes(record.state)) {
            await scheduleReconcile(this.state, Date.now());
        }
        if (input.body.recovery === 'reconcile') {
            await this.pollStreamUpload(record);
            record = await this.state.storage.get<JobRecord>(JOB_KEY) || record;
            if (!['UPLOAD_READY', 'UPLOADING', 'PROCESSING'].includes(record.state)) {
                await persistUploadVerificationResult(this.state);
                return json({ job_id: record.jobId, generation: record.generation, state: record.state });
            }
            const observation = await this.state.storage.get<ReconcileRecord>(RECONCILE_KEY);
            if (observation?.uploadReadFailed) throw new Error(observation.uploadErrorCode || 'provider_unavailable');
            return json({ job_id: record.jobId, generation: record.generation, state: record.state });
        }
        if (['UPLOAD_READY', 'UPLOADING'].includes(record.state)) {
            if (!record.leaseExpiresAtMs || record.leaseExpiresAtMs <= Date.now()) {
                const lease = await requestAdmission(this.env, record);
                record = {
                    ...record,
                    leaseId: lease.leaseId,
                    leaseExpiresAtMs: Math.min(
                        lease.expiresAtMs,
                        record.absoluteDeadlineAtMs ?? lease.expiresAtMs,
                    ),
                };
                await this.state.storage.put(JOB_KEY, record);
            }
            console.info(formatLog('upload_intent_control_completed', {
                outcome: 'REUSED',
                providerCalls: 0,
                latencyMs: Math.max(0, Date.now() - startedAtMs),
            }));
            return uploadIntentResponse(record, false);
        }
        if (!['AUTHORIZED', 'LEASED'].includes(record.state)) {
            throw new Error(['CREATE_PENDING', 'PROVIDER_CREATE_PENDING'].includes(record.state)
                ? 'provider_create_pending'
                : 'provider_create_ambiguous');
        }
        if (uploadDeadlineExpired(record)) throw new Error('admission_denied');
        if (this.env.MEDIA_PROVIDER_MUTATIONS_ENABLED !== 'true') {
            throw new Error('provider_mutations_disabled');
        }

        if (record.state === 'AUTHORIZED') {
            const lease = await requestAdmission(this.env, record, jobProviderKind(record) === 'stream'
                ? await readStreamStorage(this.env, record) : undefined);
            const leased = {
                ...transitionJob(record, 'LEASED'),
                leaseId: lease.leaseId,
                leaseExpiresAtMs: Math.min(
                    lease.expiresAtMs,
                    record.absoluteDeadlineAtMs ?? lease.expiresAtMs,
                ),
            };
            await this.state.storage.put(JOB_KEY, leased);
            logJobStateTransition(record.state, leased.state);
            record = leased;
        } else if (!record.leaseExpiresAtMs || record.leaseExpiresAtMs <= Date.now()) {
            const lease = await requestAdmission(this.env, record);
            record = {
                ...record,
                leaseId: lease.leaseId,
                leaseExpiresAtMs: Math.min(
                    lease.expiresAtMs,
                    record.absoluteDeadlineAtMs ?? lease.expiresAtMs,
                ),
            };
            await this.state.storage.put(JOB_KEY, record);
        }

        const pending = {
            ...transitionJob(record, 'PROVIDER_CREATE_PENDING'),
            providerCreate: {
                attempts: 1,
                lastAttemptAtMs: Date.now(),
                retryPolicy: 'RECONCILE_ONLY',
            },
        } satisfies JobRecord;
        await this.state.storage.put(JOB_KEY, pending);
        logJobStateTransition(record.state, pending.state);
        console.info(formatLog('upload_intent_control_completed', {
            outcome: 'CREATE_PENDING',
            providerCalls: 0,
            latencyMs: Math.max(0, Date.now() - startedAtMs),
        }));

        let provider: CreateUploadResult;
        try {
            provider = await mediaProvider(this.env, pending).createUpload({
                ...pending,
                uploadExpiresAtMs: Math.min(
                    Date.now() + STREAM_UPLOAD_EXPIRY_MS,
                    pending.absoluteDeadlineAtMs ?? Number.MAX_SAFE_INTEGER,
                ),
            });
        } catch (error) {
            const providerError = safeErrorCode(error);
            const errorCode = providerError === 'provider_admission_closed'
                ? 'provider_admission_closed'
                : providerError === 'provider_unavailable'
                    ? 'provider_unavailable'
                    : 'provider_create_ambiguous';
            const ambiguous = {
                ...transitionJob(pending, 'CREATE_AMBIGUOUS'),
                providerCreate: {
                    ...pending.providerCreate,
                    lastErrorCode: errorCode,
                    ambiguousAtMs: Date.now(),
                },
            } satisfies JobRecord;
            await this.state.storage.put(JOB_KEY, ambiguous);
            logJobStateTransition(pending.state, ambiguous.state);
            await updateAdmission(
                this.env,
                ambiguous,
                errorCode === 'provider_unavailable'
                    ? 'PROVIDER_UNAVAILABLE'
                    : 'CREATE_AMBIGUOUS',
            );
            if (errorCode === 'provider_admission_closed') {
                await updateAdmission(this.env, pending, 'AUTO_CLOSED');
            }
            throw new Error('provider_create_ambiguous');
        }
        const ready: JobRecord = {
            ...transitionJob(pending, 'UPLOAD_READY'),
            assetId: provider.assetId,
            playbackId: provider.playbackId,
            projectId: provider.projectId,
            tusEndpoint: provider.tusEndpoint,
            providerCreate: {
                ...pending.providerCreate,
                completedAtMs: Date.now(),
            },
        };
        if (uploadDeadlineExpired(ready) && jobProviderKind(ready) === 'stream') {
            await this.state.storage.put(JOB_KEY, ready);
            await terminateStreamJob(this.state, this.env, ready, 'UPLOAD_EXPIRED', 'job_expired');
            throw new Error('admission_denied');
        }
        if (uploadDeadlineExpired(ready)) {
            const expired = transitionJob(ready, 'UPLOAD_EXPIRED');
            await this.state.storage.put(JOB_KEY, expired);
            await updateAdmission(this.env, expired, 'UPLOAD_EXPIRED');
            throw new Error('admission_denied');
        }
        await this.state.storage.put(JOB_KEY, ready);
        logJobStateTransition(pending.state, ready.state);
        await updateAdmission(this.env, ready, 'UPLOAD_READY');
        if (jobProviderKind(ready) === 'stream') await scheduleAlarmNoLaterThan(this.state, Date.now() + STREAM_UPLOAD_POLL_MS);
        return uploadIntentResponse(ready, true);
    }

    /**
     * Bounded Stream poll (the V2 Bridge has no other poll): one GET per alarm for a job still
     * uploading or processing, plus one tus HEAD while Stream transcodes, so a lost webhook cannot
     * strand a job whose fee is spent and an overflow ends before readiness. Stops at a terminal
     * state; a pre-ready job ends at the tus URL's 24 h life.
     */
    private async pollStreamUpload(record: JobRecord): Promise<void> {
        if (!['UPLOAD_READY', 'UPLOADING', 'PROCESSING'].includes(record.state) || !record.assetId) return;
        const now = Date.now();
        const createdAtMs = record.providerCreate?.completedAtMs ?? record.createdAtMs;
        if (now >= createdAtMs + STREAM_TUS_URL_LIFETIME_MS) {
            await terminateStreamJob(this.state, this.env, record, 'UPLOAD_EXPIRED', 'provider_tus_url_expired');
            return;
        }
        const provider = mediaProvider(this.env, record) as CloudflareStreamProvider;
        const stillCurrent = async () => {
            if (this.env.DIRECT_STREAM_EVENTS_ENABLED !== 'true') return true;
            const current = await this.state.storage.get<JobRecord>(JOB_KEY);
            return current && sameJob(current, record) && current.state === record.state && current.assetId === record.assetId
                && current.projectId === record.projectId && current.playbackId === record.playbackId && current.provider === 'stream';
        };
        const nextPollAtMs = now + (record.state === 'PROCESSING' ? STREAM_PROCESSING_POLL_MS : STREAM_UPLOAD_POLL_MS);
        let video: Awaited<ReturnType<CloudflareStreamProvider['readVideo']>>;
        try {
            video = await provider.readVideo(record.assetId);
        } catch (error) {
            if (!await stillCurrent()) return;
            const code = safeErrorCode(error);
            if (code === 'provider_asset_missing') {
                await terminateStreamJob(this.state, this.env, record, 'PROVIDER_FAILED', code);
                return;
            }
            await scheduleReconcile(this.state, Math.min(nextPollAtMs, createdAtMs + STREAM_TUS_URL_LIFETIME_MS));
            return;
        }
        if (!await stillCurrent()) return;
        if (video.uid !== record.assetId || !video.route
            || video.route.jobId !== record.jobId || video.route.generation !== record.generation) {
            await terminateStreamJob(this.state, this.env, record, 'PROVIDER_FAILED', 'provider_identity_mismatch');
            return;
        }
        if (video.state === 'error') {
            await terminateStreamJob(this.state, this.env, record, 'PROVIDER_FAILED', video.errorReasonCode || 'ERR_UNKNOWN');
            return;
        }
        if (video.state === 'ready' && video.readyToStream) {
            await this.handleProviderEvent(await synthesizedProviderEvent({
                provider: 'stream', event: 'processing', assetId: record.assetId, phase: 'ready', nowMs: now,
            }, sha256Hex), record);
            const after = await this.state.storage.get<JobRecord>(JOB_KEY);
            if (after && ['UPLOAD_READY', 'UPLOADING', 'PROCESSING'].includes(after.state) && !after.providerVerification) {
                await scheduleReconcile(this.state, nextPollAtMs);
            }
            return;
        }
        const progress = { state: video.state, pctComplete: Number.isFinite(video.pctComplete) ? video.pctComplete : 0 };
        const tracked = trackStreamProgress(record, progress, now);
        if (['queued', 'inprogress', 'downloading'].includes(video.state)) {
            // Option A, early: an upload past its declared length (offset > length, the overflow
            // shape of 2026-10-21 F3b) is terminal as soon as a poll sees it, before Stream finishes
            // transcoding the extra bytes. Only that definitive shape ends the job here; every other
            // HEAD outcome is left to the ready proof, which fails closed.
            const overflowed = record.tusEndpoint && await streamUploadOverflowed(provider, record.tusEndpoint);
            if (!await stillCurrent()) return;
            if (overflowed) {
                await terminateStreamJob(this.state, this.env, tracked, 'PROVIDER_FAILED', 'provider_tus_state_invalid');
                return;
            }
            if (record.state !== 'PROCESSING') {
                const processing = transitionJob(tracked, 'PROCESSING');
                await this.state.storage.put(JOB_KEY, processing);
                logJobStateTransition(record.state, processing.state, record);
                await scheduleReconcile(this.state, now + STREAM_PROCESSING_POLL_MS);
                return;
            }
            if (tracked !== record) await this.state.storage.put(JOB_KEY, tracked);
            const stuckTimeoutMs = streamStuckTimeoutMs(this.env) ?? STREAM_DEFAULT_STUCK_TIMEOUT_MS;
            const lastProgressAtMs = tracked.streamProgress?.changedAtMs ?? tracked.stateChangedAtMs ?? now;
            if (now - lastProgressAtMs > stuckTimeoutMs) {
                // One authoritative read before a destructive decision: fail only if nothing moved.
                let confirm: Awaited<ReturnType<CloudflareStreamProvider['readVideo']>> | null = null;
                try {
                    confirm = await provider.readVideo(record.assetId);
                } catch {
                    confirm = null;
                }
                if (!await stillCurrent()) return;
                const unchanged = confirm !== null
                    && confirm.state === progress.state
                    && (Number.isFinite(confirm.pctComplete) ? confirm.pctComplete : 0) === progress.pctComplete;
                if (unchanged) {
                    console.warn(formatLog('provider_job_stuck', { state: video.state, stuckTimeoutMs }));
                    await terminateStreamJob(this.state, this.env, tracked, 'PROVIDER_FAILED', 'provider_job_stuck', { reason: 'stuck' });
                    return;
                }
                if (confirm) {
                    const moved = trackStreamProgress(tracked, {
                        state: confirm.state,
                        pctComplete: Number.isFinite(confirm.pctComplete) ? confirm.pctComplete : 0,
                    }, Date.now());
                    if (moved !== tracked) await this.state.storage.put(JOB_KEY, moved);
                }
                await scheduleReconcile(this.state, Date.now() + STREAM_PROCESSING_POLL_MS);
                return;
            }
        } else if (tracked !== record) {
            await this.state.storage.put(JOB_KEY, tracked);
        }
        if (video.state === 'pendingupload' && record.leaseExpiresAtMs !== undefined && record.leaseExpiresAtMs <= now) {
            // No heartbeat renewed the lease and nothing arrived: release the reservation now.
            await terminateStreamJob(this.state, this.env, record, 'UPLOAD_EXPIRED', 'lease_expired');
            return;
        }
        await scheduleReconcile(this.state, Math.min(nextPollAtMs, createdAtMs + STREAM_TUS_URL_LIFETIME_MS));
    }

    private async heartbeatUploadLease(request: Request): Promise<Response> {
        const input = await parseUploadHeartbeatRequest(request, this.env);
        await verifyControlSignature(request, input.envelope);
        const { job: chainJob } = await readFinalMediaJob(this.env, input.body.job_id);
        requireHeartbeatChainJob(input, chainJob);
        await enforceAccountRateLimit(this.env, '/v1/upload-heartbeats', input.envelope.account_id);
        const record = await this.state.storage.transaction(async (transaction) => {
            const nonceKey = `nonce:${input.envelope.device_nonce}`;
            if (await transaction.get(nonceKey)) throw new Error('device_nonce_replayed');
            const current = await transaction.get<JobRecord>(JOB_KEY);
            if (!current
                || current.jobId !== input.body.job_id
                || current.generation !== input.body.generation
                || current.leaseId !== input.body.lease_id
                || (current.absoluteDeadlineAtMs !== undefined
                    && current.absoluteDeadlineAtMs <= Date.now())
                || !['UPLOAD_READY', 'UPLOADING'].includes(current.state)) {
                throw new Error('admission_denied');
            }
            await assertDurableObjectRecordCapacity(
                transaction,
                [nonceKey, RECONCILE_KEY],
                'upload_job',
            );
            await transaction.put(nonceKey, { expiresAtMs: Number(input.envelope.expires_at_ms) });
            return current;
        });
        await scheduleAlarmNoLaterThan(this.state, Number(input.envelope.expires_at_ms));
        let lease: AdmissionLease;
        try {
            lease = await heartbeatAdmissionLease(this.env, record);
        } catch (error) {
            if (safeErrorCode(error) === 'admission_denied') {
                if (jobProviderKind(record) === 'stream') {
                    await terminateStreamJob(this.state, this.env, record, 'UPLOAD_EXPIRED', 'lease_expired');
                    throw error;
                }
                const expired = transitionJob(record, 'UPLOAD_EXPIRED');
                await this.state.storage.put(JOB_KEY, expired);
                logJobStateTransition(record.state, expired.state);
                await scheduleTerminalArchive(this.state, this.env, expired);
                await updateAdmission(this.env, expired, 'UPLOAD_EXPIRED');
            }
            throw error;
        }
        const uploading = transitionJob(record, 'UPLOADING');
        await this.state.storage.put(JOB_KEY, {
            ...uploading,
            leaseId: lease.leaseId,
            leaseExpiresAtMs: Math.min(
                lease.expiresAtMs,
                record.absoluteDeadlineAtMs ?? lease.expiresAtMs,
            ),
        });
        logJobStateTransition(record.state, uploading.state);
        return json({
            schema: MEDIA_WIRE.uploadLease,
            job_id: record.jobId,
            generation: record.generation,
            lease_id: lease.leaseId,
            expires_at_ms: String(Math.min(
                lease.expiresAtMs,
                record.absoluteDeadlineAtMs ?? lease.expiresAtMs,
            )),
            heartbeat_interval_ms: ADMISSION_LEASE_HEARTBEAT_MS,
        });
    }

    private async cancelUpload(request: Request): Promise<Response> {
        const input = await parseUploadCancellationRequest(request, this.env);
        await verifyControlSignature(request, input.envelope);
        const { job: chainJob } = await readFinalMediaJob(this.env, input.body.job_id);
        requireCancellationChainJob(input, chainJob);
        const result = await this.state.storage.transaction(async (transaction) => {
            const nonceKey = `nonce:${input.envelope.device_nonce}`;
            if (await transaction.get(nonceKey)) throw new Error('device_nonce_replayed');
            const current = await transaction.get<JobRecord>(JOB_KEY);
            if (!current
                || current.jobId !== input.body.job_id
                || current.generation !== input.body.generation
                || current.creator !== input.envelope.account_id) {
                throw new Error('upload_cancel_denied');
            }
            await assertDurableObjectRecordCapacity(
                transaction,
                [nonceKey, RECONCILE_KEY],
                'upload_job',
            );
            if (current.state === 'CANCELLED') {
                await transaction.put(nonceKey, { expiresAtMs: Number(input.envelope.expires_at_ms) });
                return { record: current, duplicate: true, fromState: current.state, releaseProvider: false };
            }
            // A Stream upload the creator gives up before its bytes are in frees the slot at once
            // (UID deleted, reservation released) instead of holding it until the lease lapses.
            // Once Stream has the bytes (PROCESSING and later) the job runs to its own end.
            if (['UPLOAD_READY', 'UPLOADING'].includes(current.state) && jobProviderKind(current) === 'stream') {
                await transaction.put(nonceKey, { expiresAtMs: Number(input.envelope.expires_at_ms) });
                return { record: current, duplicate: false, fromState: current.state, releaseProvider: true };
            }
            if (!['AUTHORIZED', 'LEASED'].includes(current.state)) {
                throw new Error('upload_cancel_denied');
            }
            const cancelled = transitionJob(current, 'CANCELLED');
            await transaction.put(nonceKey, { expiresAtMs: Number(input.envelope.expires_at_ms) });
            await transaction.put(JOB_KEY, cancelled);
            return { record: cancelled, duplicate: false, fromState: current.state, releaseProvider: false };
        });
        await scheduleAlarmNoLaterThan(this.state, Number(input.envelope.expires_at_ms));
        if (result.releaseProvider) {
            // Transition, UID delete, archive and admission release in one place with the other Stream exits.
            await terminateStreamJob(this.state, this.env, result.record, 'CANCELLED', 'creator_cancelled');
            return json({ cancelled: true, duplicate: false, refundable: false });
        }
        if (!result.duplicate) logJobStateTransition(result.fromState, result.record.state);
        await scheduleTerminalArchive(this.state, this.env, result.record);
        if (result.record.leaseId) await updateAdmission(this.env, result.record, 'CANCELLED');
        return json({ cancelled: true, duplicate: result.duplicate, refundable: false });
    }

    private async enqueueOutbox(request: Request): Promise<Response> {
        const input = parseOutboxInput(await readJsonObject(request));
        const key = `outbox:${input.idempotencyKey}`;
        const candidate: OutboxRecord = {
            schema: BRIDGE_SCHEMA.controlOutbox,
            state: 'PENDING',
            ...input,
            createdAtMs: Date.now(),
        };
        const result = await this.state.storage.transaction(async (transaction) => {
            const existing = await transaction.get<OutboxRecord>(key);
            if (existing) {
                if (!sameOutbox(existing, candidate)) throw new Error('outbox_conflict');
                return { record: existing, created: false };
            }
            await assertDurableObjectRecordCapacity(
                transaction,
                [key, RECONCILE_KEY],
                'upload_job',
            );
            await transaction.put(key, candidate);
            return { record: candidate, created: true };
        });
        return json({ ...result.record, created: result.created }, result.created ? 201 : 200);
    }

    // Raw bodies arrive from the ingress (already authenticated) or the Queue consumer; the
    // ingress names the adapter in MEDIA_PROVIDER_HEADER, the Queue path falls back to the job record.
    private async handleStreamWebhook(request: Request): Promise<Response> {
        const rawBody = new Uint8Array(await request.arrayBuffer());
        if (rawBody.byteLength > MAX_CONTROL_BODY_BYTES) throw new Error('control_body_too_large');
        const existing = await this.state.storage.get<JobRecord>(JOB_KEY);
        const kind = mediaProviderKind(request.headers.get(MEDIA_PROVIDER_HEADER));
        if (kind !== 'stream') throw new Error('invalid_webhook');
        const signedTime = request.headers.get(MEDIA_WEBHOOK_TIME_HEADER);
        const event = await mediaProvider(this.env, { provider: kind }).parseWebhook(
            rawBody,
            signedTime && /^[1-9][0-9]{0,15}$/.test(signedTime) ? { timestampMs: Number(signedTime) } : undefined,
        );
        return this.handleProviderEvent(event, existing);
    }

    private async handleProviderEvent(
        event: NormalizedWebhookEvent | null,
        existing: JobRecord | undefined,
    ): Promise<Response> {
        if (!event) {
            return json({ accepted: true, ignored: true }, 202);
        }
        if (!existing || event.assetId !== existing.assetId || event.provider !== jobProviderKind(existing)) {
            return json({ accepted: true, ignored: true }, 202);
        }
        if (uploadDeadlineExpired(existing)
            && !['UPLOAD_EXPIRED', 'PROVIDER_FAILED', 'CANCELLED', 'ONCHAIN_PUBLISHED']
                .includes(existing.state)) {
            if (jobProviderKind(existing) === 'stream') {
                await terminateStreamJob(this.state, this.env, existing, 'UPLOAD_EXPIRED', 'job_expired');
                return json({ accepted: true, expired: true }, 202);
            }
            const expired = transitionJob(existing, 'UPLOAD_EXPIRED');
            await this.state.storage.put(JOB_KEY, expired);
            await scheduleTerminalArchive(this.state, this.env, expired);
            await updateAdmission(this.env, expired, 'UPLOAD_EXPIRED');
            return json({ accepted: true, expired: true }, 202);
        }
        if (['PROVIDER_FAILED', 'UPLOAD_EXPIRED', 'CANCELLED'].includes(existing.state)) {
            return json({ accepted: true, ignored: true, terminal: true }, 202);
        }
        const providerFailed = isProviderFailureEvent(event);
        const readinessEvent = isReadinessEvent(event, existing.state);
        if (existing.state === 'ONCHAIN_PUBLISHED' && readinessEvent) {
            await updateAdmission(this.env, existing, 'ONCHAIN_PUBLISHED');
            await ensureReconcileScheduled(this.state);
            return json({ accepted: true, duplicate: true, finalized: true });
        }
        if (!readinessEvent) {
            if (existing.state === 'ONCHAIN_PUBLISHED') {
                await scheduleReconcile(this.state, Date.now());
                return json({ accepted: true, ignored: true, reconcile_triggered: true }, 202);
            }
            if (providerFailed && [
                'UPLOAD_READY',
                'UPLOADING',
                'PROCESSING',
                'READY_VERIFIED',
                'FINALIZE_QUEUED',
                'FINALIZE_RETRY',
                'PROVIDER_FAILED',
            ].includes(existing.state)) {
                if (jobProviderKind(existing) === 'stream') {
                    // The signed error webhook is terminal even while GET still reports inprogress.
                    await terminateStreamJob(this.state, this.env, existing, 'PROVIDER_FAILED', event.failureCode ?? 'ERR_UNKNOWN');
                    return json({ accepted: true, provider_failed: true });
                }
                const failed = transitionJob(existing, 'PROVIDER_FAILED');
                await this.state.storage.put(JOB_KEY, failed);
                logJobStateTransition(existing.state, failed.state, existing);
                await scheduleTerminalArchive(this.state, this.env, failed);
                await updateAdmission(this.env, failed, 'PROVIDER_FAILED');
                return json({ accepted: true, provider_failed: true });
            }
            const tracked = trackStreamProgress(existing, event.streamProgress, Date.now());
            if (['UPLOAD_READY', 'UPLOADING'].includes(existing.state)
                && isProcessingEvent(event)) {
                const processing = transitionJob(tracked, 'PROCESSING');
                await this.state.storage.put(JOB_KEY, processing);
                logJobStateTransition(existing.state, processing.state, existing);
                return json({ accepted: true, processing: true });
            }
            if (tracked !== existing) await this.state.storage.put(JOB_KEY, tracked);
            return json({ accepted: true, ignored: true }, 202);
        }
        if (jobProviderKind(existing) === 'stream' && existing.publication
            && ['READY_VERIFIED', 'FINALIZE_QUEUED', 'FINALIZE_RETRY'].includes(existing.state)) {
            // The byte proof is stored and the upload URL is gone: never re-verify; the alarm finalizes.
            return json({ accepted: true, duplicate: true, processing: true }, 202);
        }
        const dedupKey = `webhook:${event.digest}`;
        const seen = await this.state.storage.transaction(async (transaction) => {
            const duplicate = await transaction.get(dedupKey);
            if (!duplicate) {
                await assertDurableObjectRecordCapacity(
                    transaction,
                    [dedupKey, RECONCILE_KEY],
                    'upload_job',
                );
                await transaction.put(dedupKey, {
                    state: 'PROCESSING',
                    event: event.providerEvent,
                    assetId: event.assetId,
                    phase: event.phase,
                    receivedAtMs: Date.now(),
                });
            }
            return Boolean(duplicate);
        });
        let record = existing;
        if (!seen) {
            try {
                const verified = await verifyReadyProviderAsset(this.state, this.env, record, 'ready');
                if (!verified) {
                    await this.state.storage.delete(dedupKey);
                    return json({ accepted: true, processing: true }, 202);
                }
                const { tusEndpoint: _clearedTusEndpoint, providerVerification: _checkpoint, ...withoutTusEndpoint } = record;
                record = {
                    ...transitionJob(withoutTusEndpoint, 'READY_VERIFIED'),
                    publication: verified.publication,
                    // The upload URL is cleared here, so the byte proof must be stored no later than this write.
                    ...(verified.sourceBytesEvidence ? { sourceBytesEvidence: verified.sourceBytesEvidence } : {}),
                };
                await this.state.storage.put(JOB_KEY, record);
                await persistUploadVerificationResult(this.state);
                logJobStateTransition(existing.state, record.state, existing);
                await updateAdmission(this.env, record, 'READY_VERIFIED',
                    verified.durationSeconds !== undefined ? { durationSeconds: verified.durationSeconds } : undefined);
                await this.state.storage.put(dedupKey, {
                    state: 'VERIFIED',
                    event: event.providerEvent,
                    assetId: event.assetId,
                    phase: event.phase,
                    receivedAtMs: Date.now(),
                });
            } catch (error) {
                await this.state.storage.delete(dedupKey);
                const code = safeErrorCode(error);
                await persistUploadVerificationResult(this.state, code);
                if (jobProviderKind(record) === 'stream'
                    && (code === 'provider_tus_state_invalid' || code === 'provider_tus_url_expired')) {
                    // Option A failed (overflow, short or foreign upload) or the URL died: never finalize.
                    await terminateStreamJob(this.state, this.env, record,
                        code === 'provider_tus_url_expired' ? 'UPLOAD_EXPIRED' : 'PROVIDER_FAILED', code);
                    return json({ accepted: true, provider_failed: code === 'provider_tus_state_invalid', code }, 202);
                }
                throw error;
            }
        } else {
            record = await this.state.storage.get<JobRecord>(JOB_KEY) || existing;
            if (['UPLOAD_READY', 'UPLOADING', 'PROCESSING'].includes(record.state)) {
                return json({ accepted: true, duplicate: true, processing: true }, 202);
            }
        }

        if (record.state === 'ONCHAIN_PUBLISHED') {
            await updateAdmission(this.env, record, 'ONCHAIN_PUBLISHED');
            await ensureReconcileScheduled(this.state);
            return json({ accepted: true, duplicate: Boolean(seen), finalized: true });
        }
        if (!record.publication) throw new Error('provider_state_invalid');
        return advanceFinalization(this.state, this.env, record);
    }

    private async finalizePublication(request: Request): Promise<Response> {
        const input = await parseFinalizeInput(await readJsonObject(request), this.env);
        return processFinalizeOutbox(this.state, this.env, input);
    }

    private async suspendSales(request: Request): Promise<Response> {
        const input = await parseSuspendSalesInput(await readJsonObject(request));
        return processSuspendSalesOutbox(this.state, this.env, input);
    }

    private async releaseExpired(request: Request): Promise<Response> {
        const input = await parseReleaseExpiredInput(await readJsonObject(request));
        return processReleaseExpiredOutbox(this.state, this.env, input);
    }
}
