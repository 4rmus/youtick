import { uploadFeeMicro } from '../../../protocol/youtick-market-v2/upload-fee';
import streamProfile from '../../../protocol/paid-media-v1/stream-profile.json';
import { Upload, type DetailedError } from 'tus-js-client';
import {
    KeyPair,
    type KeyPairString,
} from 'near-api-js';
import {
    APP_CONFIG,
    FEATURE_FLAGS,
    MEDIA_UPLOAD_POLICY,
    NEAR_CONFIG,
    NEAR_NETWORK,
} from '@/lib/constants';
import { base64Encode, hexEncode } from '@/lib/crypto/codec';
import { measureVideoOperation, observeVideoState } from '@/lib/video-measurements';

const MARKET_V2_PROFILE_ID = 'paid-media-v1';
/** protocol/paid-media-v1/stream-profile.json, entry `stream`. */
export const STREAM_PROFILE_HASH: string = streamProfile.stream.hash;
const MEDIA_SESSION_STORAGE_PREFIX = 'youtick:stream-job-session:';
const MEDIA_DRAFT_STORAGE_PREFIX = 'youtick:stream-ui-draft:';
const MEDIA_SOURCE_FINGERPRINT_WINDOW_BYTES = 1024 * 1024;
const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const MEDIA_SOURCE_FORMATS = {
    mp4: { extension: 'mp4', mimeTypes: ['video/mp4'] },
    mov: { extension: 'mov', mimeTypes: ['video/quicktime'] },
    avi: { extension: 'avi', mimeTypes: ['video/x-msvideo', 'video/avi', 'video/msvideo'] },
    webm: { extension: 'webm', mimeTypes: ['video/webm'] },
    wmv: { extension: 'wmv', mimeTypes: ['video/x-ms-wmv', 'video/wmv'] },
    mkv: { extension: 'mkv', mimeTypes: ['video/x-matroska', 'video/mkv'] },
    flv: { extension: 'flv', mimeTypes: ['video/x-flv', 'video/flv'] },
} as const;

export type MediaSourceType = keyof typeof MEDIA_SOURCE_FORMATS;
export const MEDIA_SOURCE_ACCEPT = Object.values(MEDIA_SOURCE_FORMATS)
    .map(({ extension }) => `.${extension}`)
    .join(',');

export type MediaUploadIntent = {
    schema: 'youtick.livepeer-upload-intent.v2';
    job_id: string;
    generation: number;
    expected_source_bytes: string;
    source_type: MediaSourceType;
    chunk_bytes: number;
    tus_endpoint: string;
    lease_id: string;
    lease_expires_at_ms: string;
    heartbeat_interval_ms: number;
    created: boolean;
};

type UploadRecoveryStage = 'payment_pending' | 'authorized' | 'upload_ready'
    | 'uploading' | 'provider_processing';

export type MediaUploadDraft = {
    schema: 'youtick.stream-ui-draft.v2';
    stage: UploadRecoveryStage;
    paymentAttempted?: boolean;
    cardOrderId?: string;
    cardReference?: string;
    keyReplacementPending?: boolean;
    keyReplacementFingerprint?: string;
    jobId: string;
    title: string;
    price: string;
    sourceBytes: number;
    sourceName: string;
    sourceLastModified: number;
    sourceFingerprintSha256: string;
};

const MEDIA_RECOVERY_STAGE_ORDER: Record<UploadRecoveryStage, number> = {
    payment_pending: 0,
    authorized: 1,
    upload_ready: 2,
    uploading: 3,
    provider_processing: 4,
};

export type MediaSourceValidation =
    | { ok: true; sourceType: MediaSourceType }
    | { ok: false; error: 'empty_file' | 'source_limit_exceeded' | 'unsupported_video_type' };

export type MediaJobSession = {
    keyPair: KeyPair;
    uploadKeyExpiresAtMs: string;
};

export function mediaSourceMaxBytes(): number {
    return MEDIA_UPLOAD_POLICY.paidSourceMaxBytes;
}

export function validateMediaSourceFile(
    file: Pick<File, 'size' | 'type'> & Partial<Pick<File, 'name'>>,
): MediaSourceValidation {
    if (!Number.isSafeInteger(file.size) || file.size < 1) return { ok: false, error: 'empty_file' };
    if (file.size > mediaSourceMaxBytes()) {
        return { ok: false, error: 'source_limit_exceeded' };
    }
    const sourceType = mediaSourceType(file);
    return sourceType
        ? { ok: true, sourceType }
        : { ok: false, error: 'unsupported_video_type' };
}

export function mediaSourceType(
    file: Pick<File, 'type'> & Partial<Pick<File, 'name'>>,
): MediaSourceType | null {
    const extension = file.name?.trim().toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
    const mime = file.type.trim().toLowerCase();
    const entries = Object.entries(MEDIA_SOURCE_FORMATS) as Array<[
        MediaSourceType,
        (typeof MEDIA_SOURCE_FORMATS)[MediaSourceType],
    ]>;
    const byExtension = extension
        ? entries.find(([, format]) => format.extension === extension)?.[0]
        : undefined;
    const byMime = mime
        ? entries.find(([, format]) => (format.mimeTypes as readonly string[]).includes(mime))?.[0]
        : undefined;

    if ((extension && !byExtension) || (mime && !byMime) || (byExtension && byMime && byExtension !== byMime)) {
        return null;
    }
    return byExtension || byMime || null;
}

export function parseMediaPriceUsdc(value: string): string {
    const match = value.trim().match(/^(\d{1,8})(?:\.(\d{1,6}))?$/);
    if (!match) throw new Error('invalid_ticket_price');
    const amount = BigInt(match[1]) * 1_000_000n + BigInt((match[2] || '').padEnd(6, '0'));
    if (amount < 2_000_000n) throw new Error('invalid_ticket_price');
    return amount.toString();
}

export function createMediaJobId(): string {
    return `lp-${crypto.randomUUID()}`;
}

function draftStorage(accountId: string) {
    return { storage: sessionStorage, key: `${MEDIA_DRAFT_STORAGE_PREFIX}${accountId}` };
}

// Only the payment reference and file fingerprint survive a closed tab. Keys stay in sessionStorage.
type UploadRecovery = Pick<MediaUploadDraft, 'jobId' | 'sourceFingerprintSha256' | 'cardOrderId' | 'cardReference'>;

function recoveryKey(accountId: string): string {
    return `youtick:stream-recovery:${NEAR_NETWORK}:${NEAR_CONFIG.marketContractId}:${accountId}`;
}

function validCardMarker(value: Record<string, unknown>): boolean {
    return (value.cardOrderId === undefined && value.cardReference === undefined)
        || (typeof value.cardOrderId === 'string' && /^[0-9a-f]{32}$/.test(value.cardOrderId)
            && typeof value.cardReference === 'string' && /^[0-9a-f]{64}$/.test(value.cardReference));
}

export function readUploadRecovery(accountId: string): UploadRecovery | null {
    try {
        const raw = localStorage.getItem(recoveryKey(accountId));
        if (raw === null) return null;
        const value = JSON.parse(raw);
        if (typeof value?.jobId === 'string' && JOB_ID_PATTERN.test(value.jobId) && validCardMarker(value)
            && typeof value.sourceFingerprintSha256 === 'string' && /^[0-9a-f]{64}$/.test(value.sourceFingerprintSha256)) {
            return value;
        }
    } catch {
        // A storage error must not turn an unconfirmed payment into a new job.
    }
    throw new Error('livepeer_draft_read_failed');
}

export function clearUploadRecovery(accountId: string, jobId: string): void {
    if (readUploadRecovery(accountId)?.jobId === jobId) localStorage.removeItem(recoveryKey(accountId));
}

export function readStoredUploadDraft(accountId: string): MediaUploadDraft | null {
    try {
        return requireStoredUploadDraft(accountId);
    } catch {
        return null;
    }
}

function requireStoredUploadDraft(accountId: string, jobId?: string): MediaUploadDraft {
    let encoded: string | null;
    try {
        const { storage, key } = draftStorage(accountId);
        encoded = storage.getItem(key);
    } catch {
        throw new Error('livepeer_draft_read_failed');
    }
    if (encoded === null) throw new Error('livepeer_draft_missing');
    let value: unknown;
    try { value = JSON.parse(encoded); } catch { throw new Error('livepeer_draft_invalid'); }
    if (!isMediaUploadDraft(value)) throw new Error('livepeer_draft_invalid');
    if (jobId !== undefined && value.jobId !== jobId) throw new Error('livepeer_draft_job_mismatch');
    return value;
}

export function writeMediaUploadDraft(accountId: string, draft: MediaUploadDraft): void {
    validateJobSessionIdentity(accountId, draft.jobId);
    if (!isMediaUploadDraft(draft)) throw new Error('invalid_livepeer_draft');
    const previous = readStoredUploadDraft(accountId);
    const existing = previous?.jobId === draft.jobId
        && previous.sourceFingerprintSha256 === draft.sourceFingerprintSha256 ? previous : null;
    const stage = existing && MEDIA_RECOVERY_STAGE_ORDER[existing.stage] > MEDIA_RECOVERY_STAGE_ORDER[draft.stage]
        ? existing.stage : draft.stage;
    // Persist only public job/file metadata. Never spread a caller's capabilities into localStorage.
    const encoded = JSON.stringify({
        cardOrderId: draft.cardOrderId ?? existing?.cardOrderId, cardReference: draft.cardReference ?? existing?.cardReference,
        schema: draft.schema, stage, jobId: draft.jobId, title: draft.title, price: draft.price,
        sourceBytes: draft.sourceBytes, sourceName: draft.sourceName, sourceLastModified: draft.sourceLastModified,
        sourceFingerprintSha256: draft.sourceFingerprintSha256,
        ...((draft.paymentAttempted ?? existing?.paymentAttempted) ? { paymentAttempted: true } : {}),
        ...((draft.keyReplacementPending ?? existing?.keyReplacementPending) ? {
            keyReplacementPending: true,
            keyReplacementFingerprint: draft.keyReplacementFingerprint ?? existing?.keyReplacementFingerprint,
        } : {}),
    });
    let target: ReturnType<typeof draftStorage>;
    try { target = draftStorage(accountId); } catch { throw new Error('livepeer_draft_write_failed'); }
    writeCheckedUploadStorage(target.storage, target.key, encoded);
}

function writeCheckedUploadStorage(storage: Storage, key: string, encoded: string): void {
    try { storage.setItem(key, encoded); } catch { throw new Error('livepeer_draft_write_failed'); }
    let stored: string | null;
    try { stored = storage.getItem(key); } catch { throw new Error('livepeer_draft_read_failed'); }
    if (stored !== encoded) throw new Error('livepeer_draft_readback_failed');
}

export async function readMediaUploadDraft(accountId: string, file: File): Promise<MediaUploadDraft | null> {
    const draft = readStoredUploadDraft(accountId);
    if (!draft) return null;
    return draft.sourceBytes === file.size && draft.sourceName === file.name
        && draft.sourceLastModified === file.lastModified
        && draft.sourceFingerprintSha256 === await fingerprintMediaSource(file) ? draft : null;
}

export function clearMediaUploadDraft(accountId: string): void {
    const { storage, key } = draftStorage(accountId);
    storage.removeItem(key);
}

export function setUploadDraftFlag(accountId: string, jobId: string, flag: 'paymentAttempted' | 'keyReplacementPending', value: boolean): void {
    const draft = requireStoredUploadDraft(accountId, jobId);
    const markPayment = flag === 'paymentAttempted' && value;
    const recovery = markPayment && readUploadRecovery(accountId);
    if (recovery && recovery.jobId !== jobId) throw new Error('livepeer_pending_upload_exists');
    const createMarker = markPayment && !recovery;
    try {
        if (createMarker) {
            writeCheckedUploadStorage(localStorage, recoveryKey(accountId), JSON.stringify({
                jobId, sourceFingerprintSha256: draft.sourceFingerprintSha256, cardOrderId: draft.cardOrderId, cardReference: draft.cardReference,
            }));
        }
        writeMediaUploadDraft(accountId, { ...draft, [flag]: value });
    } catch (error) {
        // A failed write stops the relay. Keep any marker from a previous attempt.
        if (createMarker) clearUploadRecovery(accountId, jobId);
        throw error;
    }
}

export function advanceMediaUploadDraftStage(accountId: string, jobId: string, stage: UploadRecoveryStage): void {
    validateJobSessionIdentity(accountId, jobId);
    const draft = readStoredUploadDraft(accountId);
    if (!draft || draft.jobId !== jobId || MEDIA_RECOVERY_STAGE_ORDER[stage] <= MEDIA_RECOVERY_STAGE_ORDER[draft.stage]) return;
    writeMediaUploadDraft(accountId, { ...draft, stage });
}

export async function fingerprintMediaSource(file: File): Promise<string> {
    if (!Number.isSafeInteger(file.size) || file.size < 1) throw new Error('empty_file');
    const windowBytes = Math.min(file.size, MEDIA_SOURCE_FINGERPRINT_WINDOW_BYTES);
    const head = new Uint8Array(await file.slice(0, windowBytes).arrayBuffer());
    const tailStart = Math.max(0, file.size - windowBytes);
    const tail = tailStart === 0
        ? new Uint8Array()
        : new Uint8Array(await file.slice(tailStart).arrayBuffer());
    const prefix = new TextEncoder().encode([
        'youtick.livepeer-source-fingerprint.v1',
        String(file.size),
        String(windowBytes),
        String(tail.byteLength),
        '',
    ].join('\n'));
    const input = new Uint8Array(prefix.byteLength + head.byteLength + tail.byteLength);
    input.set(prefix);
    input.set(head, prefix.byteLength);
    input.set(tail, prefix.byteLength + head.byteLength);
    return hexEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', input)));
}

function isMediaUploadDraft(value: unknown): value is MediaUploadDraft {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const draft = value as Record<string, unknown>;
    return draft.schema === 'youtick.stream-ui-draft.v2' && validCardMarker(draft)
        && (draft.paymentAttempted === undefined || typeof draft.paymentAttempted === 'boolean')
        && (draft.keyReplacementPending === undefined || typeof draft.keyReplacementPending === 'boolean')
        && (draft.keyReplacementFingerprint === undefined || (typeof draft.keyReplacementFingerprint === 'string'
            && /^[0-9a-f]{64}$/.test(draft.keyReplacementFingerprint)))
        && typeof draft.stage === 'string'
        && Object.hasOwn(MEDIA_RECOVERY_STAGE_ORDER, draft.stage)
        && typeof draft.jobId === 'string'
        && JOB_ID_PATTERN.test(draft.jobId)
        && typeof draft.title === 'string'
        && new TextEncoder().encode(draft.title).length <= 200
        && typeof draft.price === 'string'
        && draft.price.length <= 32
        && Number.isSafeInteger(draft.sourceBytes)
        && (draft.sourceBytes as number) > 0
        && (draft.sourceBytes as number) <= MEDIA_UPLOAD_POLICY.paidSourceMaxBytes
        && typeof draft.sourceName === 'string'
        && draft.sourceName.length > 0
        && draft.sourceName.length <= 1024
        && Number.isSafeInteger(draft.sourceLastModified)
        && (draft.sourceLastModified as number) >= 0
        && typeof draft.sourceFingerprintSha256 === 'string'
        && /^[0-9a-f]{64}$/.test(draft.sourceFingerprintSha256);
}

export function mediaUploadFeeUsdc(sourceBytes: number): string {
    if (!Number.isSafeInteger(sourceBytes)
        || sourceBytes < 1
        || sourceBytes > MEDIA_UPLOAD_POLICY.paidSourceMaxBytes) {
        throw new Error('source_limit_exceeded');
    }
    return uploadFeeMicro(BigInt(sourceBytes)).toString();
}

type UploadIntentInput = {
    accountId: string;
    jobId: string;
    generation: number;
    expectedSourceBytes: number;
    sourceFingerprintSha256: string;
    sourceType: MediaSourceType;
    recovery?: 'reconcile';
    signal?: AbortSignal;
    profileId: string;
    profileConfigSha256: string;
};

export type MediaUploadStatus = { job_id: string; generation: number; state: string };

export function requestMediaUploadIntent(input: UploadIntentInput & { recovery: 'reconcile' }): Promise<MediaUploadStatus>;
export function requestMediaUploadIntent(input: UploadIntentInput & { recovery?: never }): Promise<MediaUploadIntent>;
export async function requestMediaUploadIntent(input: UploadIntentInput): Promise<MediaUploadIntent | MediaUploadStatus> {
    requireFeature();
    if (input.profileId !== MARKET_V2_PROFILE_ID || input.profileConfigSha256 !== STREAM_PROFILE_HASH) {
        throw new Error('livepeer_paid_job_conflict');
    }
    if (!Number.isSafeInteger(input.expectedSourceBytes)
        || input.expectedSourceBytes < 1
        || input.expectedSourceBytes > MEDIA_UPLOAD_POLICY.paidSourceMaxBytes) {
        throw new Error('source_limit_exceeded');
    }
    if (!/^[0-9a-f]{64}$/.test(input.sourceFingerprintSha256)) {
        throw new Error('invalid_source_fingerprint');
    }
    validateJobSessionIdentity(input.accountId, input.jobId);
    const session = loadMediaJobSessionKey(input.accountId, input.jobId);
    if (!session) throw new Error('livepeer_session_key_missing');
    const keyPair = session.keyPair;
    const route = '/v1/upload-intents';
    const origin = browserOrigin();
    const body = {
        job_id: input.jobId,
        generation: input.generation,
        expected_source_bytes: String(input.expectedSourceBytes),
        source_fingerprint_sha256: input.sourceFingerprintSha256,
        source_type: input.sourceType,
        profile_id: MARKET_V2_PROFILE_ID,
        profile_config_sha256: STREAM_PROFILE_HASH,
        ...(input.recovery ? { recovery: input.recovery } : {}),
    };
    const bodySha256 = await sha256Hex(canonicalJson(body));
    const envelope = {
        domain: 'youtick.paid-media-livepeer-v1.control',
        version: '3',
        method: 'POST',
        route,
        network: NEAR_NETWORK,
        contract_id: NEAR_CONFIG.marketContractId,
        account_id: input.accountId,
        resource: `job:${input.jobId}:${input.generation}`,
        session_public_key: keyPair.getPublicKey().toString(),
        origin,
        device_nonce: randomNonce(),
        expires_at_ms: String(Date.now() + 5 * 60 * 1000),
        body_sha256: bodySha256,
    };
    const signature = base64Encode(
        keyPair.sign(new TextEncoder().encode(canonicalControlMessage(envelope))).signature,
    );
    const response = await fetch(bridgeRoute(route), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Youtick-Signature': signature,
        },
        body: JSON.stringify({ body, envelope }),
        cache: 'no-store',
        signal: input.signal,
    });
    const value = await readJson(response);
    if (!response.ok) {
        throw new Error(typeof value.error === 'string' ? value.error : `livepeer_control_http_${response.status}`);
    }
    if (input.recovery === 'reconcile') {
        if (value.job_id !== input.jobId || value.generation !== input.generation
            || typeof value.state !== 'string'
            || !['AUTHORIZED', 'LEASED', 'UPLOAD_READY', 'UPLOADING', 'PROCESSING', 'READY_VERIFIED', 'FINALIZE_QUEUED',
                'FINALIZE_RETRY', 'ONCHAIN_PUBLISHED', 'PROVIDER_FAILED', 'UPLOAD_EXPIRED'].includes(value.state)) {
            throw new Error('livepeer_upload_status_unavailable');
        }
        observeVideoState(value.state);
        return { job_id: input.jobId, generation: input.generation, state: value.state };
    }
    const intent = parseIntent(value, input);
    return intent;
}

export async function heartbeatMediaUploadLease(input: {
    accountId: string;
    intent: MediaUploadIntent;
    signal?: AbortSignal;
}): Promise<string> {
    requireFeature();
    validateJobSessionIdentity(input.accountId, input.intent.job_id);
    const session = loadMediaJobSessionKey(input.accountId, input.intent.job_id);
    if (!session) throw new Error('livepeer_session_key_missing');
    const route = '/v1/upload-heartbeats';
    const origin = browserOrigin();
    const body = {
        job_id: input.intent.job_id,
        generation: input.intent.generation,
        lease_id: input.intent.lease_id,
    };
    const envelope = {
        domain: 'youtick.paid-media-livepeer-v1.control',
        version: '2',
        method: 'POST',
        route,
        network: NEAR_NETWORK,
        contract_id: NEAR_CONFIG.marketContractId,
        account_id: input.accountId,
        resource: `job:${input.intent.job_id}:${input.intent.generation}`,
        session_public_key: session.keyPair.getPublicKey().toString(),
        origin,
        device_nonce: randomNonce(),
        expires_at_ms: String(Date.now() + 5 * 60 * 1000),
        body_sha256: await sha256Hex(canonicalJson(body)),
    };
    const signature = base64Encode(session.keyPair.sign(
        new TextEncoder().encode(canonicalControlMessage(envelope)),
    ).signature);
    const response = await fetch(bridgeRoute(route), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Youtick-Signature': signature },
        body: JSON.stringify({ body, envelope }),
        cache: 'no-store',
        signal: input.signal,
    });
    const value = await readJson(response);
    if (!response.ok) {
        throw new Error(typeof value.error === 'string'
            ? value.error
            : `livepeer_control_http_${response.status}`);
    }
    if (value.schema !== 'youtick.livepeer-upload-lease.v1'
        || value.job_id !== input.intent.job_id
        || value.generation !== input.intent.generation
        || value.lease_id !== input.intent.lease_id
        || typeof value.expires_at_ms !== 'string'
        || !/^[1-9][0-9]{12,15}$/.test(value.expires_at_ms)
        || BigInt(value.expires_at_ms) <= BigInt(Date.now())
        || value.heartbeat_interval_ms !== input.intent.heartbeat_interval_ms) {
        throw new Error('invalid_livepeer_upload_lease');
    }
    return value.expires_at_ms;
}

export async function cancelMediaUpload(input: {
    accountId: string;
    jobId: string;
    generation: number;
    signal?: AbortSignal;
}): Promise<void> {
    requireFeature();
    validateJobSessionIdentity(input.accountId, input.jobId);
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) {
        throw new Error('invalid_livepeer_cancellation');
    }
    const session = loadMediaJobSessionKey(input.accountId, input.jobId);
    if (!session) throw new Error('livepeer_session_key_missing');
    const route = '/v1/upload-cancellations';
    const body = { job_id: input.jobId, generation: input.generation };
    const envelope = {
        domain: 'youtick.paid-media-livepeer-v1.control',
        version: '2',
        method: 'POST',
        route,
        network: NEAR_NETWORK,
        contract_id: NEAR_CONFIG.marketContractId,
        account_id: input.accountId,
        resource: `job:${input.jobId}:${input.generation}`,
        session_public_key: session.keyPair.getPublicKey().toString(),
        origin: browserOrigin(),
        device_nonce: randomNonce(),
        expires_at_ms: String(Date.now() + 5 * 60 * 1000),
        body_sha256: await sha256Hex(canonicalJson(body)),
    };
    const signature = base64Encode(session.keyPair.sign(
        new TextEncoder().encode(canonicalControlMessage(envelope)),
    ).signature);
    const response = await fetch(bridgeRoute(route), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Youtick-Signature': signature },
        body: JSON.stringify({ body, envelope }),
        cache: 'no-store',
        signal: input.signal,
    });
    const value = await readJson(response);
    if (!response.ok) {
        throw new Error(typeof value.error === 'string'
            ? value.error
            : `livepeer_control_http_${response.status}`);
    }
    if (value.cancelled !== true
        || typeof value.duplicate !== 'boolean'
        || value.refundable !== false) {
        throw new Error('invalid_livepeer_cancellation');
    }
}

/**
 * `reservation_budget`: the Stream-only V2 Bridge refuses a preflight while open upload
 * reservations plus this upload's duration cap exceed its budget (a platform-wide wait, not the
 * creator's own limit).
 */
export type MediaAdmissionReason = 'active_upload' | 'daily_limit' | 'capacity' | 'source_too_large'
    | 'reservation_budget';

// Keeps the `admission_denied` code for existing handling and adds the Bridge's reason.
export class MediaAdmissionDeniedError extends Error {
    constructor(readonly reason: MediaAdmissionReason | null, readonly retryAtMs: number | null) {
        super('admission_denied');
    }
}

const ADMISSION_REASONS: readonly MediaAdmissionReason[] = [
    'active_upload', 'daily_limit', 'capacity', 'source_too_large', 'reservation_budget',
];

export async function preflightMediaUpload(input: {
    accountId: string;
    jobId: string;
    generation: number;
    expectedSourceBytes: number;
}): Promise<void> {
    requireFeature();
    validateJobSessionIdentity(input.accountId, input.jobId);
    if (!Number.isSafeInteger(input.generation)
        || input.generation < 1
        || !Number.isSafeInteger(input.expectedSourceBytes)
        || input.expectedSourceBytes < 1
        || input.expectedSourceBytes > MEDIA_UPLOAD_POLICY.paidSourceMaxBytes) {
        throw new Error('invalid_upload_preflight');
    }
    const response = await fetch(bridgeRoute('/v1/upload-preflight'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            creator_id: input.accountId,
            job_id: input.jobId,
            generation: input.generation,
            expected_source_bytes: String(input.expectedSourceBytes),
        }),
        cache: 'no-store',
    });
    const value = await readJson(response);
    if (!response.ok) {
        if (value.error === 'admission_denied') {
            const reason = ADMISSION_REASONS.find((item) => item === value.reason) ?? null;
            const retryAtMs = Number.isSafeInteger(value.retry_at_ms) && Number(value.retry_at_ms) > 0
                ? Number(value.retry_at_ms)
                : null;
            throw new MediaAdmissionDeniedError(reason, retryAtMs);
        }
        throw new Error(typeof value.error === 'string'
            ? value.error
            : `livepeer_control_http_${response.status}`);
    }
    if (value.available !== true) throw new Error('invalid_upload_preflight');
}

export async function uploadMediaSource(
    file: File,
    intent: MediaUploadIntent,
    options?: {
        signal?: AbortSignal;
        onProgress?: (uploadedBytes: number, totalBytes: number) => void;
        heartbeat?: () => Promise<unknown>;
    },
): Promise<void> {
    requireFeature();
    validateUpload(file, intent);
    if (options?.signal?.aborted) throw new Error('livepeer_upload_aborted');

    let resolveUpload!: () => void;
    let rejectUpload!: (error: Error) => void;
    const completion = new Promise<void>((resolve, reject) => {
        resolveUpload = resolve;
        rejectUpload = reject;
    });
    const upload = new Upload(file, {
        uploadUrl: intent.tus_endpoint,
        chunkSize: MEDIA_UPLOAD_POLICY.mediaTusChunkBytes,
        parallelUploads: 1,
        retryDelays: MEDIA_TUS_RETRY_DELAYS_MS,
        storeFingerprintForResuming: false,
        onProgress: options?.onProgress,
        onShouldRetry: (error) => shouldRetry(error),
        onError: (error) => rejectUpload(new Error(
            errorStatus(error) === 409 ? 'livepeer_offset_conflict' : 'livepeer_upload_failed',
        )),
        onSuccess: () => resolveUpload(),
    });
    let finished = false;
    const abort = () => {
        if (finished) return;
        void upload.abort(false).catch(() => undefined).finally(() => rejectUpload(new Error('livepeer_upload_aborted')));
    };
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleHeartbeat = () => {
        if (finished || !options?.heartbeat) return;
        heartbeatTimer = setTimeout(() => {
            void options.heartbeat!().catch(() => undefined).finally(scheduleHeartbeat);
        }, intent.heartbeat_interval_ms);
    };
    options?.signal?.addEventListener('abort', abort, { once: true });
    try {
        scheduleHeartbeat();
        await measureVideoOperation('source_transfer', async () => {
            upload.start();
            await completion;
        }, file.size);
    } finally {
        finished = true;
        if (heartbeatTimer) clearTimeout(heartbeatTimer);
        options?.signal?.removeEventListener('abort', abort);
    }
}

function parseIntent(value: Record<string, unknown>, expected: {
    jobId: string;
    generation: number;
    expectedSourceBytes: number;
    sourceType: MediaSourceType;
}): MediaUploadIntent {
    if (value.schema !== 'youtick.livepeer-upload-intent.v2'
        || value.job_id !== expected.jobId
        || value.generation !== expected.generation
        || value.expected_source_bytes !== String(expected.expectedSourceBytes)
        || value.source_type !== expected.sourceType
        || value.chunk_bytes !== MEDIA_UPLOAD_POLICY.mediaTusChunkBytes
        || typeof value.tus_endpoint !== 'string'
        || !isStreamTusUrl(value.tus_endpoint)
        || typeof value.lease_id !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.lease_id)
        || typeof value.lease_expires_at_ms !== 'string'
        || !/^[1-9][0-9]{12,15}$/.test(value.lease_expires_at_ms)
        || BigInt(value.lease_expires_at_ms) <= BigInt(Date.now())
        || value.heartbeat_interval_ms !== 5 * 60 * 1000
        || typeof value.created !== 'boolean') {
        throw new Error('invalid_livepeer_upload_intent');
    }
    return value as MediaUploadIntent;
}

function validateUpload(file: File, intent: MediaUploadIntent): void {
    const sourceType = mediaSourceType(file);
    if (!Number.isSafeInteger(file.size)
        || file.size < 1
        || file.size > MEDIA_UPLOAD_POLICY.paidSourceMaxBytes
        || String(file.size) !== intent.expected_source_bytes
        || sourceType !== intent.source_type
        || intent.chunk_bytes !== MEDIA_UPLOAD_POLICY.mediaTusChunkBytes
        || !isStreamTusUrl(intent.tus_endpoint)) {
        throw new Error('invalid_livepeer_upload');
    }
}

// tus retries after a transient failure (network error, 423, 5xx), spread over about 100 s so a
// short connection drop does not end a paid upload; the lease heartbeat keeps running meanwhile.
// A longer outage ends in livepeer_upload_failed, and the paid job stays resumable from the offset
// the host holds. An offline browser retries too: the next attempt simply fails fast if still offline.
const MEDIA_TUS_RETRY_DELAYS_MS = [0, 1000, 3000, 5000, 10000, 20000, 30000, 30000];

function shouldRetry(error: DetailedError): boolean {
    const status = errorStatus(error);
    if (status === 409) return false;
    return status === 0 || status === 423 || status >= 500;
}

function errorStatus(error: Error | DetailedError): number {
    return 'originalResponse' in error && error.originalResponse
        ? error.originalResponse.getStatus()
        : 0;
}

function isStreamTusUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return !url.username && !url.password && url.origin === 'https://upload.cloudflarestream.com';
    } catch {
        return false;
    }
}

function requireFeature(): void {
    if (!FEATURE_FLAGS.enableStream) throw new Error('livepeer_control_disabled');
}

export function validateJobSessionIdentity(accountId: string, jobId: string): void {
    if (!ACCOUNT_ID_PATTERN.test(accountId) || !JOB_ID_PATTERN.test(jobId)) {
        throw new Error('invalid_livepeer_session');
    }
}

export function mediaJobSessionStorageKey(accountId: string, jobId: string): string {
    return `${MEDIA_SESSION_STORAGE_PREFIX}${accountId}:${jobId}`;
}

export function persistMediaJobSessionKey(
    accountId: string,
    jobId: string,
    keyPair: KeyPair,
    uploadKeyExpiresAtMs: string,
): void {
    if (typeof window === 'undefined') throw new Error('livepeer_session_storage_unavailable');
    const storageKey = mediaJobSessionStorageKey(accountId, jobId);
    const value = JSON.stringify({
        secretKey: keyPair.toString(),
        publicKey: keyPair.getPublicKey().toString(),
        uploadKeyExpiresAtMs,
    });
    try {
        sessionStorage.setItem(storageKey, value);
        if (sessionStorage.getItem(storageKey) !== value) throw new Error('storage_write_failed');
    } catch {
        try {
            sessionStorage.removeItem(storageKey);
        } catch {
            // Storage is already unavailable; fail closed below.
        }
        throw new Error('livepeer_session_storage_unavailable');
    }
}

export function loadMediaJobSessionKey(accountId: string, jobId: string): MediaJobSession | null {
    if (typeof window === 'undefined') return null;
    const storageKey = mediaJobSessionStorageKey(accountId, jobId);
    const raw = sessionStorage.getItem(storageKey);
    if (raw === null) return null;
    try {
        const value = JSON.parse(raw) as {
            secretKey?: string;
            publicKey?: string;
            uploadKeyExpiresAtMs?: string;
        };
        if (typeof value.secretKey !== 'string'
            || typeof value.publicKey !== 'string'
            || typeof value.uploadKeyExpiresAtMs !== 'string'
            || !/^[1-9][0-9]{0,15}$/.test(value.uploadKeyExpiresAtMs)
            || BigInt(value.uploadKeyExpiresAtMs) <= BigInt(Date.now())) {
            throw new Error('invalid_session_key');
        }
        const keyPair = KeyPair.fromString(value.secretKey as KeyPairString);
        if (keyPair.getPublicKey().toString() !== value.publicKey) {
            throw new Error('invalid_session_key');
        }
        return {
            keyPair,
            uploadKeyExpiresAtMs: value.uploadKeyExpiresAtMs,
        };
    } catch {
        // Reads preserve recovery evidence; only explicit replacement or cleanup writes it.
        return null;
    }
}

export function clearMediaJobSessionKey(accountId: string, jobId: string): void {
    if (typeof window === 'undefined') return;
    sessionStorage.removeItem(mediaJobSessionStorageKey(accountId, jobId));
}

function browserOrigin(): string {
    const origin = typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : APP_CONFIG.publicAppUrl;
    try {
        const url = new URL(origin);
        if (url.protocol !== 'https:'
            && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) {
            throw new Error('invalid_livepeer_origin');
        }
        return url.origin;
    } catch {
        throw new Error('invalid_livepeer_origin');
    }
}

function bridgeRoute(route: string): string {
    try {
        const url = new URL(route, APP_CONFIG.mediaBridgeUrl);
        if (url.protocol !== 'https:') throw new Error('invalid_livepeer_bridge_url');
        return url.toString();
    } catch {
        throw new Error('invalid_livepeer_bridge_url');
    }
}

function randomNonce(): string {
    return base64Encode(crypto.getRandomValues(new Uint8Array(32)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

function canonicalControlMessage(envelope: Record<string, string>): string {
    return [
        envelope.domain,
        envelope.version,
        envelope.method,
        envelope.route,
        envelope.network,
        envelope.contract_id,
        envelope.account_id,
        envelope.resource,
        envelope.session_public_key,
        envelope.origin,
        envelope.device_nonce,
        envelope.expires_at_ms,
        envelope.body_sha256,
    ].join('\n');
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

async function sha256Hex(value: string): Promise<string> {
    return hexEncode(new Uint8Array(await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(value),
    )));
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
    try {
        const value = await response.json();
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return value as Record<string, unknown>;
        }
    } catch {
        // Mapped below.
    }
    throw new Error('invalid_livepeer_control_response');
}
