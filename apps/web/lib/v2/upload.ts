// Direct card uploads use the local Studio key and a scoped sponsored activation.
// Legacy V2 upload through NEAR Auth (roadmap E5b.4). A creator who signed in with Google or a passkey
// has no wallet; the two upload steps that need the account's signature go through one approval
// each on the NEAR Auth screen, which the relayer turns into an MPC signature and relays:
// - the upload fee: USDC `ft_transfer_call` to Market V2 with a plain `create_paid_job` message
//   (protocol/youtick-market-v2 `upload_msg`: no sponsor quote, no playback session);
// - `replace_upload_key` when the per-job upload key is lost.
// Every other step (preflight, intent, tus upload, heartbeat) is signed by the per-job upload key
// and uses the Stream upload client. The job is confirmed only by `get_media_job` on chain.
import { STUDIO_DOMAIN } from '../../../../protocol/youtick-market-v2/direct-studio';
import { KeyPair, PublicKey, actions, buildDelegateAction, encodeDelegateAction } from 'near-api-js';
import { hasTitleContent } from '../../../../protocol/paid-media-v1/title';
import { requestDelegateApproval, type OidcEnvironment, type PopupLike } from '../near-auth/oidc';
import { NEAR_CONFIG, V2_MEDIA_CONFIG } from '../constants';
import { hexEncode } from '../crypto/codec';
import { testnetWalletAccount, walletCall, walletConfigured, type DirectWallet } from './direct-wallet';
import { formatUsdc, readMediaUploadProgress, type MediaJob } from '../media-publication';
import {
    STREAM_PROFILE_HASH,
    clearMediaJobSessionKey,
    clearMediaUploadDraft,
    clearUploadRecovery,
    fingerprintMediaSource,
    mediaUploadFeeUsdc,
    loadMediaJobSessionKey,
    persistMediaJobSessionKey,
    readMediaUploadDraft,
    readStoredUploadDraft,
    readUploadRecovery,
    parseMediaPriceUsdc,
    requestMediaUploadIntent,
    setUploadDraftFlag,
    validateJobSessionIdentity,
    validateMediaSourceFile,
    writeMediaUploadDraft,
    type MediaUploadDraft,
    type MediaSourceType,
    type MediaUploadIntent,
    type MediaUploadStatus,
} from '../media-upload';
import type { V2Config } from './config';
import type { StudioKey } from './direct-studio';
import type { ViewContract } from './tickets';

/**
 * Market V2 profile id (protocol/youtick-market-v2 `upload_msg`); must match
 * workers/relayer/src/upload.ts `UPLOAD_PROFILE_ID`.
 */
export const PROFILE_ID = 'paid-media-v1';
/** Must match workers/relayer/src/upload.ts: the relayer rebuilds these exact bytes. */
export const UPLOAD_GAS = 100_000_000_000_000n;
export const UPLOAD_DEPOSIT = 1n;
export const UPLOAD_KEY_GAS = 100_000_000_000_000n;
export const UPLOAD_KEY_DEPOSIT = 0n;
/** Blocks the approval stays valid for; the relayer accepts at most 1,200. */
export const DELEGATE_TTL_BLOCKS = 600n;
/** Market V2 refuses a lower ticket price. */
export const MIN_TICKET_PRICE_USDC = 5_000_000n;
/** How long a fresh upload key stays valid; the Bridge's upload window is shorter. */
export const UPLOAD_KEY_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const MAX_TITLE_BYTES = 200;
const MAX_SOURCE_BYTES = 20_000_000_000n;
export const STREAM_PROCESSING_WAIT_MS = 30 * 60 * 1000;
export const PROCESSING_POLL_MS = 5_000;
/**
 * Every how many chain polls the processing wait asks the Bridge whether the job ended
 * (`recovery: 'reconcile'`, one minute). A failed encode (`PROVIDER_FAILED`: duration over the
 * cap, a deleted video) or an expired upload is otherwise invisible on chain and would show only as
 * the processing timeout, with the job offered for Resume.
 */
export const PROCESSING_PROBE_EVERY = 12;

/**
 * A Stream-profile fee is paid only while the Bridge reports its Stream adapter configured
 * (`/__health` `streamConfigured`); anything else stops before the approval, so no fee is taken.
 */
export async function requireStreamConfigured(fetcher: typeof fetch, bridgeUrl: string): Promise<void> {
    let value: Record<string, unknown> = {};
    try {
        const response = await fetcher(`${bridgeUrl}/__health`, {
            method: 'GET', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(15_000),
        });
        if (response.ok) value = await response.json().catch(() => ({})) as Record<string, unknown>;
    } catch {
        // Unreachable counts as not configured.
    }
    if (value.streamConfigured !== true || value.newUploadReady !== true) throw new UploadError('media_provider_not_ready');
}

export interface UploadArgs {
    receiver_id: string;
    amount: string;
    msg: string;
}

export interface UploadKeyArgs {
    job_id: string;
    new_public_key: string;
    expires_at_ms: string;
}

export interface MediaJobView {
    job_id: string;
    creator_id: string;
    title: string;
    price_usdc: string;
    expected_source_bytes: string;
    profile_id: string;
    profile_config_sha256: string;
    status: string;
    upload_public_key: string;
    upload_key_expires_at_ms: string;
    fee_asset: string;
    fee_quote_hash?: string | null;
    fee_amount?: string;
}

export interface UploadDeps {
    view: ViewContract;
    /** Mark the draft after approval, before a fee request can leave the tab. */
    beforeFeeRelay?: () => void;
    /** Final-state access key of the user's account: nonce and the block height it was read at. */
    accessKey: (accountId: string, publicKey: string) => Promise<{ nonce: bigint; blockHeight: bigint }>;
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    oidc?: OidcEnvironment;
    randomNonce?: () => string;
}

export class UploadError extends Error {}

export function validUploadTitle(value: string): boolean {
    const title = value.trim();
    return hasTitleContent(title) && new TextEncoder().encode(title).length <= MAX_TITLE_BYTES && !/[\p{Cc}]/u.test(title);
}

/** The `create_paid_job` message with its keys in protocol order; the relayer refuses any other. */
export function buildUploadMessage(input: {
    jobId: string; title: string; priceUsdc: string; expectedSourceBytes: string; profileConfigSha256: string;
    uploadPublicKey: string; uploadKeyExpiresAtMs: string;
}): string {
    const title = input.title.trim();
    if (!validUploadTitle(title)) throw new UploadError('invalid_title');
    if (!/^[1-9][0-9]{0,38}$/.test(input.priceUsdc) || BigInt(input.priceUsdc) < MIN_TICKET_PRICE_USDC) throw new UploadError('invalid_ticket_price');
    if (!/^[1-9][0-9]{0,19}$/.test(input.expectedSourceBytes) || BigInt(input.expectedSourceBytes) > MAX_SOURCE_BYTES) {
        throw new UploadError('source_limit_exceeded');
    }
    if (input.profileConfigSha256 !== STREAM_PROFILE_HASH || !/^[1-9][0-9]{0,19}$/.test(input.uploadKeyExpiresAtMs)) throw new UploadError('upload_invalid');
    return JSON.stringify({
        action: 'create_paid_job',
        job_id: input.jobId,
        title,
        price_usdc: input.priceUsdc,
        expected_source_bytes: input.expectedSourceBytes,
        profile_id: PROFILE_ID,
        profile_config_sha256: input.profileConfigSha256,
        upload_public_key: input.uploadPublicKey,
        upload_key_expires_at_ms: input.uploadKeyExpiresAtMs,
    });
}

function delegateBytes(input: {
    senderId: string; receiverId: string; publicKey: string; nonce: bigint; maxBlockHeight: bigint;
    method: string; args: object; gas: bigint; deposit: bigint;
}): Uint8Array {
    return encodeDelegateAction(buildDelegateAction({
        senderId: input.senderId,
        receiverId: input.receiverId,
        publicKey: PublicKey.fromString(input.publicKey),
        nonce: input.nonce,
        maxBlockHeight: input.maxBlockHeight,
        actions: [actions.functionCall(input.method, { ...input.args }, input.gas, input.deposit)],
    }));
}

export function uploadDelegateBytes(input: {
    senderId: string; publicKey: string; usdcContractId: string; args: UploadArgs; nonce: bigint; maxBlockHeight: bigint;
}): Uint8Array {
    return delegateBytes({
        senderId: input.senderId, receiverId: input.usdcContractId, publicKey: input.publicKey, nonce: input.nonce,
        maxBlockHeight: input.maxBlockHeight, method: 'ft_transfer_call', args: input.args, gas: UPLOAD_GAS, deposit: UPLOAD_DEPOSIT,
    });
}

export function uploadKeyDelegateBytes(input: {
    senderId: string; publicKey: string; marketContractId: string; args: UploadKeyArgs; nonce: bigint; maxBlockHeight: bigint;
}): Uint8Array {
    return delegateBytes({
        senderId: input.senderId, receiverId: input.marketContractId, publicKey: input.publicKey, nonce: input.nonce,
        maxBlockHeight: input.maxBlockHeight, method: 'replace_upload_key', args: input.args, gas: UPLOAD_KEY_GAS, deposit: UPLOAD_KEY_DEPOSIT,
    });
}

async function postJson(fetcher: typeof fetch, url: string, body: unknown): Promise<{ status: number; value: Record<string, unknown> }> {
    let response: Response;
    try {
        response = await fetcher(url, {
            method: 'POST', cache: 'no-store', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(45_000),
        });
    } catch {
        throw new UploadError('relayer_unavailable');
    }
    const value = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { status: response.status, value };
}

function errorCode(value: Record<string, unknown>, fallback: string): string {
    return typeof value.error === 'string' && /^[a-z_]{1,64}$/.test(value.error) ? value.error : fallback;
}

function toUploadError(error: unknown): UploadError {
    if (error instanceof UploadError) return error;
    return new UploadError(error instanceof Error && /^[a-z_]{1,64}$/.test(error.message) ? error.message : 'upload_failed');
}

interface Session {
    accountId: string;
    publicKey: string;
    studio?: StudioKey;
    wallet?: DirectWallet;
    deviceSession?: string;
}

interface RelayInput {
    config: V2Config;
    session: Session;
    popup: PopupLike;
    redirectUri: string;
    deps: UploadDeps;
    path: '/v1/uploads' | '/v1/upload-keys';
    /** Codes the relayer answers when the chain already holds the result; the caller then only confirms. */
    alreadyDone: readonly string[];
}

/**
 * One NEAR Auth approval of `bytes`, relayed through the relayer route. The signing token is sent
 * once: it expires within about a minute, and the user's nonce moves once the relay lands, so a
 * pending relay is followed by its id on the status route. Resolves with `relayed` or `exists`.
 */
async function relayApproval(input: RelayInput, bytes: Uint8Array, fields: { nonce: bigint; maxBlockHeight: bigint; args: object }): Promise<'relayed' | 'exists'> {
    const { config, deps } = input;
    if (config.direct || !config.auth.provider) throw new UploadError('approval_rejected');
    const fetcher = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    const accessToken = await requestDelegateApproval(input.popup, {
        issuer: config.auth.provider.issuer, clientId: config.auth.clientId, redirectUri: input.redirectUri,
        nonce: deps.randomNonce?.() ?? crypto.randomUUID(), audience: config.auth.provider.signingAudience, delegateBytes: bytes,
    }, deps.oidc);
    if (input.path === '/v1/uploads') deps.beforeFeeRelay?.();
    let relayed = await postJson(fetcher, `${config.relayerUrl}${input.path}`, {
        access_token: accessToken, args: fields.args, nonce: fields.nonce.toString(), max_block_height: fields.maxBlockHeight.toString(),
    });
    if (input.alreadyDone.includes(errorCode(relayed.value, ''))) return 'exists';
    const uploadId = relayed.value.uploadId;
    for (let attempt = 0; relayed.status !== 200; attempt += 1) {
        if (relayed.status !== 202 || typeof uploadId !== 'string' || !/^[0-9a-f]{64}$/.test(uploadId) || attempt >= 20) {
            // A failed status read does not undo a fee the relay already accepted.
            if (input.path === '/v1/uploads' && attempt > 0) throw new UploadError('upload_pending');
            throw new UploadError(errorCode(relayed.value, 'upload_pending'));
        }
        await sleep(3_000);
        relayed = await postJson(fetcher, `${config.relayerUrl}/v1/uploads/status`, { upload_id: uploadId });
    }
    return 'relayed';
}

async function readJob(deps: UploadDeps, marketContractId: string, jobId: string): Promise<MediaJobView | null> {
    return deps.view<MediaJobView | null>(marketContractId, 'get_media_job', { job_id: jobId });
}

export function clearStudioUpload(accountId: string, jobId: string) {
    if (readStoredUploadDraft(accountId)?.jobId === jobId) clearMediaUploadDraft(accountId);
    clearMediaJobSessionKey(accountId, jobId);
    clearUploadRecovery(accountId, jobId);
}

/**
 * A saved draft is a hint, never proof of payment. Check the same job on Market V2 before
 * replacing the draft or offering Resume. The original file is verified by its fingerprint.
 */
export async function checkStudioUpload(view: ViewContract, contractId: string, accountId: string, file: File) {
    const stored = readStoredUploadDraft(accountId);
    const recovery = readUploadRecovery(accountId);
    const jobId = recovery?.jobId ?? stored?.jobId;
    if (!jobId) return null;
    const job = await view<MediaJobView | null>(contractId, 'get_media_job', { job_id: jobId });
    const marker = recovery ?? stored;
    if (job && marker?.cardOrderId && (job.fee_asset !== 'CARD_USD' || job.fee_quote_hash !== marker.cardReference
        || job.fee_amount !== String(BigInt(mediaUploadFeeUsdc(file.size)) / 10_000n))) throw new UploadError('media_paid_job_conflict');
    // Rotation clears the prior approval for every unfinished direct job, including wallet fees.
    const needsActivation = job?.status === 'Authorized' && job.upload_public_key === ''
        && (job.fee_asset === 'CARD_USD' || job.fee_asset === 'USDC');
    if (job?.status === 'Voided') throw new UploadError('card_upload_closed');
    if (recovery && stored?.jobId !== jobId) {
        if (!job) throw new UploadError('upload_not_confirmed');
        if (job.job_id !== jobId || job.creator_id !== accountId) throw new UploadError('media_paid_job_conflict');
        if (job.status === 'Published') {
            clearStudioUpload(accountId, jobId);
            return null;
        }
        requireStreamJob(job);
        if (job.status !== 'Authorized') throw new UploadError('upload_not_confirmed');
        if (job.expected_source_bytes !== String(file.size) || await fingerprintMediaSource(file) !== recovery.sourceFingerprintSha256) {
            throw new UploadError('media_resume_file_mismatch');
        }
        const price = formatUsdc(job.price_usdc);
        writeMediaUploadDraft(accountId, {
            schema: 'youtick.stream-ui-draft.v2', jobId, stage: 'authorized', paymentAttempted: true,
            sourceName: file.name, sourceBytes: file.size, sourceLastModified: file.lastModified,
            sourceFingerprintSha256: recovery.sourceFingerprintSha256, title: job.title, price,
            cardOrderId: recovery.cardOrderId, cardReference: recovery.cardReference,
        });
        return { state: 'paid', jobId, title: job.title, price, processing: false, needsActivation };
    }
    if (!job && !recovery && stored?.stage === 'payment_pending' && !stored.paymentAttempted) return null;
    const draft = await readMediaUploadDraft(accountId, file);
    if (job?.status === 'Published' && job.creator_id === accountId && job.job_id === jobId && !draft) {
        clearStudioUpload(accountId, jobId);
        return null;
    }
    if (!draft || draft.jobId !== jobId) throw new UploadError('media_resume_file_mismatch');
    if (job && (job.job_id !== draft.jobId || job.creator_id !== accountId || job.title !== draft.title
        || job.price_usdc !== parseMediaPriceUsdc(draft.price) || job.expected_source_bytes !== String(file.size))) {
        throw new UploadError('media_paid_job_conflict');
    }
    if (job) requireStreamJob(job);
    const state = job?.status === 'Published' ? 'published' : job?.status === 'Authorized' ? 'paid' : 'pending';
    return { state, jobId: draft.jobId, title: draft.title, price: draft.price, processing: !needsActivation && draft.stage === 'provider_processing', needsActivation };
}

/** Polls final state until the job carries `uploadPublicKey` for this creator. */
async function confirmUploadKey(deps: UploadDeps, marketContractId: string, accountId: string, jobId: string, uploadPublicKey: string): Promise<MediaJobView> {
    const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 0; attempt < 10; attempt += 1) {
        const job = await readJob(deps, marketContractId, jobId).catch(() => null);
        if (job && job.creator_id === accountId && job.upload_public_key === uploadPublicKey) return job;
        await sleep(2_000);
    }
    throw new UploadError('upload_not_confirmed');
}

function requireStreamJob(job: Partial<MediaJobView>): string {
    if (job.profile_id !== PROFILE_ID || job.profile_config_sha256 !== STREAM_PROFILE_HASH) {
        throw new UploadError('media_paid_job_conflict');
    }
    return STREAM_PROFILE_HASH;
}

export interface AuthorizedV2Job {
    /** Per-job upload public key. */
    publicKey: string;
    /** Hash the job is paid under, for the upload intent: the chain's for a reused job. */
    profileConfigSha256: string;
}

async function payDirectFee(config: V2Config, session: Session, args: UploadArgs, deps: UploadDeps, signal?: AbortSignal) {
    const { studio, wallet } = session;
    if (!studio || !wallet || !walletConfigured(config) || !testnetWalletAccount(wallet.accountId)) {
        throw new UploadError('approval_rejected');
    }
    await requireDirectStudio(config, session, deps.view);
    if (await deps.view(config.marketContractId, 'get_creator_wallet', { creator_id: session.accountId }) !== wallet.accountId) {
        throw new UploadError('approval_rejected');
    }
    const balance = await deps.view<string>(NEAR_CONFIG.usdcContractId, 'ft_balance_of', { account_id: wallet.accountId });
    if (typeof balance !== 'string' || !/^(0|[1-9][0-9]{0,38})$/.test(balance) || BigInt(balance) < BigInt(args.amount)) {
        throw new UploadError('insufficient_balance');
    }
    // The canonical legacy builder already validated each typed field. Sign the exact Studio
    // variant independently of the wallet's approval of the token transfer.
    const msg = JSON.parse(args.msg);
    const titleHash = hexEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(msg.title))));
    msg.action = 'create_studio_job';
    msg.creator_public_key = studio.publicKey;
    msg.creator_signature = await studio.sign([STUDIO_DOMAIN, config.auth.network, config.marketContractId, msg.action,
        session.accountId, wallet.accountId, msg.job_id, titleHash, msg.price_usdc, msg.expected_source_bytes, msg.profile_id,
        msg.profile_config_sha256, msg.upload_public_key, msg.upload_key_expires_at_ms, args.amount].join('\n'));
    signal?.throwIfAborted();
    if (!deps.beforeFeeRelay || readUploadRecovery(session.accountId)) throw new UploadError('media_pending_upload_exists');
    deps.beforeFeeRelay();
    if (readUploadRecovery(session.accountId)?.jobId !== msg.job_id) throw new UploadError('media_draft_write_failed');
    try {
        await walletCall(wallet, NEAR_CONFIG.usdcContractId, 'ft_transfer_call', { ...args, msg: JSON.stringify(msg) },
            UPLOAD_GAS.toString(), UPLOAD_DEPOSIT.toString(), undefined, signal);
    } catch (error) {
        // Only a refusal before handing the call to the wallet allows a new fee attempt.
        if (error instanceof Error && error.message === 'wallet_changed') throw new UploadError('approval_rejected');
        // A lost response still needs a final-state check of this same job.
    }
    signal?.throwIfAborted();
}

/**
 * Pays the upload fee for a new job and returns the per-job upload public key with the job's
 * profile hash. The relayer is asked only after the chain shows no job under this id; an
 * identical authorized job is reused under its own on-chain hash, a job whose upload key is lost
 * needs `prepareV2UploadResume`.
 */
export async function authorizeV2PaidJob(input: {
    config: V2Config;
    usdcContractId: string;
    session: Session;
    jobId: string;
    title: string;
    priceUsdc: string;
    expectedSourceBytes: number;
    popup: PopupLike | null;
    redirectUri: string;
    deps: UploadDeps;
    signal?: AbortSignal;
}): Promise<AuthorizedV2Job> {
    const { config, session, deps } = input;
    const now = deps.now ?? (() => Date.now());
    const closePopup = () => { if (input.popup && !input.popup.closed) input.popup.close(); };
    try {
        input.signal?.throwIfAborted();
        if (config.direct && (input.usdcContractId !== NEAR_CONFIG.usdcContractId || !session.wallet || !session.studio)) {
            throw new UploadError('approval_rejected');
        }
        validateJobSessionIdentity(session.accountId, input.jobId);
        const profileConfigSha256 = STREAM_PROFILE_HASH;
        const existing = loadMediaJobSessionKey(session.accountId, input.jobId);
        const keyPair = existing?.keyPair ?? KeyPair.fromRandom('ed25519');
        const publicKey = keyPair.getPublicKey().toString();
        const uploadKeyExpiresAtMs = existing?.uploadKeyExpiresAtMs ?? String(now() + UPLOAD_KEY_LIFETIME_MS - (config.direct ? 60_000 : 0));
        const expectedSourceBytes = String(input.expectedSourceBytes);
        const msg = buildUploadMessage({
            jobId: input.jobId, title: input.title, priceUsdc: input.priceUsdc, expectedSourceBytes,
            profileConfigSha256, uploadPublicKey: publicKey, uploadKeyExpiresAtMs,
        });
        const onChain = await readJob(deps, config.marketContractId, input.jobId);
        if (onChain) {
            if (config.direct) throw new UploadError('media_resume_required');
            if (onChain.creator_id !== session.accountId) throw new UploadError('media_paid_job_conflict');
            if (onChain.upload_public_key === publicKey && onChain.status === 'Authorized') {
                closePopup();
                return { publicKey, profileConfigSha256: requireStreamJob(onChain) };
            }
            // Same job, lost or expired key: the resume path replaces the key instead of paying again.
            throw new UploadError('media_resume_required');
        }
        const args: UploadArgs = { receiver_id: config.marketContractId, amount: mediaUploadFeeUsdc(input.expectedSourceBytes), msg };
        if (V2_MEDIA_CONFIG.profile !== 'stream') throw new UploadError('media_provider_not_ready');
        await requireStreamConfigured(deps.fetch ?? ((...request: Parameters<typeof fetch>) => fetch(...request)), config.bridgeUrl);
        if (config.direct) {
            const draft = readStoredUploadDraft(session.accountId);
            if (!draft || draft.jobId !== input.jobId || draft.paymentAttempted || draft.cardOrderId
                || draft.title !== input.title.trim() || parseMediaPriceUsdc(draft.price) !== input.priceUsdc
                || draft.sourceBytes !== input.expectedSourceBytes || readUploadRecovery(session.accountId)) {
                throw new UploadError('media_pending_upload_exists');
            }
            if (!existing) persistMediaJobSessionKey(session.accountId, input.jobId, keyPair, uploadKeyExpiresAtMs);
            await payDirectFee(config, session, args, deps, input.signal);
        } else {
            if (!input.popup || !config.auth.provider) throw new UploadError('approval_rejected');
            const key = await deps.accessKey(session.accountId, session.publicKey);
            const nonce = key.nonce + 1n;
            const maxBlockHeight = key.blockHeight + DELEGATE_TTL_BLOCKS;
            const bytes = uploadDelegateBytes({ senderId: session.accountId, publicKey: session.publicKey, usdcContractId: input.usdcContractId, args, nonce, maxBlockHeight });
            // This tab can reuse its key after a reload. A new tab requests a replacement for the same job.
            if (!existing) persistMediaJobSessionKey(session.accountId, input.jobId, keyPair, uploadKeyExpiresAtMs);
            input.signal?.throwIfAborted();
            await relayApproval({ config, session, popup: input.popup, redirectUri: input.redirectUri, deps, path: '/v1/uploads', alreadyDone: ['job_exists'] },
                bytes, { nonce, maxBlockHeight, args });
        }
        // The relay landed; only the chain says whether the Market created the job or refunded the fee.
        const confirmed = await confirmUploadKey(deps, config.marketContractId, session.accountId, input.jobId, publicKey);
        if (config.direct) {
            const draft = readStoredUploadDraft(session.accountId);
            if (!draft || confirmed.upload_key_expires_at_ms !== uploadKeyExpiresAtMs || confirmed.fee_asset !== 'USDC'
                || await deps.view(config.marketContractId, 'is_direct_studio_job', { job_id: input.jobId }) !== true) {
                throw new UploadError('media_paid_job_conflict');
            }
            matchDirectOrder(confirmed, draft);
        }
        return { publicKey, profileConfigSha256: requireStreamJob(confirmed) };
    } catch (error) {
        closePopup();
        throw toUploadError(error);
    }
}

/** Bridge job states in which the source is still expected from this client. */
const UPLOADABLE_STATES = ['AUTHORIZED', 'LEASED', 'UPLOAD_READY', 'UPLOADING'];
/** Bridge job states that end an upload; a new job (and a new fee) is the only way forward. */
export const TERMINAL_UPLOAD_STATES = ['UPLOAD_EXPIRED', 'PROVIDER_FAILED', 'CANCELLED', 'AUTO_CLOSED'];

/** The copy code for a Bridge job state that ended the upload (`TERMINAL_UPLOAD_STATES`). */
export function terminalUploadErrorCode(state: string): 'media_provider_failed' | 'media_upload_expired' {
    return state === 'PROVIDER_FAILED' ? 'media_provider_failed' : 'media_upload_expired';
}

/** Asks the Bridge for a job's state; `job` is the chain job the wait just read. */
export type ProcessingProbe = (job: MediaJob) => Promise<MediaUploadStatus>;

/**
 * The `recovery: 'reconcile'` probe of a job this tab sent the source of. The body must repeat the
 * intent the Bridge holds (bytes, fingerprint, source type, the hash the job was paid under), or the
 * Bridge answers `reservation_conflict`; the chain job's hash wins over the caller's.
 */
export function bridgeStatusProbe(input: {
    accountId: string;
    jobId: string;
    expectedSourceBytes: number;
    sourceFingerprintSha256: string;
    sourceType: MediaSourceType;
    profileConfigSha256: string;
}): ProcessingProbe {
    return (job) => requestMediaUploadIntent({
        accountId: input.accountId, jobId: input.jobId, generation: 1, expectedSourceBytes: input.expectedSourceBytes,
        sourceFingerprintSha256: input.sourceFingerprintSha256, sourceType: input.sourceType,
        profileId: PROFILE_ID, profileConfigSha256: job.profile_config_sha256 ?? input.profileConfigSha256, recovery: 'reconcile',
    });
}

/**
 * Waits for a paid job's on-chain publication once its source is with the provider. The chain is
 * the only source of truth for success; every `PROCESSING_PROBE_EVERY` polls the Bridge is asked
 * whether the job ended instead, so `PROVIDER_FAILED` and `UPLOAD_EXPIRED` show at once rather
 * than as the processing timeout. A failed chain read or probe is tried again on the next poll.
 * Resolves when the publication exists; throws `UploadError` `media_provider_failed`,
 * `media_upload_expired` or, past `waitMs`, `media_processing_timeout` (the job stays resumable).
 */
export async function awaitV2Publication(input: {
    accountId: string;
    jobId: string;
    waitMs: number;
    probe: ProcessingProbe;
    signal?: AbortSignal;
    readProgress?: typeof readMediaUploadProgress;
    sleep?: (ms: number) => Promise<void>;
    pollMs?: number;
    probeEvery?: number;
}): Promise<void> {
    const readProgress = input.readProgress ?? readMediaUploadProgress;
    const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const pollMs = input.pollMs ?? PROCESSING_POLL_MS;
    const probeEvery = input.probeEvery ?? PROCESSING_PROBE_EVERY;
    for (let attempt = 0; attempt < input.waitMs / pollMs; attempt += 1) {
        const state = await readProgress(input.jobId, input.accountId).catch(() => null);
        input.signal?.throwIfAborted();
        if (state?.publication) return;
        if (state && attempt % probeEvery === probeEvery - 1) {
            const status = await input.probe(state.job).catch(() => null);
            input.signal?.throwIfAborted();
            if (status && TERMINAL_UPLOAD_STATES.includes(status.state)) throw new UploadError(terminalUploadErrorCode(status.state));
        }
        await sleep(pollMs);
    }
    throw new UploadError('media_processing_timeout');
}

export async function requireDirectStudio(config: V2Config, session: Session, view: ViewContract) {
    if (!config.direct || config.auth.network !== 'testnet' || !config.marketContractId.endsWith('.testnet')
        || !session.studio || session.studio.creatorId !== session.accountId || session.studio.publicKey !== session.publicKey
        || !session.deviceSession || !/^[a-f0-9]{64}$/.test(session.deviceSession)
        || await view(config.marketContractId, 'direct_studio_enabled', {}) !== true
        || await view(config.marketContractId, 'resolve_studio_creator', { creator_public_key: session.publicKey }) !== session.accountId) {
        throw new UploadError('studio_unavailable');
    }
}

function matchDirectOrder(job: MediaJobView, draft: MediaUploadDraft) {
    const amount = mediaUploadFeeUsdc(draft.sourceBytes);
    const matchingFee = draft.cardOrderId
        ? !!draft.cardReference && job.fee_asset === 'CARD_USD' && job.fee_quote_hash === draft.cardReference
            && job.fee_amount === String(BigInt(amount) / 10_000n)
        : job.fee_asset === 'USDC' && job.fee_amount === amount && job.fee_quote_hash === null;
    if (job.job_id !== draft.jobId || !draft.paymentAttempted || !matchingFee
        || job.title !== draft.title || job.price_usdc !== parseMediaPriceUsdc(draft.price)
        || job.expected_source_bytes !== String(draft.sourceBytes) || !/^[0-9]{1,16}$/.test(job.upload_key_expires_at_ms)
        || (job.upload_public_key !== '' && !/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(job.upload_public_key))) {
        throw new UploadError('media_paid_job_conflict');
    }
    if (job.status !== 'Authorized') throw new UploadError('card_upload_closed');
    requireStreamJob(job);
}

// Only the public pending approval survives closing the tab. Never issue a competing
// activation for the same paid order while the previous one could still land.
async function directUploadKey(config: V2Config, session: Session, job: MediaJobView, draft: MediaUploadDraft,
    deps: UploadDeps, signal?: AbortSignal) {
    const { accountId, studio, deviceSession } = session;
    const market = config.marketContractId;
    const jobId = draft.jobId;
    const now = deps.now ?? Date.now;
    const scope = [config.auth.network, market, accountId, jobId];
    const legacyMarker = ['youtick.studio.pending.v1', ...scope].join(':');
    const marker = ['youtick.studio.pending.v2', ...scope, session.publicKey].join(':');
    matchDirectOrder(job, draft);
    await requireDirectStudio(config, session, deps.view);
    if (!studio || await deps.view(market, 'is_direct_studio_job', { job_id: jobId }) !== true) {
        throw new UploadError('media_paid_job_conflict');
    }
    signal?.throwIfAborted();
    // V1 predates rotation. Only a confirmed change away from the original Studio key
    // can invalidate an unexpired V1 approval. Later approvals are scoped to their signer.
    for (const name of [legacyMarker, marker]) {
        const pending = localStorage.getItem(name);
        if (pending === null) continue;
        const prior = JSON.parse(pending);
        if (!/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(prior?.key) || !/^[1-9][0-9]{0,15}$/.test(prior?.expiry)) {
            throw new UploadError('media_paid_job_conflict');
        }
        if (Number(prior.expiry) > now()
            && (prior.key !== job.upload_public_key || prior.expiry !== job.upload_key_expires_at_ms)) {
            if (name !== legacyMarker) throw new UploadError('upload_not_confirmed');
            const authority = await deps.view<{ creator_public_key: string; epoch: number } | null>(
                market, 'get_studio_authority', { creator_id: accountId });
            signal?.throwIfAborted();
            if (authority?.creator_public_key !== studio.publicKey || !Number.isSafeInteger(authority.epoch) || authority.epoch < 1) {
                throw new UploadError('upload_not_confirmed');
            }
        }
        if (localStorage.getItem(name) === pending) localStorage.removeItem(name);
    }
    const current = loadMediaJobSessionKey(accountId, jobId);
    if (current?.keyPair.getPublicKey().toString() === job.upload_public_key && current.uploadKeyExpiresAtMs === job.upload_key_expires_at_ms
        && Number(job.upload_key_expires_at_ms) > now()) return;

    const replacement = KeyPair.fromRandom('ed25519');
    const key = replacement.getPublicKey().toString();
    const expiry = String(Math.max(now() + UPLOAD_KEY_LIFETIME_MS - 60_000, Number(job.upload_key_expires_at_ms) + 1));
    if (Number(expiry) > now() + UPLOAD_KEY_LIFETIME_MS) throw new UploadError('upload_not_confirmed');
    const signature = await studio.sign([STUDIO_DOMAIN, config.auth.network, market, 'activate_card_upload',
        accountId, jobId, job.fee_quote_hash ?? 'USDC', job.upload_public_key, key, expiry].join('\n'));
    signal?.throwIfAborted();
    if (localStorage.getItem(marker) !== null || localStorage.getItem(legacyMarker) !== null) throw new UploadError('upload_not_confirmed');
    persistMediaJobSessionKey(accountId, jobId, replacement, expiry);
    writeMediaUploadDraft(accountId, { ...draft, keyReplacementPending: true });
    const record = JSON.stringify({ key, expiry });
    localStorage.setItem(marker, record);
    if (localStorage.getItem(marker) !== record) throw new UploadError('media_draft_write_failed');
    const fetcher = deps.fetch ?? fetch;
    const response = await fetcher(config.relayerUrl + '/v1/studio/activate', {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_session: deviceSession, job_id: jobId, creator_public_key: studio.publicKey,
            new_public_key: key, expires_at_ms: expiry, signature }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
    }).catch(() => null);
    signal?.throwIfAborted();
    if (response && [400, 401, 403, 409, 429].includes(response.status)) {
        if (localStorage.getItem(marker) === record) {
            localStorage.removeItem(marker);
            if (loadMediaJobSessionKey(accountId, jobId)?.keyPair.getPublicKey().toString() === key) {
                setUploadDraftFlag(accountId, jobId, 'keyReplacementPending', false);
            }
        }
        throw new UploadError(response.status === 429 ? 'rate_limited' : 'approval_rejected');
    }
    // Network failure or pending submission: only final state permits a Stream request.
    const confirmed = await confirmUploadKey(deps, market, accountId, jobId, key);
    signal?.throwIfAborted();
    matchDirectOrder(confirmed, draft);
    if (confirmed.upload_key_expires_at_ms !== expiry || Number(expiry) <= now()
        || loadMediaJobSessionKey(accountId, jobId)?.keyPair.getPublicKey().toString() !== key) {
        throw new UploadError('media_paid_job_conflict');
    }
    if (localStorage.getItem(marker) === record) localStorage.removeItem(marker);
}

/**
 * Reconcile the paid job before retrying the transfer. Only a missing or expired
 * upload key needs a new approval. The original upload fee is never retried here.
 */
export async function prepareV2UploadResume(input: {
    config: V2Config;
    session: Session;
    jobId: string;
    file: File;
    popup: PopupLike | null;
    redirectUri: string;
    deps: UploadDeps;
    signal?: AbortSignal;
}): Promise<MediaUploadIntent | MediaUploadStatus> {
    const { config, session, deps } = input;
    const now = deps.now ?? (() => Date.now());
    const closePopup = () => { if (input.popup && !input.popup.closed) input.popup.close(); };
    try {
        input.signal?.throwIfAborted();
        validateJobSessionIdentity(session.accountId, input.jobId);
        const draft = await readMediaUploadDraft(session.accountId, input.file);
        if (!draft || draft.jobId !== input.jobId) throw new UploadError('media_resume_file_mismatch');
        const source = validateMediaSourceFile(input.file);
        if (!source.ok) throw new UploadError(source.error);
        const job = await readJob(deps, config.marketContractId, input.jobId);
        if (!job) throw new UploadError('media_job_missing');
        if (job.creator_id !== session.accountId) throw new UploadError('media_job_creator_mismatch');
        if (job.status === 'Voided') throw new UploadError('card_upload_closed');
        if (job.status !== 'Authorized') throw new UploadError('media_already_published');
        requireStreamJob(job);
        if (config.direct) {
            await directUploadKey(config, session, job, draft, deps, input.signal);
        } else {
            if (!config.auth.provider || !input.popup) throw new UploadError('approval_rejected');
            let current = loadMediaJobSessionKey(session.accountId, input.jobId);
            if (current?.keyPair.getPublicKey().toString() !== job.upload_public_key || Number(job.upload_key_expires_at_ms) <= now()) {
                const keyPair = KeyPair.fromRandom('ed25519');
                const publicKey = keyPair.getPublicKey().toString();
                const expiresAtMs = String(now() + UPLOAD_KEY_LIFETIME_MS);
                const args: UploadKeyArgs = { job_id: input.jobId, new_public_key: publicKey, expires_at_ms: expiresAtMs };
                const key = await deps.accessKey(session.accountId, session.publicKey);
                const nonce = key.nonce + 1n;
                const maxBlockHeight = key.blockHeight + DELEGATE_TTL_BLOCKS;
                const bytes = uploadKeyDelegateBytes({ senderId: session.accountId, publicKey: session.publicKey, marketContractId: config.marketContractId, args, nonce, maxBlockHeight });
                persistMediaJobSessionKey(session.accountId, input.jobId, keyPair, expiresAtMs);
                writeMediaUploadDraft(session.accountId, { ...draft, keyReplacementPending: true });
                input.signal?.throwIfAborted();
                await relayApproval({ config, session, popup: input.popup, redirectUri: input.redirectUri, deps, path: '/v1/upload-keys', alreadyDone: [] },
                    bytes, { nonce, maxBlockHeight, args });
                await confirmUploadKey(deps, config.marketContractId, session.accountId, input.jobId, publicKey);
                current = loadMediaJobSessionKey(session.accountId, input.jobId);
                if (!current) throw new UploadError('media_session_key_missing');
            } else {
                closePopup();
            }
        }
        setUploadDraftFlag(session.accountId, input.jobId, 'keyReplacementPending', false);
        input.signal?.throwIfAborted();
        const intent = {
            accountId: session.accountId, jobId: input.jobId, generation: 1, expectedSourceBytes: input.file.size,
            sourceType: source.sourceType, sourceFingerprintSha256: draft.sourceFingerprintSha256, signal: input.signal,
            profileId: PROFILE_ID, profileConfigSha256: job.profile_config_sha256,
        };
        const status = await requestMediaUploadIntent({ ...intent, recovery: 'reconcile' }).catch((error: unknown) => {
            // The Bridge verified this paid job but has no reservation if the first intent never arrived.
            if (error instanceof Error && error.message === 'provider_recovery_not_ready') return null;
            throw error;
        });
        if (status && !UPLOADABLE_STATES.includes(status.state)) return status;
        return await requestMediaUploadIntent(intent);
    } catch (error) {
        closePopup();
        throw toUploadError(error);
    }
}
