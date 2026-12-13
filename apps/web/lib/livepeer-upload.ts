import { preparePlaybackDevice, rememberPlaybackDelegate, type PlaybackSessionAuthorization } from './device-session';
import { hasTitleContent } from '../../../protocol/paid-media-livepeer-v1/title';
import profiles from '../../../protocol/paid-media-livepeer-v1/profiles.json';
import streamProfile from '../../../protocol/paid-media-v1/stream-profile.json';
import { Upload, type DetailedError } from 'tus-js-client';
import {
    KeyPair,
    type KeyPairString,
    actions,
} from 'near-api-js';
import {
    APP_CONFIG,
    FEATURE_FLAGS,
    GAS_CONSTANTS,
    MEDIA_UPLOAD_POLICY,
    NEAR_CONFIG,
    NEAR_NETWORK,
} from '@/lib/constants';
import { base64Encode, hexEncode } from '@/lib/crypto/codec';
import { getProvider, viewContract } from '@/lib/near';
import type { WalletInstance } from '@/lib/types';
import { readLivepeerUploadProgress, waitForAuthorizedLivepeerJob } from '@/lib/livepeer-publication';
import type { UploadRecoveryStage } from '@/lib/livepeer-upload-state';
import { measureVideoOperation, observeVideoState } from '@/lib/video-measurements';

export const PROFILE_ID = 'paid-media-livepeer-v1';
/** Market V2 profile id (lib/v2/upload `PROFILE_ID`); only it may carry the Stream descriptor hash. */
const MARKET_V2_PROFILE_ID = 'paid-media-v1';
/** protocol/paid-media-v1/stream-profile.json, entry `stream`. */
export const STREAM_PROFILE_HASH: string = streamProfile.stream.hash;
/**
 * Exact tus origin per media provider. As in the Bridge, the provider is fixed by the profile hash
 * the intent body carries: the Stream descriptor hash requires the Stream upload origin, every
 * other (V1 and legacy) hash the Studio origin, so neither origin is accepted for the other.
 */
const TUS_ORIGINS = {
    studio: 'https://origin.livepeer.com',
    stream: 'https://upload.cloudflarestream.com',
} as const;
type TusProvider = keyof typeof TUS_ORIGINS;
/**
 * Provider of each intent `parseIntent` accepted. `uploadLivepeerSource` checks the tus URL
 * against it; an intent object that did not come from `parseIntent` falls back to Studio.
 */
const intentTusProviders = new WeakMap<object, TusProvider>();
const LIVEPEER_SESSION_STORAGE_PREFIX = 'youtick:livepeer-job-session:';
const LIVEPEER_DRAFT_STORAGE_PREFIX = 'youtick:livepeer-ui-draft:';
const LIVEPEER_LAST_JOB_STORAGE_PREFIX = 'youtick:livepeer-last-job:';
const LIVEPEER_ABANDONED_JOBS_STORAGE_PREFIX = 'youtick:livepeer-abandoned-jobs:';
const MAX_ABANDONED_LIVEPEER_JOBS = 20;
const LIVEPEER_SOURCE_FINGERPRINT_WINDOW_BYTES = 1024 * 1024;
const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MIN_CREATOR_UPLOAD_FEE_USDC = 500_000n;
const SPONSORED_UPLOAD_FEE_USDC = 100_000n;
const SPONSORED_RELAY_REJECTION_REASONS = new Set([
    'delegate_decode',
    'delegate_shape',
    'quote_validation',
    'signature_validation',
    'freshness',
    'access_key',
]);

const LIVEPEER_SOURCE_FORMATS = {
    mp4: { extension: 'mp4', mimeTypes: ['video/mp4'] },
    mov: { extension: 'mov', mimeTypes: ['video/quicktime'] },
    avi: { extension: 'avi', mimeTypes: ['video/x-msvideo', 'video/avi', 'video/msvideo'] },
    webm: { extension: 'webm', mimeTypes: ['video/webm'] },
    wmv: { extension: 'wmv', mimeTypes: ['video/x-ms-wmv', 'video/wmv'] },
    mkv: { extension: 'mkv', mimeTypes: ['video/x-matroska', 'video/mkv'] },
    flv: { extension: 'flv', mimeTypes: ['video/x-flv', 'video/flv'] },
} as const;

export type LivepeerSourceType = keyof typeof LIVEPEER_SOURCE_FORMATS;
export const LIVEPEER_SOURCE_ACCEPT = Object.values(LIVEPEER_SOURCE_FORMATS)
    .map(({ extension }) => `.${extension}`)
    .join(',');

export type LivepeerUploadIntent = {
    schema: 'youtick.livepeer-upload-intent.v2';
    job_id: string;
    generation: number;
    expected_source_bytes: string;
    source_type: LivepeerSourceType;
    chunk_bytes: number;
    tus_endpoint: string;
    lease_id: string;
    lease_expires_at_ms: string;
    heartbeat_interval_ms: number;
    created: boolean;
};

export type LivepeerUploadDraft = {
    schema: 'youtick.livepeer-ui-draft.v2';
    stage: UploadRecoveryStage;
    paymentAttempted?: boolean;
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

const LIVEPEER_RECOVERY_STAGE_ORDER: Record<UploadRecoveryStage, number> = {
    payment_pending: 0,
    authorized: 1,
    upload_ready: 2,
    uploading: 3,
    provider_processing: 4,
};

export type LivepeerSourceValidation =
    | { ok: true; sourceType: LivepeerSourceType }
    | { ok: false; error: 'empty_file' | 'source_limit_exceeded' | 'unsupported_video_type' };

export type CreatorFeeAsset = 'USDC' | 'NEAR';
export type NearCreatorFeeQuote = {
    domain: 'youtick.creator-fee-quote';
    version: '1';
    network: string;
    contract_id: string;
    creator_id: string;
    job_id: string;
    expected_source_bytes: string;
    fee_usd_micro: string;
    near_usd_micro: string;
    fee_near_yocto: string;
    rate_source: 'outlayer-price-oracle-wrap-near-v1';
    rate_timestamp_ms: string;
    expires_at_ms: string;
    quote_key_version: number;
    quote_id: string;
};
export type SignedNearCreatorFeeQuote = {
    quote: NearCreatorFeeQuote;
    signature: string;
};
export type SponsoredUploadQuote = {
    domain: 'youtick.sponsored-upload-quote';
    version: '1';
    network: string;
    contract_id: string;
    creator_id: string;
    job_id: string;
    request_sha256: string;
    expected_source_bytes: string;
    upload_fee_usdc: string;
    sponsor_fee_usdc: string;
    total_fee_usdc: string;
    delegate_receiver_id: string;
    delegate_method: 'ft_transfer_call';
    delegate_gas: string;
    delegate_deposit_yocto: '1';
    issued_at_ms: string;
    quote_block_height: string;
    max_delegate_block_height: string;
    expires_at_ms: string;
    quote_key_version: number;
    quote_id: string;
};
export type SponsoredUploadQuoteSummary = {
    uploadFeeUsdc: string;
    sponsorFeeUsdc: string;
    totalFeeUsdc: string;
};
type SignedSponsoredUploadQuote = {
    quote: SponsoredUploadQuote;
    signature: string;
};
export type LivepeerJobSession = {
    keyPair: KeyPair;
    uploadKeyExpiresAtMs: string;
    sponsoredDelegateBase64?: string;
};

export function selectCreatorFeeAsset(input: {
    usdcBalance: string;
    nearBalanceYocto: string;
    usdcFee: string;
    nearFeeYocto?: string;
    gasReserveYocto: string;
    gasSponsoredUsdc?: boolean;
}): { selected: CreatorFeeAsset | null; usable: CreatorFeeAsset[] } {
    const usdcUsable = BigInt(input.usdcBalance) >= BigInt(input.usdcFee)
        && (input.gasSponsoredUsdc
            || BigInt(input.nearBalanceYocto) >= BigInt(input.gasReserveYocto));
    const nearUsable = input.nearFeeYocto !== undefined
        && BigInt(input.nearBalanceYocto) >= BigInt(input.nearFeeYocto) + BigInt(input.gasReserveYocto);
    const usable: CreatorFeeAsset[] = [
        ...(usdcUsable ? ['USDC' as const] : []),
        ...(nearUsable ? ['NEAR' as const] : []),
    ];
    return { selected: usdcUsable ? 'USDC' : nearUsable ? 'NEAR' : null, usable };
}

export function livepeerSourceMaxBytes(): number {
    return FEATURE_FLAGS.publicTestnetBeta ? 1_000_000_000 : MEDIA_UPLOAD_POLICY.paidSourceMaxBytes;
}

export function validateLivepeerSourceFile(
    file: Pick<File, 'size' | 'type'> & Partial<Pick<File, 'name'>>,
): LivepeerSourceValidation {
    if (!Number.isSafeInteger(file.size) || file.size < 1) return { ok: false, error: 'empty_file' };
    if (file.size > livepeerSourceMaxBytes()) {
        return { ok: false, error: 'source_limit_exceeded' };
    }
    const sourceType = livepeerSourceType(file);
    return sourceType
        ? { ok: true, sourceType }
        : { ok: false, error: 'unsupported_video_type' };
}

export function livepeerSourceType(
    file: Pick<File, 'type'> & Partial<Pick<File, 'name'>>,
): LivepeerSourceType | null {
    const extension = file.name?.trim().toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
    const mime = file.type.trim().toLowerCase();
    const entries = Object.entries(LIVEPEER_SOURCE_FORMATS) as Array<[
        LivepeerSourceType,
        (typeof LIVEPEER_SOURCE_FORMATS)[LivepeerSourceType],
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

export function parseLivepeerPriceUsdc(value: string): string {
    const match = value.trim().match(/^(\d{1,8})(?:\.(\d{1,6}))?$/);
    if (!match) throw new Error('invalid_ticket_price');
    const amount = BigInt(match[1]) * 1_000_000n + BigInt((match[2] || '').padEnd(6, '0'));
    if (amount < 2_000_000n) throw new Error('invalid_ticket_price');
    return amount.toString();
}

export function createLivepeerJobId(): string {
    return `lp-${crypto.randomUUID()}`;
}

export function rememberLivepeerUploadJob(accountId: string, jobId: string): void {
    validateJobSessionIdentity(accountId, jobId);
    try {
        // ponytail: one bookmark per account; add history only for multiple pending jobs.
        // Only a public job ID is persisted; upload keys remain session-only.
        localStorage.setItem(`${LIVEPEER_LAST_JOB_STORAGE_PREFIX}${NEAR_NETWORK}:${NEAR_CONFIG.marketContractId}:${accountId}`, jobId);
    } catch {
        // Status links still work when browser storage is unavailable.
    }
}

/** Removes the job bookmark when it points at this job, once the upload is published or abandoned. */
export function forgetLivepeerUploadJob(accountId: string, jobId: string): void {
    try {
        if (readRememberedLivepeerUploadJob(accountId) === jobId) {
            localStorage.removeItem(`${LIVEPEER_LAST_JOB_STORAGE_PREFIX}${NEAR_NETWORK}:${NEAR_CONFIG.marketContractId}:${accountId}`);
        }
    } catch {
        // A stale bookmark is ignored by the pending lookup.
    }
}

export function readRememberedLivepeerUploadJob(accountId: string): string | null {
    try {
        const jobId = localStorage.getItem(`${LIVEPEER_LAST_JOB_STORAGE_PREFIX}${NEAR_NETWORK}:${NEAR_CONFIG.marketContractId}:${accountId}`);
        if (!jobId) return null;
        validateJobSessionIdentity(accountId, jobId);
        return jobId;
    } catch {
        return null;
    }
}

function draftStorage(accountId: string) {
    return FEATURE_FLAGS.publicTestnetVideoV1
        ? { storage: localStorage, key: `${LIVEPEER_DRAFT_STORAGE_PREFIX}${NEAR_NETWORK}:${NEAR_CONFIG.marketContractId}:${accountId}` }
        : { storage: sessionStorage, key: `${LIVEPEER_DRAFT_STORAGE_PREFIX}${accountId}` };
}

export function readStoredUploadDraft(accountId: string): LivepeerUploadDraft | null {
    try {
        return requireStoredUploadDraft(accountId);
    } catch {
        return null;
    }
}

function requireStoredUploadDraft(accountId: string, jobId?: string): LivepeerUploadDraft {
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
    if (!isLivepeerUploadDraft(value)) throw new Error('livepeer_draft_invalid');
    if (jobId !== undefined && value.jobId !== jobId) throw new Error('livepeer_draft_job_mismatch');
    return value;
}

export function assertLivepeerUploadDraftReady(accountId: string, jobId: string): void {
    validateJobSessionIdentity(accountId, jobId);
    const draft = requireStoredUploadDraft(accountId, jobId);
    if (draft.paymentAttempted) throw new Error('livepeer_payment_pending');
    let target: ReturnType<typeof draftStorage>;
    try { target = draftStorage(accountId); } catch { throw new Error('livepeer_draft_read_failed'); }
    // Never overwrite the real draft with a snapshot taken before this check.
    const key = `${target.key}:write-check`;
    let checked = false;
    try {
        writeCheckedUploadStorage(target.storage, key, '1');
        checked = true;
    } finally {
        try { target.storage.removeItem(key); } catch {
            if (checked) throw new Error('livepeer_draft_write_failed');
        }
    }
    if (requireStoredUploadDraft(accountId, jobId).paymentAttempted) throw new Error('livepeer_payment_pending');
}

function isPaidUploadDraft(draft: LivepeerUploadDraft): boolean {
    return Boolean(draft.paymentAttempted || draft.keyReplacementPending) || draft.stage !== 'payment_pending';
}

export function writeLivepeerUploadDraft(accountId: string, draft: LivepeerUploadDraft): void {
    validateJobSessionIdentity(accountId, draft.jobId);
    if (!isLivepeerUploadDraft(draft)) throw new Error('invalid_livepeer_draft');
    const previous = readStoredUploadDraft(accountId);
    // The only local recovery record of a paid job must not be replaced by another job's draft.
    // Only V1 releases settled jobs through findPendingLivepeerUpload, so only V1 enforces this.
    if (FEATURE_FLAGS.publicTestnetVideoV1 && previous && previous.jobId !== draft.jobId && isPaidUploadDraft(previous)) {
        throw new Error('livepeer_pending_upload_exists');
    }
    const existing = previous?.jobId === draft.jobId
        && previous.sourceFingerprintSha256 === draft.sourceFingerprintSha256 ? previous : null;
    const stage = existing && LIVEPEER_RECOVERY_STAGE_ORDER[existing.stage] > LIVEPEER_RECOVERY_STAGE_ORDER[draft.stage]
        ? existing.stage : draft.stage;
    // Persist only public job/file metadata. Never spread a caller's capabilities into localStorage.
    const encoded = JSON.stringify({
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

export async function readLivepeerUploadDraft(accountId: string, file: File): Promise<LivepeerUploadDraft | null> {
    const draft = readStoredUploadDraft(accountId);
    if (!draft) return null;
    return draft.sourceBytes === file.size && draft.sourceName === file.name
        && draft.sourceLastModified === file.lastModified
        && draft.sourceFingerprintSha256 === await fingerprintLivepeerSource(file) ? draft : null;
}

export type PendingLivepeerUpload = {
    jobId: string;
    title: string;
    priceUsdc: string;
    sourceBytes: number;
    sourceName?: string;
    deadlineAtMs?: number;
};

// Asks the Bridge for the creator's last relayed paid job. It is only a hint: an unavailable
// Bridge yields null, and the job is always verified on chain before it is offered.
export async function readBridgePendingUploadJob(accountId: string): Promise<string | null> {
    if (!FEATURE_FLAGS.publicTestnetVideoV1 || !FEATURE_FLAGS.enableSponsoredLivepeerUploads) return null;
    try {
        const response = await fetch(bridgeRoute(`/v1/creators/${encodeURIComponent(accountId)}/pending-upload`), {
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) return null;
        const value = await response.json() as Record<string, unknown>;
        if (value?.schema !== 'youtick.creator-pending-upload.v1' || value.creator_id !== accountId
            || typeof value.job_id !== 'string') return null;
        validateJobSessionIdentity(accountId, value.job_id);
        return value.job_id;
    } catch {
        return null;
    }
}

// Finds a paid job for this account that can still be uploaded. Settled jobs release the local record.
// Without local state (another tab profile, cleared site data) the Bridge hint is checked instead.
export async function findPendingLivepeerUpload(accountId: string): Promise<PendingLivepeerUpload | null> {
    const stored = readStoredUploadDraft(accountId);
    const draft = stored && isPaidUploadDraft(stored) ? stored : null;
    const localJobId = draft?.jobId ?? readRememberedLivepeerUploadJob(accountId);
    const local = localJobId ? await readPendingLivepeerUpload(accountId, localJobId, draft) : null;
    if (local) return local;
    const bridgeJobId = await readBridgePendingUploadJob(accountId);
    if (!bridgeJobId || bridgeJobId === localJobId) return null;
    const pending = await readPendingLivepeerUpload(accountId, bridgeJobId, null);
    if (pending) rememberLivepeerUploadJob(accountId, bridgeJobId);
    return pending;
}

function abandonedJobsKey(accountId: string): string {
    return `${LIVEPEER_ABANDONED_JOBS_STORAGE_PREFIX}${NEAR_NETWORK}:${NEAR_CONFIG.marketContractId}:${accountId}`;
}

function readAbandonedLivepeerJobs(accountId: string): string[] {
    try {
        const value: unknown = JSON.parse(localStorage.getItem(abandonedJobsKey(accountId)) || '[]');
        return Array.isArray(value) ? value.filter((jobId): jobId is string => typeof jobId === 'string') : [];
    } catch {
        return [];
    }
}

export function isLivepeerUploadJobAbandoned(accountId: string, jobId: string): boolean {
    return readAbandonedLivepeerJobs(accountId).includes(jobId);
}

// The creator gives up a paid job that was never published. NEAR keeps the job as the
// non-refundable record until its deadline; this browser just stops treating it as pending.
export function abandonLivepeerUploadJob(accountId: string, jobId: string): void {
    validateJobSessionIdentity(accountId, jobId);
    const jobs = [jobId, ...readAbandonedLivepeerJobs(accountId).filter((id) => id !== jobId)]
        .slice(0, MAX_ABANDONED_LIVEPEER_JOBS);
    const encoded = JSON.stringify(jobs);
    try {
        writeCheckedUploadStorage(localStorage, abandonedJobsKey(accountId), encoded);
    } catch {
        throw new Error('livepeer_abandon_unavailable');
    }
    // The abandoned list above already hides this job; the rest is best-effort cleanup.
    try {
        if (readStoredUploadDraft(accountId)?.jobId === jobId) clearLivepeerUploadDraft(accountId);
        forgetLivepeerUploadJob(accountId, jobId);
        clearLivepeerJobSessionKey(accountId, jobId);
    } catch {
        // Keep the abandonment; stale local records are ignored by the pending lookup.
    }
}

async function readPendingLivepeerUpload(
    accountId: string,
    jobId: string,
    draft: LivepeerUploadDraft | null,
): Promise<PendingLivepeerUpload | null> {
    if (readAbandonedLivepeerJobs(accountId).includes(jobId)) {
        if (draft?.jobId === jobId) clearLivepeerUploadDraft(accountId);
        return null;
    }
    let progress: Awaited<ReturnType<typeof readLivepeerUploadProgress>>;
    try {
        progress = await readLivepeerUploadProgress(jobId, accountId);
    } catch (error) {
        if (!(error instanceof Error) || !['livepeer_job_missing', 'livepeer_job_creator_mismatch'].includes(error.message)) {
            throw error;
        }
        if (draft) clearLivepeerUploadDraft(accountId);
        return null;
    }
    if (progress.publication || progress.expired || progress.job.status !== 'Authorized') {
        if (draft) clearLivepeerUploadDraft(accountId);
        return null;
    }
    return {
        jobId,
        title: progress.job.title ?? '',
        priceUsdc: progress.job.price_usdc ?? '',
        sourceBytes: Number(progress.job.expected_source_bytes ?? 0),
        ...(draft?.jobId === jobId ? { sourceName: draft.sourceName } : {}),
        ...(progress.deadlineAtMs ? { deadlineAtMs: progress.deadlineAtMs } : {}),
    };
}

// Matches a selected file to the pending paid job. When the local record was lost, it is rebuilt
// from the on-chain job (title, price, size) so the existing resume flow can reuse the same job.
export async function matchPendingLivepeerUpload(accountId: string, file: File): Promise<{
    draft: LivepeerUploadDraft | null;
    pending: PendingLivepeerUpload | null;
}> {
    const pending = await findPendingLivepeerUpload(accountId);
    if (!pending || file.size !== pending.sourceBytes || !pending.title || !/^[0-9]+$/.test(pending.priceUsdc)) {
        return { draft: null, pending };
    }
    const stored = readStoredUploadDraft(accountId);
    if (stored?.jobId === pending.jobId) {
        return { draft: await readLivepeerUploadDraft(accountId, file), pending };
    }
    writeLivepeerUploadDraft(accountId, {
        schema: 'youtick.livepeer-ui-draft.v2',
        stage: 'authorized',
        paymentAttempted: true,
        jobId: pending.jobId,
        title: pending.title,
        price: formatPriceUsdc(pending.priceUsdc),
        sourceBytes: file.size,
        sourceName: file.name,
        sourceLastModified: file.lastModified,
        sourceFingerprintSha256: await fingerprintLivepeerSource(file),
    });
    return { draft: await readLivepeerUploadDraft(accountId, file), pending };
}

function formatPriceUsdc(micro: string): string {
    const amount = BigInt(micro);
    return `${amount / 1_000_000n}.${(amount % 1_000_000n).toString().padStart(6, '0')}`;
}

export function clearLivepeerUploadDraft(accountId: string): void {
    const { storage, key } = draftStorage(accountId);
    storage.removeItem(key);
}

export function setUploadDraftFlag(accountId: string, jobId: string, flag: 'paymentAttempted' | 'keyReplacementPending', value: boolean): void {
    const draft = requireStoredUploadDraft(accountId, jobId);
    writeLivepeerUploadDraft(accountId, { ...draft, [flag]: value });
    if (flag === 'paymentAttempted' && value) rememberLivepeerUploadJob(accountId, jobId);
}

export function advanceLivepeerUploadDraftStage(accountId: string, jobId: string, stage: UploadRecoveryStage): void {
    validateJobSessionIdentity(accountId, jobId);
    const draft = readStoredUploadDraft(accountId);
    if (!draft || draft.jobId !== jobId || LIVEPEER_RECOVERY_STAGE_ORDER[stage] <= LIVEPEER_RECOVERY_STAGE_ORDER[draft.stage]) return;
    writeLivepeerUploadDraft(accountId, { ...draft, stage });
    if (stage !== 'payment_pending') rememberLivepeerUploadJob(accountId, jobId);
}

export async function fingerprintLivepeerSource(file: File): Promise<string> {
    if (!Number.isSafeInteger(file.size) || file.size < 1) throw new Error('empty_file');
    const windowBytes = Math.min(file.size, LIVEPEER_SOURCE_FINGERPRINT_WINDOW_BYTES);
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

function isLivepeerUploadDraft(value: unknown): value is LivepeerUploadDraft {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const draft = value as Record<string, unknown>;
    return draft.schema === 'youtick.livepeer-ui-draft.v2'
        && (draft.paymentAttempted === undefined || typeof draft.paymentAttempted === 'boolean')
        && (draft.keyReplacementPending === undefined || typeof draft.keyReplacementPending === 'boolean')
        && (draft.keyReplacementFingerprint === undefined || (typeof draft.keyReplacementFingerprint === 'string'
            && /^[0-9a-f]{64}$/.test(draft.keyReplacementFingerprint)))
        && typeof draft.stage === 'string'
        && Object.hasOwn(LIVEPEER_RECOVERY_STAGE_ORDER, draft.stage)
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

export function livepeerUploadFeeUsdc(sourceBytes: number): string {
    if (!Number.isSafeInteger(sourceBytes)
        || sourceBytes < 1
        || sourceBytes > MEDIA_UPLOAD_POLICY.paidSourceMaxBytes) {
        throw new Error('source_limit_exceeded');
    }
    const byteFee = (BigInt(sourceBytes) * 3n + 9_999n) / 10_000n;
    return (byteFee < MIN_CREATOR_UPLOAD_FEE_USDC
        ? MIN_CREATOR_UPLOAD_FEE_USDC
        : byteFee).toString();
}

export async function authorizeLivepeerPaidJob(wallet: WalletInstance, input: {
    accountId: string;
    jobId: string;
    title: string;
    priceUsdc: string;
    expectedSourceBytes: number;
    asset?: CreatorFeeAsset;
    nearQuote?: SignedNearCreatorFeeQuote;
    allowSponsoredUsdc?: boolean;
    signal?: AbortSignal;
    onSponsoredQuote?: (quote: SponsoredUploadQuoteSummary) => void | Promise<void>;
}): Promise<string> {
    requireFeature();
    input.signal?.throwIfAborted();
    const asset = input.asset ?? 'USDC';
    if (FEATURE_FLAGS.publicTestnetVideoV1) {
        // Public testnet pays the upload fee only through the sponsored USDC path. Keep a disabled
        // or unavailable path apart from a wallet that cannot sign delegate actions.
        if (asset !== 'USDC' || !FEATURE_FLAGS.enableSponsoredLivepeerUploads || input.allowSponsoredUsdc === false) {
            throw new Error('sponsored_upload_unavailable');
        }
        if (!wallet.signDelegateActions) throw new Error('sponsored_upload_wallet_unsupported');
    }
    if (asset === 'NEAR') requireNearCreatorFee();
    validateJobSessionIdentity(input.accountId, input.jobId);
    const title = input.title.trim();
    if (!hasTitleContent(title) || new TextEncoder().encode(title).length > 200) throw new Error('invalid_title');
    if (!/^[1-9][0-9]{0,19}$/.test(input.priceUsdc)
        || BigInt(input.priceUsdc) < 2_000_000n) {
        throw new Error('invalid_ticket_price');
    }
    const amount = livepeerUploadFeeUsdc(input.expectedSourceBytes);
    const existingSession = loadLivepeerJobSessionKey(input.accountId, input.jobId);
    const keyPair = existingSession?.keyPair ?? KeyPair.fromRandom('ed25519');
    const publicKey = keyPair.getPublicKey().toString();
    const uploadKeyExpiresAtMs = existingSession?.uploadKeyExpiresAtMs
        ?? String(Date.now() + 24 * 60 * 60 * 1000);
    const existingChainJob = await reconcilePaidJob(input.jobId);
    const profileHash = existingChainJob
        ? storedProfileHash(existingChainJob)
        : FEATURE_FLAGS.publicTestnetVideoV1 ? await currentPublicProfile() : profiles.legacy.hash;
    const request = {
        creator_id: input.accountId,
        job_id: input.jobId,
        title,
        price_usdc: input.priceUsdc,
        expected_source_bytes: String(input.expectedSourceBytes),
        profile_id: PROFILE_ID,
        profile_config_sha256: profileHash,
        upload_public_key: publicKey,
        upload_key_expires_at_ms: uploadKeyExpiresAtMs,
    };
    if (asset === 'NEAR' && !input.nearQuote) throw new Error('near_creator_fee_quote_required');

    if (existingChainJob) {
        if (exactPaidJob(existingChainJob, request, asset)) return publicKey;
        if (!samePaidJob(existingChainJob, request, asset)) {
            throw new Error('livepeer_paid_job_conflict');
        }
        if (FEATURE_FLAGS.publicTestnetVideoV1) throw new Error('livepeer_resume_required');
        if (FEATURE_FLAGS.publicTestnetBeta) throw new Error('livepeer_upload_key_recovery_unavailable');
        if (!existingSession) {
            persistLivepeerJobSessionKey(
                input.accountId,
                input.jobId,
                keyPair,
                uploadKeyExpiresAtMs,
            );
        }
        try {
            input.signal?.throwIfAborted();
            await measureVideoOperation('wallet_transaction', () => wallet.signAndSendTransaction({
                receiverId: NEAR_CONFIG.marketContractId,
                actions: [actions.functionCall(
                    'replace_upload_key',
                    {
                        job_id: input.jobId,
                        new_public_key: publicKey,
                        expires_at_ms: uploadKeyExpiresAtMs,
                    },
                    GAS_CONSTANTS.mediumGas,
                    0n,
                )],
            }));
            return publicKey;
        } catch (error) {
            const chainJob = await reconcilePaidJob(input.jobId).catch(() => undefined);
            if (chainJob && exactPaidJob(chainJob, request, asset)) return publicKey;
            if (chainJob && !samePaidJob(chainJob, request, asset)) {
                throw new Error('livepeer_paid_job_conflict');
            }
            throw error;
        }
    }
    if (FEATURE_FLAGS.publicTestnetVideoV1) assertLivepeerUploadDraftReady(input.accountId, input.jobId);
    const playbackSession = FEATURE_FLAGS.publicTestnetVideoV1 && FEATURE_FLAGS.enablePlaybackAuthorizerV2
        ? await preparePlaybackDevice(input.accountId) : undefined;
    const transaction = asset === 'USDC' ? {
        receiverId: NEAR_CONFIG.usdcContractId,
        actions: [actions.functionCall(
                'ft_transfer_call',
                {
                    receiver_id: NEAR_CONFIG.marketContractId,
                    amount,
                    memo: 'YouTick creator upload fee',
                    msg: JSON.stringify({
                        action: 'create_paid_job',
                        ...request,
                        ...(playbackSession ? { playback_session: playbackSession } : {}),
                    }),
                },
                GAS_CONSTANTS.mediumGas,
                1n,
            )],
    } : {
        receiverId: NEAR_CONFIG.marketContractId,
        actions: [actions.functionCall(
            'create_paid_job_near',
            {
                request,
                quote: input.nearQuote?.quote,
                quote_signature: input.nearQuote?.signature,
            },
            GAS_CONSTANTS.mediumGas,
            BigInt(input.nearQuote?.quote.fee_near_yocto ?? '0'),
        )],
    };
    input.signal?.throwIfAborted();
    if (!existingSession) {
        persistLivepeerJobSessionKey(
            input.accountId,
            input.jobId,
            keyPair,
            uploadKeyExpiresAtMs,
        );
    }
    try {
        if (asset === 'USDC' && existingSession?.sponsoredDelegateBase64 && !FEATURE_FLAGS.publicTestnetVideoV1) {
            await submitSponsoredUploadRelay(
                input.accountId,
                input.jobId,
                existingSession.sponsoredDelegateBase64,
            );
        } else if (asset === 'USDC'
            && FEATURE_FLAGS.enableSponsoredLivepeerUploads
            && input.allowSponsoredUsdc !== false
            && wallet.signDelegateActions) {
            const sponsoredQuote = await measureVideoOperation('sponsored_quote', () => (
                requestSponsoredUploadQuote(request)
            ));
            await input.onSponsoredQuote?.({
                uploadFeeUsdc: sponsoredQuote.quote.upload_fee_usdc,
                sponsorFeeUsdc: sponsoredQuote.quote.sponsor_fee_usdc,
                totalFeeUsdc: sponsoredQuote.quote.total_fee_usdc,
            });
            await signAndRelaySponsoredUpload(wallet, request, sponsoredQuote, input.signal, playbackSession);
        } else {
            input.signal?.throwIfAborted();
            await measureVideoOperation('wallet_transaction', () => (
                wallet.signAndSendTransaction(transaction)
            ));
        }
        return publicKey;
    } catch (error) {
        const chainJob = await reconcilePaidJob(input.jobId).catch(() => undefined);
        if (chainJob && exactPaidJob(chainJob, request, asset)) return publicKey;
        if (chainJob) throw new Error('livepeer_paid_job_conflict');
        throw error;
    }
}

export async function readCreatorFeeBalances(accountId: string): Promise<{
    usdcBalance: string;
    nearBalanceYocto: string;
}> {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new Error('invalid_account_id');
    const [usdcBalance, nearAccount] = await Promise.all([
        viewContract<string>(getProvider(), NEAR_CONFIG.usdcContractId, 'ft_balance_of', {
            account_id: accountId,
        }),
        getProvider().query({
            request_type: 'view_account',
            finality: 'final',
            account_id: accountId,
        }) as Promise<{ amount: string }>,
    ]);
    return { usdcBalance, nearBalanceYocto: nearAccount.amount };
}

export async function requestNearCreatorFeeQuote(input: {
    accountId: string;
    jobId: string;
    expectedSourceBytes: number;
}): Promise<SignedNearCreatorFeeQuote> {
    requireFeature();
    requireNearCreatorFee();
    validateJobSessionIdentity(input.accountId, input.jobId);
    const feeUsdMicro = livepeerUploadFeeUsdc(input.expectedSourceBytes);
    const response = await fetch(bridgeRoute('/v1/creator-fee-quotes/near'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            creator_id: input.accountId,
            job_id: input.jobId,
            expected_source_bytes: String(input.expectedSourceBytes),
        }),
        cache: 'no-store',
    });
    const value = await readJson(response);
    if (!response.ok) {
        throw new Error(typeof value.error === 'string'
            ? value.error
            : `livepeer_control_http_${response.status}`);
    }
    const quote = await parseNearCreatorFeeQuote(value, input, feeUsdMicro);
    return { quote, signature: value.signature as string };
}

async function requestSponsoredUploadQuote(
    request: Record<string, string>,
): Promise<SignedSponsoredUploadQuote> {
    const response = await fetch(bridgeRoute('/v1/sponsored-upload-quotes'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ request }),
        cache: 'no-store',
    });
    const value = await readJson(response);
    if (!response.ok) {
        throw new Error(typeof value.error === 'string'
            ? value.error
            : `livepeer_control_http_${response.status}`);
    }
    return parseSponsoredUploadQuote(value, request);
}

async function signAndRelaySponsoredUpload(
    wallet: WalletInstance,
    request: Record<string, string>,
    signedQuote: SignedSponsoredUploadQuote,
    signal?: AbortSignal,
    playbackSession?: PlaybackSessionAuthorization,
): Promise<void> {
    if (!wallet.signDelegateActions) throw new Error('sponsored_upload_wallet_unsupported');
    const quote = signedQuote.quote;
    signal?.throwIfAborted();
    if (FEATURE_FLAGS.publicTestnetVideoV1) assertLivepeerUploadDraftReady(request.creator_id, request.job_id);
    const signed = await measureVideoOperation('wallet_signature', () => wallet.signDelegateActions!({
        blockHeightTtl: 200,
        delegateActions: [{
            receiverId: NEAR_CONFIG.usdcContractId,
            actions: [actions.functionCall(
                'ft_transfer_call',
                {
                    receiver_id: NEAR_CONFIG.marketContractId,
                    amount: quote.total_fee_usdc,
                    memo: 'YouTick creator upload fee',
                    msg: JSON.stringify({
                        action: 'create_paid_job',
                        ...request,
                        ...(playbackSession ? { playback_session: playbackSession } : {}),
                        sponsor_quote: quote,
                        sponsor_quote_signature: signedQuote.signature,
                    }),
                },
                GAS_CONSTANTS.mediumGas,
                1n,
            )],
        }],
    }));
    if (!Array.isArray(signed.signedDelegateActions)
        || signed.signedDelegateActions.length !== 1
        || typeof signed.signedDelegateActions[0] !== 'string'
        || signed.signedDelegateActions[0].length < 64) {
        throw new Error('invalid_sponsored_upload_delegate');
    }
    if (playbackSession) await rememberPlaybackDelegate(request.creator_id, playbackSession, signed.signedDelegateActions[0]);
    persistSponsoredDelegate(
        request.creator_id,
        request.job_id,
        signed.signedDelegateActions[0],
    );
    signal?.throwIfAborted();
    await submitSponsoredUploadRelay(
        request.creator_id,
        request.job_id,
        signed.signedDelegateActions[0],
    );
}

async function submitSponsoredUploadRelay(
    accountId: string,
    jobId: string,
    signedDelegateBase64: string,
): Promise<void> {
    return measureVideoOperation('payment_relay', async () => {
        if (FEATURE_FLAGS.publicTestnetVideoV1) setUploadDraftFlag(accountId, jobId, 'paymentAttempted', true);
        const response = await fetch(bridgeRoute('/v1/sponsored-upload-relays'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ signed_delegate_base64: signedDelegateBase64 }),
            cache: 'no-store',
        });
        const value = await readJson(response);
        if (!response.ok) {
            const code = typeof value.error === 'string'
                ? value.error
                : `livepeer_control_http_${response.status}`;
            if (code === 'invalid_sponsored_upload_relay'
                || code === 'sponsor_relay_failed') {
                clearSponsoredDelegate(accountId, jobId);
            }
            const reason = code === 'invalid_sponsored_upload_relay'
                && typeof value.reason === 'string'
                && SPONSORED_RELAY_REJECTION_REASONS.has(value.reason)
                ? value.reason
                : '';
            if (FEATURE_FLAGS.publicTestnetVideoV1 && response.status === 400 && reason) {
                setUploadDraftFlag(accountId, jobId, 'paymentAttempted', false);
            }
            throw new Error(reason ? `${code}:${reason}` : code);
        }
        if (value.accepted !== true
            || typeof value.relayed !== 'boolean'
            || value.job_id !== jobId
            || (value.tx_hash !== null && typeof value.tx_hash !== 'string')) {
            throw new Error('invalid_sponsored_upload_relay');
        }
    });
}

async function parseSponsoredUploadQuote(
    value: Record<string, unknown>,
    request: Record<string, string>,
): Promise<SignedSponsoredUploadQuote> {
    const responseKeys = ['public_key_version', 'quote', 'request', 'signature'];
    const quoteKeys = [
        'contract_id', 'creator_id', 'delegate_deposit_yocto',
        'delegate_gas', 'delegate_method', 'delegate_receiver_id', 'domain',
        'expected_source_bytes', 'expires_at_ms', 'issued_at_ms', 'job_id',
        'max_delegate_block_height', 'quote_block_height', 'quote_id', 'quote_key_version',
        'request_sha256', 'sponsor_fee_usdc', 'total_fee_usdc', 'upload_fee_usdc',
        'version', 'network',
    ];
    if (Object.keys(value).sort().join(',') !== responseKeys.sort().join(',')
        || !value.request || typeof value.request !== 'object' || Array.isArray(value.request)
        || JSON.stringify(value.request) !== JSON.stringify(request)
        || !value.quote || typeof value.quote !== 'object' || Array.isArray(value.quote)
        || typeof value.signature !== 'string'
        || !isEd25519Signature(value.signature)) {
        throw new Error('invalid_sponsored_upload_quote');
    }
    const quote = value.quote as Record<string, unknown>;
    const integers = [
        'expected_source_bytes', 'upload_fee_usdc', 'sponsor_fee_usdc',
        'total_fee_usdc', 'delegate_gas', 'delegate_deposit_yocto', 'issued_at_ms',
        'quote_block_height',
        'max_delegate_block_height', 'expires_at_ms',
    ];
    if (Object.keys(quote).sort().join(',') !== quoteKeys.sort().join(',')
        || integers.some((field) => (
            typeof quote[field] !== 'string' || !/^[1-9][0-9]*$/.test(quote[field] as string)
        ))
        || quote.domain !== 'youtick.sponsored-upload-quote'
        || quote.version !== '1'
        || quote.network !== NEAR_NETWORK
        || quote.contract_id !== NEAR_CONFIG.marketContractId
        || quote.creator_id !== request.creator_id
        || quote.job_id !== request.job_id
        || quote.expected_source_bytes !== request.expected_source_bytes
        || quote.delegate_receiver_id !== NEAR_CONFIG.usdcContractId
        || quote.delegate_method !== 'ft_transfer_call'
        || quote.delegate_gas !== GAS_CONSTANTS.mediumGas.toString()
        || quote.delegate_deposit_yocto !== '1'
        || !Number.isInteger(quote.quote_key_version)
        || quote.quote_key_version !== value.public_key_version
        || typeof quote.request_sha256 !== 'string'
        || !/^[0-9a-f]{64}$/.test(quote.request_sha256)
        || typeof quote.quote_id !== 'string'
        || !/^[0-9a-f]{64}$/.test(quote.quote_id)) {
        throw new Error('invalid_sponsored_upload_quote');
    }
    const requestSha256 = await sha256Hex(JSON.stringify(request));
    const uploadFee = BigInt(livepeerUploadFeeUsdc(Number(request.expected_source_bytes)));
    const now = BigInt(Date.now());
    const issuedAt = BigInt(quote.issued_at_ms as string);
    const expiresAt = BigInt(quote.expires_at_ms as string);
    if (quote.request_sha256 !== requestSha256
        || BigInt(quote.upload_fee_usdc as string) !== uploadFee
        || BigInt(quote.sponsor_fee_usdc as string) !== SPONSORED_UPLOAD_FEE_USDC
        || BigInt(quote.total_fee_usdc as string) !== uploadFee + SPONSORED_UPLOAD_FEE_USDC
        || issuedAt > now
        || now - issuedAt > 120_000n
        || expiresAt <= now
        || expiresAt <= issuedAt
        || expiresAt - issuedAt > 120_000n
        || BigInt(quote.max_delegate_block_height as string)
            - BigInt(quote.quote_block_height as string) !== 200n) {
        throw new Error('invalid_sponsored_upload_quote');
    }
    const canonicalMessage = [
        'domain', 'version', 'network', 'contract_id', 'creator_id', 'job_id',
        'request_sha256', 'expected_source_bytes', 'upload_fee_usdc',
        'sponsor_fee_usdc', 'total_fee_usdc', 'delegate_receiver_id',
        'delegate_method', 'delegate_gas', 'delegate_deposit_yocto',
        'issued_at_ms', 'quote_block_height', 'max_delegate_block_height',
        'expires_at_ms', 'quote_key_version',
    ]
        .map((field) => String(quote[field]))
        .join('\n');
    if (quote.quote_id !== await sha256Hex(canonicalMessage)) {
        throw new Error('invalid_sponsored_upload_quote');
    }
    return { quote: quote as unknown as SponsoredUploadQuote, signature: value.signature };
}

export async function prepareCreatorFeePaymentOptions(input: {
    accountId: string;
    jobId: string;
    expectedSourceBytes: number;
    gasReserveYocto: string;
    gasSponsoredUsdc?: boolean;
}): Promise<{
    selected: CreatorFeeAsset | null;
    usable: CreatorFeeAsset[];
    usdcFee: string;
    nearQuote: SignedNearCreatorFeeQuote | undefined;
}> {
    return measureVideoOperation('payment_options', async () => {
        if (!/^[1-9][0-9]*$/.test(input.gasReserveYocto)) {
            throw new Error('creator_fee_gas_reserve_not_configured');
        }
        const usdcFee = livepeerUploadFeeUsdc(input.expectedSourceBytes);
        const requiredUsdcFee = input.gasSponsoredUsdc
            ? (BigInt(usdcFee) + SPONSORED_UPLOAD_FEE_USDC).toString()
            : usdcFee;
        const balances = await readCreatorFeeBalances(input.accountId);
        const nearQuote = FEATURE_FLAGS.enableLivepeerNearCreatorFee
            ? await requestNearCreatorFeeQuote(input).catch(() => undefined)
            : undefined;
        const selection = selectCreatorFeeAsset({
            ...balances,
            usdcFee: requiredUsdcFee,
            nearFeeYocto: nearQuote?.quote.fee_near_yocto,
            gasReserveYocto: input.gasReserveYocto,
            gasSponsoredUsdc: input.gasSponsoredUsdc,
        });
        return { ...selection, usdcFee, nearQuote };
    }, input.expectedSourceBytes);
}

export function sponsoredUploadPaymentOptionsChanged(
    preparedSponsoredUsdc: boolean,
    hasMatchingCheckout: boolean,
): boolean {
    return preparedSponsoredUsdc && hasMatchingCheckout;
}

export function configuredCreatorFeeGasReserveYocto(): string {
    const value = process.env.NEXT_PUBLIC_LIVEPEER_CREATOR_FEE_GAS_RESERVE_YOCTO
        || process.env.NEXT_PUBLIC_PAYMENT_GAS_RESERVE_YOCTO
        || '';
    if (!/^[1-9][0-9]*$/.test(value)) {
        throw new Error('creator_fee_gas_reserve_not_configured');
    }
    return value;
}

async function parseNearCreatorFeeQuote(
    value: Record<string, unknown>,
    expected: { accountId: string; jobId: string; expectedSourceBytes: number },
    feeUsdMicro: string,
): Promise<NearCreatorFeeQuote> {
    const quote = value.quote;
    if (!quote || typeof quote !== 'object' || Array.isArray(quote)) {
        throw new Error('invalid_near_creator_fee_quote');
    }
    const input = quote as Record<string, unknown>;
    const integerFields = [
        'expected_source_bytes', 'fee_usd_micro', 'near_usd_micro', 'fee_near_yocto',
        'rate_timestamp_ms', 'expires_at_ms',
    ];
    if (Object.keys(input).sort().join(',') !== [
        'contract_id', 'creator_id', 'domain', 'expected_source_bytes', 'expires_at_ms',
        'fee_near_yocto', 'fee_usd_micro', 'job_id', 'near_usd_micro', 'network',
        'quote_id', 'quote_key_version', 'rate_source', 'rate_timestamp_ms', 'version',
    ].sort().join(',')
        || integerFields.some((field) => (
            typeof input[field] !== 'string' || !/^[1-9][0-9]*$/.test(input[field] as string)
        ))
        || input.domain !== 'youtick.creator-fee-quote'
        || input.version !== '1'
        || input.network !== NEAR_NETWORK
        || input.contract_id !== NEAR_CONFIG.marketContractId
        || input.creator_id !== expected.accountId
        || input.job_id !== expected.jobId
        || input.expected_source_bytes !== String(expected.expectedSourceBytes)
        || input.fee_usd_micro !== feeUsdMicro
        || input.rate_source !== 'outlayer-price-oracle-wrap-near-v1'
        || !Number.isInteger(input.quote_key_version)
        || (input.quote_key_version as number) < 1
        || typeof input.quote_id !== 'string'
        || !/^[0-9a-f]{64}$/.test(input.quote_id)
        || value.public_key_version !== input.quote_key_version
        || typeof value.signature !== 'string'
        || !isEd25519Signature(value.signature)) {
        throw new Error('invalid_near_creator_fee_quote');
    }
    const now = BigInt(Date.now());
    const rateTimestamp = BigInt(input.rate_timestamp_ms as string);
    const expiresAt = BigInt(input.expires_at_ms as string);
    const nearUsdMicro = BigInt(input.near_usd_micro as string);
    const expectedNearFee = (BigInt(feeUsdMicro) * (10n ** 24n) + nearUsdMicro - 1n)
        / nearUsdMicro;
    if (rateTimestamp > now
        || now - rateTimestamp > 60_000n
        || expiresAt <= now
        || expiresAt - rateTimestamp > 120_000n
        || input.fee_near_yocto !== expectedNearFee.toString()) {
        throw new Error('invalid_near_creator_fee_quote');
    }
    const canonicalMessage = [
        'domain', 'version', 'network', 'contract_id', 'creator_id', 'job_id',
        'expected_source_bytes', 'fee_usd_micro', 'near_usd_micro', 'fee_near_yocto',
        'rate_source', 'rate_timestamp_ms', 'expires_at_ms', 'quote_key_version',
    ].map((field) => String(input[field])).join('\n');
    if (input.quote_id !== await sha256Hex(canonicalMessage)) {
        throw new Error('invalid_near_creator_fee_quote');
    }
    return input as NearCreatorFeeQuote;
}

function isEd25519Signature(value: string): boolean {
    try {
        return Uint8Array.from(atob(value), (character) => character.charCodeAt(0)).length === 64;
    } catch {
        return false;
    }
}

async function reconcilePaidJob(jobId: string): Promise<Record<string, unknown> | null> {
    return viewContract<Record<string, unknown> | null>(
        getProvider(), NEAR_CONFIG.marketContractId, 'get_media_job', { job_id: jobId },
    );
}

function exactPaidJob(
    job: Record<string, unknown>,
    request: Record<string, string>,
    asset: CreatorFeeAsset,
): boolean {
    return samePaidJob(job, request, asset)
        && job.upload_public_key === request.upload_public_key
        && job.upload_key_expires_at_ms === request.upload_key_expires_at_ms;
}

function samePaidJob(
    job: Record<string, unknown>,
    request: Record<string, string>,
    asset: CreatorFeeAsset,
    profileId: string = PROFILE_ID,
): boolean {
    return request.profile_id === profileId
        && job.job_id === request.job_id
        && job.creator_id === request.creator_id
        && job.title === request.title
        && job.price_usdc === request.price_usdc
        && job.expected_source_bytes === request.expected_source_bytes
        && job.profile_id === request.profile_id
        && job.profile_config_sha256 === request.profile_config_sha256
        && job.fee_asset === asset
        && job.status === 'Authorized';
}

type UploadIntentInput = {
    accountId: string;
    jobId: string;
    generation: number;
    expectedSourceBytes: number;
    sourceFingerprintSha256: string;
    sourceType: LivepeerSourceType;
    recovery?: 'reconcile' | 'resume';
    signal?: AbortSignal;
    /**
     * Market profile id sent in the intent body; the Bridge requires it to equal the chain job's
     * `profile_id`. V1 omits it (`PROFILE_ID`); Market V2 passes `paid-media-v1` (lib/v2/upload).
     */
    profileId?: string;
    /**
     * Profile config hash sent in the intent body; the Bridge requires it to equal the chain job's
     * and selects the media provider by it. V1 omits it (unchanged behaviour); Market V2 passes the
     * hash its job was paid under (lib/v2/upload `v2UploadProfileHash` or the chain job's own).
     */
    profileConfigSha256?: string;
};

export type LivepeerUploadStatus = { job_id: string; generation: number; state: string };

export function requestLivepeerUploadIntent(input: UploadIntentInput & { recovery: 'reconcile' }): Promise<LivepeerUploadStatus>;
export function requestLivepeerUploadIntent(input: UploadIntentInput & { recovery: 'resume' }): Promise<LivepeerUploadIntent | LivepeerUploadStatus>;
export function requestLivepeerUploadIntent(input: UploadIntentInput & { recovery?: never }): Promise<LivepeerUploadIntent>;
export async function requestLivepeerUploadIntent(input: UploadIntentInput): Promise<LivepeerUploadIntent | LivepeerUploadStatus> {
    requireFeature();
    if (!Number.isSafeInteger(input.expectedSourceBytes)
        || input.expectedSourceBytes < 1
        || input.expectedSourceBytes > MEDIA_UPLOAD_POLICY.paidSourceMaxBytes) {
        throw new Error('source_limit_exceeded');
    }
    if (!/^[0-9a-f]{64}$/.test(input.sourceFingerprintSha256)) {
        throw new Error('invalid_source_fingerprint');
    }
    validateJobSessionIdentity(input.accountId, input.jobId);
    const session = loadLivepeerJobSessionKey(input.accountId, input.jobId);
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
        profile_id: input.profileId ?? PROFILE_ID,
        profile_config_sha256: input.profileConfigSha256 !== undefined
            ? storedProfileHash({ profile_id: input.profileId ?? PROFILE_ID, profile_config_sha256: input.profileConfigSha256 }, input.profileId)
            : FEATURE_FLAGS.publicTestnetVideoV1
                ? storedProfileHash(await reconcilePaidJob(input.jobId), input.profileId) : profiles.legacy.hash,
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
    if (input.recovery === 'reconcile' || (input.recovery === 'resume' && value.schema !== 'youtick.livepeer-upload-intent.v2')) {
        if (value.job_id !== input.jobId || value.generation !== input.generation
            || typeof value.state !== 'string'
            || !['UPLOAD_READY', 'UPLOADING', 'PROCESSING', 'READY_VERIFIED', 'FINALIZE_QUEUED',
                'FINALIZE_RETRY', 'ONCHAIN_PUBLISHED', 'PROVIDER_FAILED', 'UPLOAD_EXPIRED'].includes(value.state)) {
            throw new Error('livepeer_upload_status_unavailable');
        }
        observeVideoState(value.state);
        return { job_id: input.jobId, generation: input.generation, state: value.state };
    }
    const intent = parseIntent(value, { ...input, tusProvider: tusProviderFor(body.profile_config_sha256) });
    if (input.recovery === 'resume' && intent.created) throw new Error('invalid_livepeer_upload_intent');
    return intent;
}

export async function prepareLivepeerUploadResume(wallet: WalletInstance, input: {
    accountId: string; jobId: string; file: File; signal?: AbortSignal;
}): Promise<LivepeerUploadIntent | LivepeerUploadStatus> {
    requireFeature();
    if (!FEATURE_FLAGS.publicTestnetVideoV1) throw new Error('livepeer_resume_unavailable');
    validateJobSessionIdentity(input.accountId, input.jobId);
    if (!globalThis.navigator?.locks) throw new Error('livepeer_resume_browser_unsupported');
    return navigator.locks.request(livepeerJobSessionStorageKey(input.accountId, input.jobId), { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error('livepeer_resume_in_progress');
        input.signal?.throwIfAborted();
        const draft = await readLivepeerUploadDraft(input.accountId, input.file);
        if (!draft || draft.jobId !== input.jobId) throw new Error('livepeer_resume_file_mismatch');
        const source = validateLivepeerSourceFile(input.file);
        if (!source.ok) throw new Error(source.error);
        const progress = await readLivepeerUploadProgress(input.jobId, input.accountId);
        if (progress.publication) throw new Error('livepeer_already_published');
        if (progress.expired || !progress.deadlineAtMs) throw new Error('livepeer_upload_expired');
        const request = {
            creator_id: input.accountId, job_id: input.jobId, title: draft.title,
            price_usdc: parseLivepeerPriceUsdc(draft.price), expected_source_bytes: String(input.file.size),
            profile_id: PROFILE_ID, profile_config_sha256: storedProfileHash(progress.job),
        };
        if (!samePaidJob(progress.job, request, 'USDC')) throw new Error('livepeer_paid_job_conflict');
        let session = loadLivepeerJobSessionKey(input.accountId, input.jobId);
        if (session?.keyPair.getPublicKey().toString() !== progress.job.upload_public_key
            || Number(progress.job.upload_key_expires_at_ms) <= Date.now()) {
            if (draft.keyReplacementPending
                && await sha256Hex(progress.job.upload_public_key) !== draft.keyReplacementFingerprint) {
                throw new Error('livepeer_key_replacement_pending');
            }
            const accounts = await wallet.getAccounts?.();
            if (accounts?.[0]?.accountId !== input.accountId) throw new Error('livepeer_wallet_account_mismatch');
            input.signal?.throwIfAborted();
            const keyPair = KeyPair.fromRandom('ed25519');
            const publicKey = keyPair.getPublicKey().toString();
            const expiresAtMs = String(progress.deadlineAtMs);
            const keyReplacementFingerprint = await sha256Hex(publicKey);
            input.signal?.throwIfAborted();
            persistLivepeerJobSessionKey(input.accountId, input.jobId, keyPair, expiresAtMs);
            // A public-key digest can reconcile a closed tab; neither key nor capability is persisted.
            writeLivepeerUploadDraft(input.accountId, { ...draft, keyReplacementPending: true, keyReplacementFingerprint });
            let rejected = false;
            try {
                await measureVideoOperation('wallet_transaction', () => wallet.signAndSendTransaction({
                    receiverId: NEAR_CONFIG.marketContractId,
                    actions: [actions.functionCall('replace_upload_key', {
                        job_id: input.jobId, new_public_key: publicKey, expires_at_ms: expiresAtMs,
                    }, GAS_CONSTANTS.mediumGas, 0n)],
                }));
            } catch (error) {
                rejected = typeof error === 'object' && error !== null && 'code' in error && error.code === 4001;
            }
            input.signal?.throwIfAborted();
            if (!rejected) await waitForAuthorizedLivepeerJob(input.jobId, input.accountId, publicKey).catch(() => undefined);
            const current = await readLivepeerUploadProgress(input.jobId, input.accountId);
            if (current.publication) throw new Error('livepeer_already_published');
            if (current.job.upload_public_key !== publicKey || current.job.upload_key_expires_at_ms !== expiresAtMs) {
                if (rejected) {
                    setUploadDraftFlag(input.accountId, input.jobId, 'keyReplacementPending', false);
                    clearLivepeerJobSessionKey(input.accountId, input.jobId);
                    throw new Error('livepeer_wallet_rejected');
                }
                throw new Error('livepeer_key_replacement_pending');
            }
            if (current.expired) throw new Error('livepeer_upload_expired');
            session = loadLivepeerJobSessionKey(input.accountId, input.jobId);
        }
        if (!session) throw new Error('livepeer_session_key_missing');
        setUploadDraftFlag(input.accountId, input.jobId, 'keyReplacementPending', false);
        input.signal?.throwIfAborted();
        return requestLivepeerUploadIntent({
            accountId: input.accountId, jobId: input.jobId, generation: 1,
            expectedSourceBytes: input.file.size, sourceType: source.sourceType,
            sourceFingerprintSha256: draft.sourceFingerprintSha256, recovery: 'resume', signal: input.signal,
        });
    });
}

export async function heartbeatLivepeerUploadLease(input: {
    accountId: string;
    intent: LivepeerUploadIntent;
    signal?: AbortSignal;
}): Promise<string> {
    requireFeature();
    validateJobSessionIdentity(input.accountId, input.intent.job_id);
    const session = loadLivepeerJobSessionKey(input.accountId, input.intent.job_id);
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

export async function cancelLivepeerUpload(input: {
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
    const session = loadLivepeerJobSessionKey(input.accountId, input.jobId);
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
 * creator's own limit). The V1 Bridge never sends it.
 */
export type LivepeerAdmissionReason = 'active_upload' | 'daily_limit' | 'capacity' | 'source_too_large'
    | 'reservation_budget';

// Keeps the `admission_denied` code for existing handling and adds the Bridge's reason.
export class LivepeerAdmissionDeniedError extends Error {
    constructor(readonly reason: LivepeerAdmissionReason | null, readonly retryAtMs: number | null) {
        super('admission_denied');
    }
}

const ADMISSION_REASONS: readonly LivepeerAdmissionReason[] = [
    'active_upload', 'daily_limit', 'capacity', 'source_too_large', 'reservation_budget',
];

export async function preflightLivepeerUpload(input: {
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
            throw new LivepeerAdmissionDeniedError(reason, retryAtMs);
        }
        throw new Error(typeof value.error === 'string'
            ? value.error
            : `livepeer_control_http_${response.status}`);
    }
    if (value.available !== true) throw new Error('invalid_upload_preflight');
}

export async function uploadLivepeerSource(
    file: File,
    intent: LivepeerUploadIntent,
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
        chunkSize: MEDIA_UPLOAD_POLICY.livepeerTusChunkBytes,
        parallelUploads: 1,
        retryDelays: LIVEPEER_TUS_RETRY_DELAYS_MS,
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
    sourceType: LivepeerSourceType;
    tusProvider: TusProvider;
}): LivepeerUploadIntent {
    if (value.schema !== 'youtick.livepeer-upload-intent.v2'
        || value.job_id !== expected.jobId
        || value.generation !== expected.generation
        || value.expected_source_bytes !== String(expected.expectedSourceBytes)
        || value.source_type !== expected.sourceType
        || value.chunk_bytes !== MEDIA_UPLOAD_POLICY.livepeerTusChunkBytes
        || typeof value.tus_endpoint !== 'string'
        || !isLivepeerTusUrl(value.tus_endpoint, expected.tusProvider)
        || typeof value.lease_id !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.lease_id)
        || typeof value.lease_expires_at_ms !== 'string'
        || !/^[1-9][0-9]{12,15}$/.test(value.lease_expires_at_ms)
        || BigInt(value.lease_expires_at_ms) <= BigInt(Date.now())
        || value.heartbeat_interval_ms !== 5 * 60 * 1000
        || typeof value.created !== 'boolean') {
        throw new Error('invalid_livepeer_upload_intent');
    }
    intentTusProviders.set(value, expected.tusProvider);
    return value as LivepeerUploadIntent;
}

function validateUpload(file: File, intent: LivepeerUploadIntent): void {
    const sourceType = livepeerSourceType(file);
    if (!Number.isSafeInteger(file.size)
        || file.size < 1
        || file.size > MEDIA_UPLOAD_POLICY.paidSourceMaxBytes
        || String(file.size) !== intent.expected_source_bytes
        || sourceType !== intent.source_type
        || intent.chunk_bytes !== MEDIA_UPLOAD_POLICY.livepeerTusChunkBytes
        || !isLivepeerTusUrl(intent.tus_endpoint, intentTusProviders.get(intent) ?? 'studio')) {
        throw new Error('invalid_livepeer_upload');
    }
}

// tus retries after a transient failure (network error, 423, 5xx), spread over about 100 s so a
// short connection drop does not end a paid upload; the lease heartbeat keeps running meanwhile.
// A longer outage ends in livepeer_upload_failed, and the paid job stays resumable from the offset
// the host holds. An offline browser retries too: the next attempt simply fails fast if still offline.
const LIVEPEER_TUS_RETRY_DELAYS_MS = [0, 1000, 3000, 5000, 10000, 20000, 30000, 30000];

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

function isLivepeerTusUrl(value: string, provider: TusProvider): boolean {
    try {
        const url = new URL(value);
        // Stream also refuses userinfo, as the Bridge does; the Studio (V1) rule stays as it was.
        if (provider === 'stream' && (url.username || url.password)) return false;
        return url.origin === TUS_ORIGINS[provider];
    } catch {
        return false;
    }
}

function tusProviderFor(profileConfigSha256: string): TusProvider {
    return profileConfigSha256 === STREAM_PROFILE_HASH ? 'stream' : 'studio';
}

function requireFeature(): void {
    if (!FEATURE_FLAGS.enablePaidMediaLivepeerV1) throw new Error('livepeer_control_disabled');
}

function requireNearCreatorFee(): void {
    if (!FEATURE_FLAGS.enableLivepeerNearCreatorFee) {
        throw new Error('near_creator_fee_disabled');
    }
}

export function validateJobSessionIdentity(accountId: string, jobId: string): void {
    if (!ACCOUNT_ID_PATTERN.test(accountId) || !JOB_ID_PATTERN.test(jobId)) {
        throw new Error('invalid_livepeer_session');
    }
}

export function livepeerJobSessionStorageKey(accountId: string, jobId: string): string {
    return FEATURE_FLAGS.publicTestnetVideoV1
        ? `${LIVEPEER_SESSION_STORAGE_PREFIX}${NEAR_NETWORK}:${NEAR_CONFIG.marketContractId}:${accountId}:${jobId}`
        : `${LIVEPEER_SESSION_STORAGE_PREFIX}${accountId}:${jobId}`;
}

export function persistLivepeerJobSessionKey(
    accountId: string,
    jobId: string,
    keyPair: KeyPair,
    uploadKeyExpiresAtMs: string,
): void {
    if (typeof window === 'undefined') throw new Error('livepeer_session_storage_unavailable');
    const storageKey = livepeerJobSessionStorageKey(accountId, jobId);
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

function persistSponsoredDelegate(accountId: string, jobId: string, value: string): void {
    if (typeof window === 'undefined'
        || value.length < 64
        || value.length % 4 !== 0
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
        throw new Error('invalid_sponsored_upload_delegate');
    }
    const storageKey = livepeerJobSessionStorageKey(accountId, jobId);
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) throw new Error('livepeer_session_key_missing');
    try {
        const session = JSON.parse(raw) as Record<string, unknown>;
        session.sponsoredDelegateBase64 = value;
        sessionStorage.setItem(storageKey, JSON.stringify(session));
    } catch {
        throw new Error('livepeer_session_storage_unavailable');
    }
}

function clearSponsoredDelegate(accountId: string, jobId: string): void {
    if (typeof window === 'undefined') return;
    const storageKey = livepeerJobSessionStorageKey(accountId, jobId);
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return;
    try {
        const session = JSON.parse(raw) as Record<string, unknown>;
        delete session.sponsoredDelegateBase64;
        sessionStorage.setItem(storageKey, JSON.stringify(session));
    } catch {
        sessionStorage.removeItem(storageKey);
    }
}

export function loadLivepeerJobSessionKey(accountId: string, jobId: string): LivepeerJobSession | null {
    if (typeof window === 'undefined') return null;
    const storageKey = livepeerJobSessionStorageKey(accountId, jobId);
    const raw = sessionStorage.getItem(storageKey);
    if (raw === null) return null;
    try {
        const value = JSON.parse(raw) as {
            secretKey?: string;
            publicKey?: string;
            uploadKeyExpiresAtMs?: string;
            sponsoredDelegateBase64?: string;
        };
        if (typeof value.secretKey !== 'string'
            || typeof value.publicKey !== 'string'
            || typeof value.uploadKeyExpiresAtMs !== 'string'
            || !/^[1-9][0-9]{0,15}$/.test(value.uploadKeyExpiresAtMs)
            || BigInt(value.uploadKeyExpiresAtMs) <= BigInt(Date.now())
            || (value.sponsoredDelegateBase64 !== undefined
                && (value.sponsoredDelegateBase64.length < 64
                    || value.sponsoredDelegateBase64.length % 4 !== 0
                    || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.sponsoredDelegateBase64)))) {
            throw new Error('invalid_session_key');
        }
        const keyPair = KeyPair.fromString(value.secretKey as KeyPairString);
        if (keyPair.getPublicKey().toString() !== value.publicKey) {
            throw new Error('invalid_session_key');
        }
        return {
            keyPair,
            uploadKeyExpiresAtMs: value.uploadKeyExpiresAtMs,
            sponsoredDelegateBase64: value.sponsoredDelegateBase64,
        };
    } catch {
        // Reads preserve recovery evidence; only explicit replacement or cleanup writes it.
        return null;
    }
}

export function clearLivepeerJobSessionKey(accountId: string, jobId: string): void {
    if (typeof window === 'undefined') return;
    sessionStorage.removeItem(livepeerJobSessionStorageKey(accountId, jobId));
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
        const url = new URL(route, APP_CONFIG.livepeerBridgeUrl);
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

export function storedProfileHash(job: Record<string, unknown> | null, profileId: string = PROFILE_ID): string {
    const hash = job?.profile_config_sha256;
    const known = Object.values(profiles).some((entry) => entry.hash === hash)
        || (profileId === MARKET_V2_PROFILE_ID && hash === STREAM_PROFILE_HASH);
    if (job?.profile_id !== profileId || !known) {
        throw new Error('livepeer_paid_job_conflict');
    }
    return hash as string;
}

async function currentPublicProfile(profileId: string = PROFILE_ID): Promise<string> {
    const policy = await viewContract<Record<string, unknown>>(getProvider(), NEAR_CONFIG.marketContractId, 'get_public_upload_policy');
    const entries = policy?.profiles;
    const expected = Array.isArray(entries) && entries.length === 1 ? [profiles.legacy]
        : Array.isArray(entries) && entries.length === 2 ? [profiles.adaptive, profiles.legacy]
            : [profiles.fullHd, profiles.adaptive, profiles.legacy];
    if (policy?.environment !== 'public-testnet' || policy.network !== NEAR_NETWORK
        || policy.market_contract_id !== NEAR_CONFIG.marketContractId || policy.version !== 1
        || policy.max_source_bytes !== '5000000000' || policy.job_ttl_ms !== '86400000'
        || policy.signed_quote_required !== true || !Array.isArray(entries) || entries.length !== expected.length
        || entries.some((entry, index) => entry?.profile_id !== profileId || entry?.profile_config_sha256 !== expected[index].hash)) {
        throw new Error('deployment_binding_mismatch');
    }
    return expected[0].hash;
}
