import { BRIDGE_SCHEMA } from './storage-compatibility';
import { type PublicKey, SignedTransaction, actions, baseDecode, baseEncode, createTransaction } from 'near-api-js';
import { assertDurableObjectRecordCapacity, DURABLE_OBJECT_MAX_PERSISTENT_RECORDS } from './durable-object-capacity';
import { inspectTransaction, validOperatorOutboxRecord } from './operator-archive-scan';
import type { Env } from './env';
import type {
    JsonObject,
    JobRecord,
    OutboxMethod,
    OutboxInput,
    OutboxRecord,
    FinalizePublication,
    OperatorRecord,
    OperatorArchiveScan,
} from './types';
import {
    MAX_SOURCE_BYTES,
    RECONCILE_KEY,
    RECONCILE_BACKOFF_MS,
    RECONCILE_HEALTHY_INTERVAL_MS,
    OPERATOR_ARCHIVE_SCAN_KEY,
    ACCOUNT_ID_PATTERN,
    JOB_ID_PATTERN,
    SHA256_PATTERN,
    SESSION_KEY_PATTERN,
    IDEMPOTENCY_PATTERN,
    PROVIDER_ID_PATTERN,
    OUTBOX_METHODS,
    EPHEMERAL_OUTBOX_METHODS,
} from './constants';
import {
    formatLog,
    requireObject,
    requireExactKeys,
    canonicalJson,
    sha256Hex,
    base64Decode,
    bytesToBase64,
    json,
} from './helpers';
import {
    isMarketV2,
    operatorOutboxMethods,
    operatorSigners,
    finalizeMethod,
    suspendMethod,
    marketProfileId,
    operatorJobAllowed,
    validOperatorConfig,
} from './config';
import { operatorObjectName } from './object-names';
import {
    nearPlaybackView,
    nearRpcRaw,
    BroadcastThrottled,
    rpcReadBudget,
    finalTicketStatus,
    readFinalMediaJob,
    sendTransaction,
    queryTransaction,
    finalPublicationMatches,
    finalPublicationSalesSuspended,
    nearRpc,
} from './near-rpc';
import { supportedMediaProfile } from './provider-registry';
import { scheduleAlarmNoLaterThan } from './alarm-schedule';

type FinalizeInput = {
    idempotencyKey: string;
    payloadSha256: string;
    submission: FinalizePublication;
};
type SuspendSalesInput = {
    idempotencyKey: string;
    payloadSha256: string;
    publicationId: string;
};
type MarkWatchedInput = {
    idempotencyKey: string;
    payloadSha256: string;
    ticketId: string;
    // Only the Bridge can supply this after checking a device-signed playback request.
    play?: { digest: string; epoch: number; expiresAtMs: number };
};
type ReleaseExpiredInput = {
    idempotencyKey: string;
    payloadSha256: string;
    ticketIds: string[];
};
const FINALIZE_GAS = 15_000_000_000_000n;
// mark_watched records the watch. USDC stays in escrow until release or refund.
const WATCH_RECOVERY_WINDOW_MS = 120_000;
const MARK_WATCHED_GAS = 100_000_000_000_000n;
// Up to 25 tickets: per-ticket state updates and events, no transfers.
const RELEASE_EXPIRED_GAS = 150_000_000_000_000n;
const RELEASE_BATCH_SIZE = 25;
const ESCROW_RELEASE_MS = 30 * 24 * 60 * 60 * 1000;
const TICKET_ID_PATTERN = /^[0-9a-f]{64}$/;

export async function enqueueSalesSuspension(
    state: DurableObjectState,
    env: Env,
    job: JobRecord,
    driftCode: string,
): Promise<void> {
    const idempotencyKey = `${job.jobId}:suspend-sales`;
    const key = `outbox:${idempotencyKey}`;
    const method = suspendMethod(env);
    const payloadSha256 = await sha256Hex(canonicalJson({
        method,
        publication_id: job.jobId,
        drift_code: driftCode,
    }));
    await state.storage.transaction(async (transaction) => {
        const existing = await transaction.get<OutboxRecord>(key);
        if (existing) return;
        await assertDurableObjectRecordCapacity(
            transaction,
            [key, RECONCILE_KEY],
            'upload_job',
        );
        await transaction.put(key, {
            schema: BRIDGE_SCHEMA.controlOutbox,
            state: 'PENDING',
            idempotencyKey,
            method,
            jobId: job.jobId,
            generation: job.generation,
            payloadSha256,
            createdAtMs: Date.now(),
        } satisfies OutboxRecord);
    });
}

export async function tryProcessSalesSuspension(
    state: DurableObjectState,
    env: Env,
    job: JobRecord,
): Promise<void> {
    if (!operatorJobAllowed(env, job.jobId, job.creator) || job.generation !== 1) return;
    const key = `outbox:${job.jobId}:suspend-sales`;
    const record = await state.storage.get<OutboxRecord>(key);
    if (!record || record.state === 'CONFIRMED') return;
    try {
        const response = await forwardSalesSuspension(env, job.jobId);
        if (!response.ok) return;
        const result = await response.json() as { suspended?: unknown };
        if (result.suspended === true) {
            await state.storage.put(key, { ...record, state: 'CONFIRMED' });
        }
    } catch {
        // The durable alarm retry owns the next attempt; no provider or NEAR details are persisted.
    }
}

export function parseOutboxInput(value: JsonObject): OutboxInput {
    requireExactKeys(value, ['idempotencyKey', 'method', 'jobId', 'generation', 'payloadSha256'], 'invalid_outbox');
    if (typeof value.idempotencyKey !== 'string'
        || !IDEMPOTENCY_PATTERN.test(value.idempotencyKey)
        || typeof value.method !== 'string'
        || !OUTBOX_METHODS.has(value.method as OutboxMethod)
        || typeof value.jobId !== 'string'
        || !JOB_ID_PATTERN.test(value.jobId)
        || !Number.isSafeInteger(value.generation)
        || (value.generation as number) < 1
        || typeof value.payloadSha256 !== 'string'
        || !SHA256_PATTERN.test(value.payloadSha256)) {
        throw new Error('invalid_outbox');
    }
    return value as OutboxInput;
}

export function sameOutbox(left: OutboxRecord, right: OutboxRecord): boolean {
    return left.idempotencyKey === right.idempotencyKey
        && left.method === right.method
        && left.jobId === right.jobId
        && left.generation === right.generation
        && left.payloadSha256 === right.payloadSha256;
}

// Rotating the upload authorization must never overwrite or rebroadcast an uncertain
// transaction for the previous key. Other payload changes still conflict for this approval.
async function finalizeId(submission: FinalizePublication): Promise<string> {
    const { job_id, generation, studio_upload_key_hash } = submission;
    if (!studio_upload_key_hash) return `${job_id}:${generation}:finalize`;
    return 'studio:' + await sha256Hex(JSON.stringify([job_id, generation, studio_upload_key_hash])) + ':finalize';
}

export async function forwardFinalize(env: Env, submission: FinalizePublication): Promise<Response> {
    if (!env.STREAM_CONTROL || !validOperatorConfig(env)) throw new Error('runtime_not_configured');
    const signer = operatorSigners(env)[0];
    const publicKey = (await signer.getPublicKey()).toString();
    const keyEpoch = Number(env.NEAR_OPERATOR_KEY_EPOCH);
    const object = env.STREAM_CONTROL.get(env.STREAM_CONTROL.idFromName(
        operatorObjectName(env.NEAR_NETWORK!, publicKey, keyEpoch),
    ));
    const payloadSha256 = await sha256Hex(canonicalJson({ submission }));
    return object.fetch(new Request('https://object/internal/finalize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            idempotencyKey: await finalizeId(submission),
            payloadSha256,
            submission,
        }),
    }));
}

async function forwardSalesSuspension(env: Env, publicationId: string): Promise<Response> {
    if (!env.STREAM_CONTROL || !validOperatorConfig(env)) throw new Error('runtime_not_configured');
    const signer = operatorSigners(env)[0];
    const publicKey = (await signer.getPublicKey()).toString();
    const keyEpoch = Number(env.NEAR_OPERATOR_KEY_EPOCH);
    const object = env.STREAM_CONTROL.get(env.STREAM_CONTROL.idFromName(
        operatorObjectName(env.NEAR_NETWORK!, publicKey, keyEpoch),
    ));
    const payloadSha256 = await sha256Hex(canonicalJson({ publication_id: publicationId }));
    return object.fetch(new Request('https://object/internal/suspend-sales', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            idempotencyKey: `${publicationId}:suspend-sales`,
            payloadSha256,
            publicationId,
        }),
    }));
}

export async function forwardMarkWatched(env: Env, ticketId: string, play: MarkWatchedInput['play']): Promise<Response> {
    if (!env.STREAM_CONTROL || !validOperatorConfig(env)) throw new Error('runtime_not_configured');
    const signer = operatorSigners(env)[0];
    const publicKey = (await signer.getPublicKey()).toString();
    const keyEpoch = Number(env.NEAR_OPERATOR_KEY_EPOCH);
    const object = env.STREAM_CONTROL.get(env.STREAM_CONTROL.idFromName(
        operatorObjectName(env.NEAR_NETWORK!, publicKey, keyEpoch),
    ));
    const payloadSha256 = await sha256Hex(canonicalJson({ ticket_id: ticketId }));
    return object.fetch(new Request('https://object/internal/mark-watched', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: `${ticketId}:mark-watched`, payloadSha256, ticketId, play }),
    }));
}

export async function parseMarkWatchedInput(value: JsonObject): Promise<MarkWatchedInput> {
    const keys = ['idempotencyKey', 'payloadSha256', 'ticketId'];
    if (value.play !== undefined) {
        keys.push('play');
        const play = requireObject(value.play, 'invalid_outbox');
        requireExactKeys(play, ['digest', 'epoch', 'expiresAtMs'], 'invalid_outbox');
        if (typeof play.digest !== 'string' || !SHA256_PATTERN.test(play.digest)
            || !Number.isSafeInteger(play.epoch) || Number(play.epoch) < 0
            || !Number.isSafeInteger(play.expiresAtMs) || Number(play.expiresAtMs) <= Date.now()) {
            throw new Error('invalid_outbox');
        }
    }
    requireExactKeys(value, keys, 'invalid_outbox');
    if (typeof value.ticketId !== 'string'
        || !TICKET_ID_PATTERN.test(value.ticketId)
        || value.idempotencyKey !== `${value.ticketId}:mark-watched`
        || typeof value.payloadSha256 !== 'string'
        || value.payloadSha256 !== await sha256Hex(canonicalJson({ ticket_id: value.ticketId }))) {
        throw new Error('invalid_outbox');
    }
    return value as MarkWatchedInput;
}

const WATCHED = new Set(['watched', 'watched_in_escrow', 'released']);

function currentWatch(record: OperatorRecord, env: Env): boolean {
    const check = record.watchCheck;
    return !!check && check.network === env.NEAR_NETWORK && check.market === env.MARKET_CONTRACT_ID
        && Number.isSafeInteger(check.attempts) && check.attempts >= 0 && Number.isSafeInteger(check.nextAtMs)
        && typeof record.txHash === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(record.txHash);
}

// One closed testnet incident. The caller pins the action digest, never a client-supplied ticket.
export async function archiveVoidedWatch(state: DurableObjectState, env: Env, target: string) {
    const conflict = () => { throw new Error('outbox_conflict'); };
    const archive = 'operator:archived-watch:261223';
    if (!isMarketV2(env) || env.MEDIA_ARCHIVE_VOIDED_WATCH !== 'true' || env.VIDEO_ENVIRONMENT !== 'v2-testnet'
        || env.NEAR_NETWORK !== 'testnet' || env.NEAR_OPERATOR_KEY_EPOCH !== '2' || !validOperatorConfig(env)
        || env.MARKET_CONTRACT_ID !== 'v2-market-261215.youtick-dev-v3.testnet'
        || env.NEAR_OPERATOR_ACCOUNT_ID !== 'v2-bridge-261215.youtick-dev-v3.testnet'
        || env.MEDIA_BRIDGE_ENABLED !== 'false' || env.MEDIA_PROVIDER_MUTATIONS_ENABLED !== 'false'
        || env.MEDIA_OPERATOR_MUTATIONS_ENABLED !== 'false' || env.MEDIA_PUBLICATION_RECOVERY_SHA256
        || env.MEDIA_PROVIDER_STREAM_ENABLED !== 'true') throw new Error('operator_unauthorized');

    const pending = (records: Map<string, OperatorRecord>) => {
        if (records.size >= DURABLE_OBJECT_MAX_PERSISTENT_RECORDS) conflict();
        const entries = [...records].filter(([key, record]) =>
            !validOperatorOutboxRecord(key, record) || record.state !== 'CONFIRMED');
        if (entries.length !== 1) conflict();
        return entries[0];
    };
    const options = { prefix: 'outbox:', limit: DURABLE_OBJECT_MAX_PERSISTENT_RECORDS };
    const [key, original] = pending(await state.storage.list<OperatorRecord>(options));
    if (!validOperatorOutboxRecord(key, original) || original.state !== 'BROADCAST' || original.method !== 'mark_watched'
        || !currentWatch(original, env) || original.watchCheck?.throttle || original.payloadSha256 !== target
        || !original.signedTxBase64 || !original.nonce || !original.blockHash
        || original.createdAtMs < Date.parse('2026-12-23T18:31:00Z') || original.createdAtMs >= Date.parse('2026-12-23T18:32:00Z')) conflict();
    const ticket_id = original.idempotencyKey.slice(0, 64);
    if (await sha256Hex(canonicalJson({ ticket_id })) !== target) conflict();
    const signer = operatorSigners(env)[0];
    const publicKey = await signer.getPublicKey();
    await verifySignedAction(env, original, publicKey, 'mark_watched', { ticket_id }, MARK_WATCHED_GAS);
    const read = rpcReadBudget();
    const access = await read(() => readOperatorAccessKey(env, publicKey.toString()));
    if (access.nonce !== 282290660000017n || BigInt(original.nonce!) <= access.nonce) conflict();
    // A void is terminal in Market V2. Never infer the original transaction outcome from a missing receipt.
    const result = await read(() => nearPlaybackView(env, env.MARKET_CONTRACT_ID!, 'get_ticket', { ticket_id }));
    const ticket = requireObject(result.value, 'outbox_conflict');
    const card = requireObject(ticket.card, 'outbox_conflict');
    if (ticket.ticket_id !== ticket_id || ticket.publication_id !== 'lp-f2773d8d-09a9-4bb8-8da3-eff1d2a4810a'
        || ticket.rail !== 'card' || ticket.status !== 'voided' || ticket.device_epoch !== 1
        || !Array.isArray(ticket.devices) || ticket.devices.length || card.currency !== 'USD' || card.gross_minor !== '500') conflict();
    await state.storage.transaction(async txn => {
        const [currentKey, current] = pending(await txn.list<OperatorRecord>(options));
        if (key !== currentKey || canonicalJson(current) !== canonicalJson(original)
            || await txn.get(archive) !== undefined || await txn.get(OPERATOR_ARCHIVE_SCAN_KEY) !== undefined) conflict();
        await txn.put(archive, { original, status: 'voided', blockHash: result.blockHash, devices: 0,
            accessBlockHash: access.blockHash, finalNonce: String(access.nonce), archivedAtMs: Date.now() });
        if (!await txn.delete(key)) conflict();
    });
    const proof = await state.storage.get<{ original: OperatorRecord; blockHash: string }>(archive);
    if (!proof || proof.blockHash !== result.blockHash || canonicalJson(proof.original) !== canonicalJson(original)
        || await state.storage.get(key) !== undefined) conflict();
    return json({ archived: true, version: env.CF_VERSION_METADATA.id }, 200);
}

// Later plays skip the operator. Recheck late first plays without signing or sending anything.
export async function checkPendingWatches(state: DurableObjectState, env: Env): Promise<void> {
    const records = await state.storage.list<OperatorRecord>({ prefix: 'outbox:', limit: DURABLE_OBJECT_MAX_PERSISTENT_RECORDS });
    const now = Date.now();
    let next = Infinity;
    const due: [string, OperatorRecord][] = [];
    for (const [key, record] of records) {
        if (!validOperatorOutboxRecord(key, record) || record.method !== 'mark_watched'
            || record.state !== 'BROADCAST' || !currentWatch(record, env)) continue;
        const check = record.watchCheck!;
        if (check.attempts >= RECONCILE_BACKOFF_MS.length) continue;
        if (env.MEDIA_BRIDGE_ENABLED !== 'true' || env.MEDIA_OPERATOR_MUTATIONS_ENABLED !== 'true') {
            await scheduleAlarmNoLaterThan(state, now + RECONCILE_HEALTHY_INTERVAL_MS);
            return;
        }
        if (check.nextAtMs > now) next = Math.min(next, check.nextAtMs);
        else if (due.length < 6) due.push([key, record]);
        else next = Math.min(next, now + RECONCILE_BACKOFF_MS[0]);
    }
    await Promise.all(due.map(async ([key, record]) => {
        const ticketId = record.idempotencyKey.slice(0, 64);
        if (record.payloadSha256 !== await sha256Hex(canonicalJson({ ticket_id: ticketId }))) return;
        const status = await finalTicketStatus(env, ticketId).catch(() => null);
        if (WATCHED.has(status || '')) {
            await state.storage.delete(key);
            return;
        }
        const check = record.watchCheck!;
        check.attempts++;
        if (check.attempts < RECONCILE_BACKOFF_MS.length) {
            check.nextAtMs = now + RECONCILE_BACKOFF_MS[check.attempts];
            next = Math.min(next, check.nextAtMs);
        }
        await state.storage.put(key, record);
    }));
    if (Number.isFinite(next)) await scheduleAlarmNoLaterThan(state, next);
}

export async function processMarkWatchedOutbox(
    state: DurableObjectState,
    env: Env,
    input: MarkWatchedInput,
    lane: number,
): Promise<Response> {
    if (!isMarketV2(env)) throw new Error('operator_unauthorized');
    if (input.play && Date.now() >= input.play.expiresAtMs) throw new Error('playback_denied');
    const key = `outbox:${input.idempotencyKey}`;
    const existing = await state.storage.get<OperatorRecord>(key);
    if (existing !== undefined && (!validOperatorOutboxRecord(key, existing) || existing.method !== 'mark_watched'
        || existing.payloadSha256 !== input.payloadSha256
        || (existing.watchCheck && !currentWatch(existing, env)))) {
        throw new Error('outbox_conflict');
    }
    if (existing && (existing.state === 'PENDING' || existing.state === 'RESERVED')
        && (existing.watchCheck || existing.signedTxBase64 || existing.txHash)) throw new Error('outbox_conflict');
    if (existing?.state === 'PENDING' && (existing.nonce !== undefined || existing.blockHash !== undefined
        || existing.watchPublicKey !== undefined)) throw new Error('outbox_conflict');
    if (existing && !existing.watchCheck && ['BROADCAST', 'SIGNED'].includes(existing.state)
        && await inspectTransaction(env, existing) !== 'SUCCESS') throw new Error('near_finalize_pending');
    const read = rpcReadBudget();
    const settled = async (dequeue = false) => {
        // A device removal can finalize while this request waits for its signing key.
        const check = dequeue && input.play ? { epoch: input.play.epoch, phase: 'dequeue' as const } : undefined;
        const status = await read(() => finalTicketStatus(env, input.ticketId, check));
        if (status === 'purchased') return false;
        if (!status || !WATCHED.has(status)) throw new Error('playback_denied');
        return true;
    };
    if (await settled(true)) {
        if (existing) await state.storage.delete(key);
        return json({ accepted: true, watched: true, tx_hash: null }, 200);
    }
    try {
        const result = await processOperatorOutbox(
            state,
            env,
            input,
            'mark_watched',
            { ticket_id: input.ticketId },
            settled,
            read,
            lane,
        );
        return json({ accepted: true, watched: result.confirmed, tx_hash: result.txHash }, result.status);
    } catch (error) {
        if (error instanceof Error && error.message === 'near_finalize_failed') {
            const status = await finalTicketStatus(env, input.ticketId);
            // The contract refuses refunded or voided tickets and taken-down publications.
            if (!['purchased', 'watched', 'watched_in_escrow', 'released'].includes(status || '')) throw new Error('playback_denied');
            // Still purchased after a failed transaction: drop the record so the next play signs
            // a fresh transaction instead of reporting the old failure forever.
            if (status === 'purchased') {
                await state.storage.delete(`outbox:${input.idempotencyKey}`);
                throw new Error('playback_pending');
            }
        }
        throw error;
    }
}

async function releaseIdempotencyKey(ticketIds: string[]): Promise<string> {
    return `release:${await sha256Hex(ticketIds.join(','))}`;
}

async function forwardReleaseExpired(env: Env, ticketIds: string[]): Promise<Response> {
    if (!env.STREAM_CONTROL || !validOperatorConfig(env)) throw new Error('runtime_not_configured');
    const signer = operatorSigners(env)[0];
    const publicKey = (await signer.getPublicKey()).toString();
    const object = env.STREAM_CONTROL.get(env.STREAM_CONTROL.idFromName(
        operatorObjectName(env.NEAR_NETWORK!, publicKey, Number(env.NEAR_OPERATOR_KEY_EPOCH)),
    ));
    const sorted = [...ticketIds].sort();
    return object.fetch(new Request('https://object/internal/release-expired', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            idempotencyKey: await releaseIdempotencyKey(sorted),
            payloadSha256: await sha256Hex(canonicalJson({ ticket_ids: sorted })),
            ticketIds: sorted,
        }),
    }));
}

export async function parseReleaseExpiredInput(value: JsonObject): Promise<ReleaseExpiredInput> {
    requireExactKeys(value, ['idempotencyKey', 'payloadSha256', 'ticketIds'], 'invalid_outbox');
    const ids = value.ticketIds;
    if (!Array.isArray(ids)
        || ids.length < 1 || ids.length > RELEASE_BATCH_SIZE
        || ids.some((id, index) => typeof id !== 'string' || !TICKET_ID_PATTERN.test(id)
            || (index > 0 && id <= (ids[index - 1] as string)))
        || value.idempotencyKey !== await releaseIdempotencyKey(ids as string[])
        || typeof value.payloadSha256 !== 'string'
        || value.payloadSha256 !== await sha256Hex(canonicalJson({ ticket_ids: ids }))) {
        throw new Error('invalid_outbox');
    }
    return value as ReleaseExpiredInput;
}

export async function processReleaseExpiredOutbox(
    state: DurableObjectState,
    env: Env,
    input: ReleaseExpiredInput,
): Promise<Response> {
    if (!isMarketV2(env)) throw new Error('operator_unauthorized');
    // Confirmed once no ticket of the batch is still in escrow (released, or refunded meanwhile).
    const settled = async () => {
        for (const ticketId of input.ticketIds) {
            const status = await finalTicketStatus(env, ticketId);
            if (status === 'purchased' || status === 'watched_in_escrow') return false;
        }
        return true;
    };
    if (await settled()) return json({ accepted: true, released: true, tx_hash: null }, 200);
    try {
        const result = await processOperatorOutbox(
            state,
            env,
            input,
            'release_expired',
            { ticket_ids: input.ticketIds },
            settled,
        );
        return json({ accepted: true, released: result.confirmed, tx_hash: result.txHash }, result.status);
    } catch (error) {
        // A failed batch is retried by the next scheduled run with a fresh transaction.
        if (error instanceof Error && error.message === 'near_finalize_failed') {
            await state.storage.delete(`outbox:${input.idempotencyKey}`);
        }
        throw error;
    }
}

/**
 * Reads up to 25 crypto tickets still in escrow (purchased, or watched without settlement) older
 * than 30 days from the read model. Tickets of taken-down publications are excluded: the
 * contract skips them, and they would otherwise stay at the head of the queue.
 */
export async function dueReleaseTicketIds(env: Env, nowMs: number): Promise<string[]> {
    const result = await env.MARKET_READ_MODEL!.prepare(`
        SELECT t.ticket_id FROM market_v2_tickets AS t
        WHERE t.network = ? AND t.contract_id = ? AND t.rail = 'crypto'
          AND t.status IN ('purchased', 'watched') AND t.settled_at_ms IS NULL
          AND t.purchased_at_ms <= ?
          AND NOT EXISTS (
              SELECT 1 FROM publications AS p
              WHERE p.network = t.network AND p.contract_id = t.contract_id
                AND p.publication_id = t.publication_id AND p.availability = 'TAKEDOWN'
          )
        ORDER BY t.purchased_at_ms, t.ticket_id
        LIMIT ?
    `).bind(env.NEAR_NETWORK, env.MARKET_CONTRACT_ID, nowMs - ESCROW_RELEASE_MS, RELEASE_BATCH_SIZE)
        .all<{ ticket_id: string }>();
    return (result.results || [])
        .map((row) => row.ticket_id)
        .filter((id) => typeof id === 'string' && TICKET_ID_PATTERN.test(id));
}

export async function runScheduledRelease(env: Env, nowMs = Date.now()): Promise<{ released: number; status: number | null }> {
    if (!isMarketV2(env) || env.MARKET_V2_RELEASE_ENABLED !== 'true' || !env.MARKET_READ_MODEL) {
        return { released: 0, status: null };
    }
    const ticketIds = await dueReleaseTicketIds(env, nowMs);
    if (ticketIds.length === 0) return { released: 0, status: null };
    const response = await forwardReleaseExpired(env, ticketIds);
    console.info(formatLog('market_v2_release_scheduled', { tickets: ticketIds.length, status: response.status }));
    return { released: response.status === 200 ? ticketIds.length : 0, status: response.status };
}

export async function parseSuspendSalesInput(value: JsonObject): Promise<SuspendSalesInput> {
    requireExactKeys(value, ['idempotencyKey', 'payloadSha256', 'publicationId'], 'invalid_outbox');
    if (typeof value.publicationId !== 'string'
        || !JOB_ID_PATTERN.test(value.publicationId)
        || value.idempotencyKey !== `${value.publicationId}:suspend-sales`
        || typeof value.payloadSha256 !== 'string'
        || value.payloadSha256 !== await sha256Hex(canonicalJson({
            publication_id: value.publicationId,
        }))) {
        throw new Error('invalid_outbox');
    }
    return value as SuspendSalesInput;
}

export async function parseFinalizeInput(value: JsonObject, env: Env): Promise<FinalizeInput> {
    requireExactKeys(value, ['idempotencyKey', 'payloadSha256', 'submission'], 'invalid_finalize_request');
    const submission = requireObject(value.submission, 'invalid_finalize_request');
    const direct = env.DIRECT_LOGIN_ENABLED === 'true' && env.NEAR_NETWORK === 'testnet';
    requireExactKeys(submission, [
        ...(direct ? ['studio_upload_key_hash'] : []),
        'job_id', 'generation', 'creator_id', 'expected_source_bytes', 'profile_id',
        'profile_config_sha256', 'asset_id_hash', 'playback_id', 'project_id_hash',
        'verified_source_bytes', 'provider_source_fingerprint', 'ready_at_ms', 'availability',
    ], 'invalid_finalize_request');
    if ((direct && (typeof submission.studio_upload_key_hash !== 'string' || !SHA256_PATTERN.test(submission.studio_upload_key_hash)))
        || typeof submission.job_id !== 'string'
        || !JOB_ID_PATTERN.test(submission.job_id)
        || !Number.isSafeInteger(submission.generation)
        || (submission.generation as number) < 1
        || typeof submission.creator_id !== 'string'
        || !ACCOUNT_ID_PATTERN.test(submission.creator_id)
        || typeof submission.expected_source_bytes !== 'string'
        || !/^[1-9][0-9]{0,19}$/.test(submission.expected_source_bytes)
        || BigInt(submission.expected_source_bytes) > MAX_SOURCE_BYTES
        || submission.verified_source_bytes !== submission.expected_source_bytes
        || submission.profile_id !== marketProfileId(env)
        || !supportedMediaProfile(submission.profile_config_sha256)
        || typeof submission.asset_id_hash !== 'string'
        || !SHA256_PATTERN.test(submission.asset_id_hash)
        || typeof submission.playback_id !== 'string'
        || !PROVIDER_ID_PATTERN.test(submission.playback_id)
        || typeof submission.project_id_hash !== 'string'
        || !SHA256_PATTERN.test(submission.project_id_hash)
        || (submission.provider_source_fingerprint !== null
            && (typeof submission.provider_source_fingerprint !== 'string'
                || !SHA256_PATTERN.test(submission.provider_source_fingerprint)))
        || typeof submission.ready_at_ms !== 'string'
        || !/^[1-9][0-9]{0,19}$/.test(submission.ready_at_ms)
        || submission.availability !== 'ACTIVE') {
        throw new Error('invalid_finalize_request');
    }
    const typed = submission as FinalizePublication;
    if (value.idempotencyKey !== await finalizeId(typed)
        || typeof value.payloadSha256 !== 'string'
        || value.payloadSha256 !== await sha256Hex(canonicalJson({ submission: typed }))) {
        throw new Error('invalid_finalize_request');
    }
    return {
        idempotencyKey: value.idempotencyKey,
        payloadSha256: value.payloadSha256,
        submission: typed,
    } as FinalizeInput;
}

export async function processFinalizeOutbox(
    state: DurableObjectState,
    env: Env,
    input: FinalizeInput,
): Promise<Response> {
    if (!operatorJobAllowed(env, input.submission.job_id, input.submission.creator_id)
        || input.submission.generation !== 1) {
        throw new Error('operator_unauthorized');
    }
    let published = false;
    const direct = env.DIRECT_LOGIN_ENABLED === 'true' && env.NEAR_NETWORK === 'testnet';
    if (env.MEDIA_PUBLICATION_RECOVERY_SHA256 || direct) {
        const { submission } = input;
        if (env.MEDIA_PUBLICATION_RECOVERY_SHA256 && (env.VIDEO_ENVIRONMENT !== 'v2-testnet' || env.NEAR_NETWORK !== 'testnet'
            || env.MARKET_CONTRACT_ID !== 'v2-market-261215.youtick-dev-v3.testnet'
            || env.MEDIA_BRIDGE_ENABLED !== 'false' || env.MEDIA_NEW_UPLOADS_ENABLED !== 'false'
            || env.MEDIA_PROVIDER_MUTATIONS_ENABLED !== 'false' || env.MEDIA_PLAYBACK_ISSUANCE_ENABLED !== 'false'
            || await sha256Hex(submission.job_id) !== env.MEDIA_PUBLICATION_RECOVERY_SHA256)) {
            throw new Error('operator_unauthorized');
        }
        const { job } = await readFinalMediaJob(env, submission.job_id);
        if (job.job_id !== submission.job_id || job.creator_id !== submission.creator_id
            || job.generation !== submission.generation || job.expected_source_bytes !== submission.expected_source_bytes
            || job.profile_id !== submission.profile_id || job.profile_config_sha256 !== submission.profile_config_sha256
            || (job.status !== 'Authorized' && job.status !== 'Published')) throw new Error('on_chain_job_mismatch');
        published = job.status === 'Published';
        if (direct && !published && (typeof job.upload_public_key !== 'string' || !SESSION_KEY_PATTERN.test(job.upload_public_key)
            || typeof job.upload_key_expires_at_ms !== 'string' || !/^[1-9][0-9]{0,15}$/.test(job.upload_key_expires_at_ms)
            || await sha256Hex(job.upload_public_key + '\n' + job.upload_key_expires_at_ms) !== submission.studio_upload_key_hash)) {
            throw new Error('on_chain_job_mismatch');
        }
    }
    const result = await processOperatorOutbox(
        state,
        env,
        input,
        finalizeMethod(env),
        { submission: input.submission },
        async () => {
            const confirmed = await finalPublicationMatches(env, input.submission);
            if (published && !confirmed) throw new Error('near_finalize_pending');
            return confirmed;
        },
    );
    return json({ accepted: true, finalized: result.confirmed, tx_hash: result.txHash }, result.status);
}

export async function processSuspendSalesOutbox(
    state: DurableObjectState,
    env: Env,
    input: SuspendSalesInput,
): Promise<Response> {
    if (!operatorJobAllowed(env, input.publicationId)) {
        throw new Error('operator_unauthorized');
    }
    const result = await processOperatorOutbox(
        state,
        env,
        input,
        suspendMethod(env),
        { publication_id: input.publicationId },
        () => finalPublicationSalesSuspended(env, input.publicationId),
    );
    return json({ accepted: true, suspended: result.confirmed, tx_hash: result.txHash }, result.status);
}

async function verifySignedAction(
    env: Env, record: OperatorRecord, publicKey: PublicKey, method: OutboxMethod, args: JsonObject, gas: bigint,
) {
    const signed = SignedTransaction.decode(base64Decode(record.signedTxBase64!));
    const tx = signed.transaction;
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(tx.encode())));
    const call = tx.actions[0]?.functionCall;
    if (bytesToBase64(signed.encode()) !== record.signedTxBase64
        || tx.signerId !== env.NEAR_OPERATOR_ACCOUNT_ID || tx.receiverId !== env.MARKET_CONTRACT_ID
        || tx.publicKey.toString() !== publicKey.toString() || !signed.signature.ed25519Signature
        || !publicKey.verify(hash, Uint8Array.from(signed.signature.ed25519Signature.data))
        || baseEncode(hash) !== record.txHash || baseEncode(Uint8Array.from(tx.blockHash)) !== record.blockHash
        || String(tx.nonce) !== record.nonce || tx.actions.length !== 1 || call?.methodName !== method
        || call.deposit !== 0n || call.gas !== gas
        || canonicalJson(JSON.parse(new TextDecoder().decode(Uint8Array.from(call.args)))) !== canonicalJson(args)) {
        throw new Error('outbox_conflict');
    }
}

// Only a new, authenticated playback request may use the one recovery attempt.
// Never infer a throttle from a timeout or an unknown receipt. The transport may
// already have accepted the bytes, so the nonce, signature and hash must not change.
async function claimThrottledWatch(
    state: DurableObjectState, env: Env, input: MarkWatchedInput, record: OperatorRecord, publicKey: PublicKey,
    read: ReturnType<typeof rpcReadBudget>,
) {
    const throttle = record.watchCheck?.throttle;
    const play = input.play;
    const now = Date.now();
    if (!throttle || !play || record.state !== 'BROADCAST' || !record.signedTxBase64 || !record.nonce
        || throttle.txHash !== record.txHash || typeof throttle.requestDigest !== 'string' || !SHA256_PATTERN.test(throttle.requestDigest)
        || play.digest === throttle.requestDigest || !Number.isSafeInteger(throttle.retryAtMs)
        || throttle.retryAtMs < record.createdAtMs || now < throttle.retryAtMs || now - record.createdAtMs > WATCH_RECOVERY_WINDOW_MS
        || env.MEDIA_OPERATOR_MUTATIONS_ENABLED !== 'true' || env.MEDIA_PUBLICATION_RECOVERY_SHA256) return false;
    await verifySignedAction(env, record, publicKey, 'mark_watched', { ticket_id: input.ticketId }, MARK_WATCHED_GAS);
    const receipt = await nearRpcRaw(env, 'tx', {
        tx_hash: record.txHash, sender_account_id: env.NEAR_OPERATOR_ACCOUNT_ID, wait_until: 'NONE',
    });
    const error = receipt.error as { cause?: { name?: string } } | undefined;
    if ('result' in receipt || error?.cause?.name !== 'UNKNOWN_TRANSACTION') return false;
    const access = await read(() => readOperatorAccessKey(env, publicKey.toString(), record.watchPublicKey !== undefined));
    if (access.nonce >= BigInt(record.nonce)) return false;
    // Give the RPC bucket room for the final recheck and the actual dispatch.
    await new Promise(resolve => setTimeout(resolve, 1_100));
    if (await read(() => finalTicketStatus(env, input.ticketId, { epoch: play.epoch, phase: 'retry' })) !== 'purchased') return false;
    const key = 'outbox:' + input.idempotencyKey;
    return state.storage.transaction(async txn => {
        const stored = await txn.get<OperatorRecord>(key);
        if (!stored || stored.state !== 'BROADCAST' || stored.txHash !== record.txHash
            || !currentWatch(stored, env) || !stored.watchCheck?.throttle || stored.watchCheck.throttle.txHash !== record.txHash
            || stored.watchCheck.throttle.requestDigest !== throttle.requestDigest || stored.watchCheck.throttle.retryAtMs !== throttle.retryAtMs
            || stored.signedTxBase64 !== record.signedTxBase64 || Date.now() >= play.expiresAtMs
            || Date.now() - stored.createdAtMs > WATCH_RECOVERY_WINDOW_MS) return false;
        delete stored.watchCheck.throttle;
        await txn.put(key, stored);
        return true;
    });
}

async function processOperatorOutbox(
    state: DurableObjectState,
    env: Env,
    input: FinalizeInput | SuspendSalesInput | MarkWatchedInput | ReleaseExpiredInput,
    method: OutboxMethod,
    args: JsonObject,
    isConfirmed: () => Promise<boolean>,
    read: ReturnType<typeof rpcReadBudget> = query => query(),
    lane = 0,
): Promise<{ confirmed: boolean; txHash: string | null; status: number }> {
    if (!validOperatorConfig(env)) throw new Error('runtime_not_configured');
    if (lane !== 0 && method !== 'mark_watched') throw new Error('operator_unauthorized');
    const signer = operatorSigners(env)[lane];
    const publicKey = await signer.getPublicKey();
    const watchPublicKey = lane === 0 ? undefined : publicKey.toString();
    const nonceSlot = watchPublicKey ? `operator:watch-nonce:${watchPublicKey}` : 'operator:last-nonce';
    const key = `outbox:${input.idempotencyKey}`;
    let record = await state.storage.transaction(async (transaction) => {
        const existing = await transaction.get<OperatorRecord>(key);
        if (env.MEDIA_PUBLICATION_RECOVERY_SHA256 && (method !== 'finalize_publication'
            || !existing || !['BROADCAST', 'CONFIRMED'].includes(existing.state))) throw new Error('operator_unauthorized');
        if (existing) {
            // An old reservation belongs to its original key even if the configured
            // list was reordered. Never sign or redeliver it on a different lane.
            if (method === 'mark_watched' && existing.state !== 'PENDING'
                && existing.watchPublicKey !== watchPublicKey) throw new Error('outbox_conflict');
            if (method === 'finalize_publication' && (!validOperatorOutboxRecord(key, existing)
                || (['PENDING', 'RESERVED'].includes(existing.state) && (existing.signedTxBase64 || existing.txHash)))) {
                throw new Error('outbox_conflict');
            }
            if (existing.payloadSha256 !== input.payloadSha256) throw new Error('outbox_conflict');
            if (existing.method !== undefined && existing.method !== method) throw new Error('outbox_conflict');
            const normalized = normalizeOperatorRecord(existing, method);
            await transaction.put(key, normalized);
            return normalized;
        }
        await assertDurableObjectRecordCapacity(transaction, [
            key,
            nonceSlot,
            OPERATOR_ARCHIVE_SCAN_KEY,
        ], 'operator');
        const created: OperatorRecord = {
            schema: BRIDGE_SCHEMA.operatorOutbox,
            state: 'PENDING',
            method,
            idempotencyKey: input.idempotencyKey,
            payloadSha256: input.payloadSha256,
            createdAtMs: Date.now(),
        };
        await transaction.put(key, created);
        return created;
    });

    // The serialized watch handler already checked the final ticket before touching storage.
    if (method !== 'mark_watched' && await isConfirmed()) {
        record = await persistConfirmedOperatorRecord(state, env, key, record);
        return { confirmed: true, txHash: record.txHash || null, status: 200 };
    }

    const watch = method === 'mark_watched' && 'ticketId' in input ? input : undefined;
    const retryWatch = watch && record.watchCheck?.throttle
        ? await claimThrottledWatch(state, env, watch, record, publicKey, read) : false;
    if (method === 'mark_watched' && !retryWatch && (record.state === 'BROADCAST' || record.state === 'SIGNED')) {
        if ((!record.watchCheck?.throttle || Date.now() - record.createdAtMs > WATCH_RECOVERY_WINDOW_MS)
            && await inspectTransaction(env, record) === 'FAILURE') throw new Error('near_finalize_failed');
        return { confirmed: false, txHash: record.txHash || null, status: 202 };
    }
    if (method === 'finalize_publication' && record.state === 'CONFIRMED') throw new Error('near_finalize_pending');
    const retrySignedPublication = method === 'finalize_publication' && ['BROADCAST', 'SIGNED'].includes(record.state);
    if (retrySignedPublication && (!record.signedTxBase64 || !record.nonce || !record.txHash)) {
        throw new Error('near_finalize_pending');
    }
    if (!retryWatch && (retrySignedPublication || record.state === 'BROADCAST') && record.txHash) {
        const status = await queryTransaction(env, record.txHash).catch(error => {
            // A throttled send can leave tx(FINAL) waiting for a transaction that never arrived.
            if (!retrySignedPublication || !(error instanceof Error)
                || !(error.cause instanceof DOMException) || error.cause.name !== 'TimeoutError') throw error;
            return 'unknown';
        });
        if (await isConfirmed()) {
            record = await persistConfirmedOperatorRecord(state, env, key, record);
            return { confirmed: true, txHash: record.txHash || null, status: 200 };
        }
        if (status === 'failed') throw new Error('near_finalize_failed');
        if (retrySignedPublication) {
            // Only retry identical bytes after a second final publication read and an unused nonce.
            const age = Date.now() - record.createdAtMs;
            if (status !== 'unknown' || age < 0 || age >= 24 * 60 * 60_000) throw new Error('near_finalize_pending');
            await verifySignedAction(env, record, publicKey, method, args, FINALIZE_GAS);
            const accessKey = await readOperatorAccessKey(env, publicKey.toString());
            if (accessKey.nonce >= BigInt(record.nonce!)) throw new Error('near_finalize_pending');
        } else if (status === 'invalid_nonce') {
            record = clearSignedTransaction(record);
            await state.storage.put(key, record);
        }
    }

    if (env.MEDIA_OPERATOR_MUTATIONS_ENABLED !== 'true') {
        throw new Error('operator_mutations_disabled');
    }

    if (!record.signedTxBase64) {
        if (env.MEDIA_PUBLICATION_RECOVERY_SHA256) throw new Error('operator_unauthorized');
        if (!record.nonce || !record.blockHash) {
            const accessKey = await read(() => readOperatorAccessKey(env, publicKey.toString(), lane !== 0));
            record = await state.storage.transaction(async (transaction) => {
                const current = await transaction.get<OperatorRecord>(key);
                if (!current) throw new Error('near_finalize_pending');
                if (current.nonce && current.blockHash) return current;
                const lastNonce = BigInt(await transaction.get<string>(nonceSlot) || '0');
                const nonce = (lastNonce > accessKey.nonce ? lastNonce : accessKey.nonce) + 1n;
                const reserved = {
                    ...current,
                    state: 'RESERVED' as const,
                    ...(watchPublicKey ? { watchPublicKey } : {}),
                    nonce: String(nonce),
                    blockHash: accessKey.blockHash,
                };
                await assertDurableObjectRecordCapacity(
                    transaction,
                    [nonceSlot],
                    'operator',
                );
                await transaction.put(nonceSlot, String(nonce));
                await transaction.put(key, reserved);
                return reserved;
            });
        }
        if (watch?.play && Date.now() >= watch.play.expiresAtMs) throw new Error('playback_denied');
        const transaction = createTransaction(
            env.NEAR_OPERATOR_ACCOUNT_ID!,
            publicKey,
            env.MARKET_CONTRACT_ID!,
            BigInt(record.nonce!),
            [actions.functionCall(
                method,
                args,
                method === 'mark_watched' ? MARK_WATCHED_GAS
                    : method === 'release_expired' ? RELEASE_EXPIRED_GAS : FINALIZE_GAS,
                0n,
            )],
            baseDecode(record.blockHash!),
        );
        const signed = await signer.signTransaction(transaction);
        record = {
            ...record,
            state: method === 'mark_watched' ? 'BROADCAST' : 'SIGNED',
            signedTxBase64: bytesToBase64(signed.signedTransaction.encode()),
            txHash: baseEncode(signed.txHash),
            ...(method === 'mark_watched' ? { watchCheck: {
                market: env.MARKET_CONTRACT_ID!, network: env.NEAR_NETWORK!, attempts: 0,
                nextAtMs: Date.now() + RECONCILE_BACKOFF_MS[0],
            } } : {}),
        };
        // Persist the attempt before dispatch. A lost response must never trigger a second watch.
        if (record.watchCheck) await scheduleAlarmNoLaterThan(state, record.watchCheck.nextAtMs);
        await state.storage.put(key, record);
    }

    let broadcast: 'sent' | 'invalid_nonce' | 'failed' | 'unknown';
    try {
        broadcast = await sendTransaction(env, record.signedTxBase64!);
    } catch (error) {
        broadcast = 'unknown';
        if (watch && error instanceof BroadcastThrottled) {
            console.warn(formatLog('watch_broadcast_throttled', { httpCode: 429, retry: retryWatch }));
            if (!retryWatch && watch.play && record.watchCheck && record.txHash && error.delayMs <= WATCH_RECOVERY_WINDOW_MS) {
                record.watchCheck.throttle = {
                    txHash: record.txHash, requestDigest: watch.play.digest, retryAtMs: Date.now() + error.delayMs,
                };
                await state.storage.put(key, record);
            }
            // A second throttle never restores the consumed attempt. Reconcile on a later read.
            return { confirmed: false, txHash: record.txHash || null, status: 202 };
        }
    }
    if (method !== 'mark_watched') {
        record = { ...record, state: 'BROADCAST' };
        await state.storage.put(key, record);
    }
    if (await isConfirmed()) {
        record = await persistConfirmedOperatorRecord(state, env, key, record);
        return { confirmed: true, txHash: record.txHash || null, status: 200 };
    }
    if (method === 'mark_watched' && (broadcast === 'failed' || broadcast === 'invalid_nonce')) {
        broadcast = await inspectTransaction(env, record) === 'FAILURE' ? 'failed' : 'unknown';
    }
    if (broadcast === 'failed') throw new Error('near_finalize_failed');
    if (broadcast === 'invalid_nonce') {
        if (retrySignedPublication) throw new Error('near_finalize_pending');
        await state.storage.put(key, clearSignedTransaction(record));
    }
    if (broadcast !== 'invalid_nonce' && record.nonce) {
        console.warn(formatLog('operator_nonce_pending_observed', {
            method,
            state: record.state,
            ageMs: Math.max(0, Date.now() - record.createdAtMs),
        }));
    }
    return { confirmed: false, txHash: record.txHash || null, status: 202 };
}

async function readOperatorAccessKey(
    env: Env,
    publicKey: string,
    watchOnly = false,
): Promise<{ nonce: bigint; blockHash: string }> {
    const payload = await nearRpc(env, {
        request_type: 'view_access_key',
        finality: 'final',
        account_id: env.NEAR_OPERATOR_ACCOUNT_ID,
        public_key: publicKey,
    });
    const result = requireObject(payload.result, 'runtime_not_configured');
    const permission = requireObject(result.permission, 'runtime_not_configured');
    const functionCall = requireObject(permission.FunctionCall, 'runtime_not_configured');
    const methodNames = functionCall.method_names;
    const allowed = watchOnly ? new Set<OutboxMethod>(['mark_watched']) : operatorOutboxMethods(env);
    if (functionCall.receiver_id !== env.MARKET_CONTRACT_ID
        || typeof functionCall.allowance !== 'string'
        || !/^[1-9][0-9]*$/.test(functionCall.allowance)
        || !Array.isArray(methodNames)
        || methodNames.length !== allowed.size
        || methodNames.some((method) => typeof method !== 'string' || !allowed.has(method as OutboxMethod))
        || Array.from(allowed).some((method) => !methodNames.includes(method))
        || typeof result.nonce !== 'number'
        || !Number.isSafeInteger(result.nonce) || result.nonce < 0
        || typeof result.block_hash !== 'string' || baseDecode(result.block_hash).length !== 32) {
        throw new Error('runtime_not_configured');
    }
    return { nonce: BigInt(result.nonce), blockHash: result.block_hash };
}

function clearSignedTransaction(record: OperatorRecord): OperatorRecord {
    const next = { ...record, state: 'PENDING' as const };
    delete next.nonce;
    delete next.blockHash;
    delete next.signedTxBase64;
    delete next.txHash;
    return next;
}

function normalizeOperatorRecord(record: OperatorRecord, method: OutboxMethod): OperatorRecord {
    return {
        schema: BRIDGE_SCHEMA.operatorOutbox,
        state: record.state,
        method,
        idempotencyKey: record.idempotencyKey,
        payloadSha256: record.payloadSha256,
        createdAtMs: record.createdAtMs,
        ...(record.nonce === undefined ? {} : { nonce: record.nonce }),
        ...(record.watchPublicKey === undefined ? {} : { watchPublicKey: record.watchPublicKey }),
        ...(record.blockHash === undefined ? {} : { blockHash: record.blockHash }),
        ...(record.signedTxBase64 === undefined ? {} : { signedTxBase64: record.signedTxBase64 }),
        ...(record.watchCheck === undefined ? {} : { watchCheck: record.watchCheck }),
        ...(record.txHash === undefined ? {} : { txHash: record.txHash }),
        ...(record.confirmedAtMs === undefined ? {} : { confirmedAtMs: record.confirmedAtMs }),
        ...(record.archive === undefined ? {} : { archive: record.archive }),
    };
}

function confirmOperatorRecord(record: OperatorRecord): OperatorRecord {
    const confirmedAtMs = record.confirmedAtMs || Date.now();
    return {
        schema: BRIDGE_SCHEMA.operatorOutbox,
        state: 'CONFIRMED',
        method: record.method,
        idempotencyKey: record.idempotencyKey,
        payloadSha256: record.payloadSha256,
        createdAtMs: record.createdAtMs,
        ...(record.txHash === undefined ? {} : { txHash: record.txHash }),
        confirmedAtMs,
        archive: record.archive || {
            status: 'PENDING',
            attempts: 0,
            createdAtMs: confirmedAtMs,
            nextAttemptAtMs: confirmedAtMs,
        },
    };
}

async function persistConfirmedOperatorRecord(
    state: DurableObjectState,
    env: Env,
    key: string,
    record: OperatorRecord,
): Promise<OperatorRecord> {
    const confirmed = confirmOperatorRecord(record);
    if (EPHEMERAL_OUTBOX_METHODS.has(confirmed.method)) {
        // One record per ticket would exhaust the operator object's record budget; the chain
        // (final ticket status) is the durable record, so confirmed settlements are not kept.
        await state.storage.delete(key);
        return confirmed;
    }
    await state.storage.put(key, confirmed);
    const archive = confirmed.archive;
    if (env.OPERATOR_OUTBOX_ARCHIVE_ENABLED === 'true'
        && archive
        && archive.status !== 'COMMITTED') {
        await state.storage.transaction(async (transaction) => {
            if (await transaction.get<OperatorArchiveScan>(OPERATOR_ARCHIVE_SCAN_KEY)) return;
            await assertDurableObjectRecordCapacity(
                transaction,
                [OPERATOR_ARCHIVE_SCAN_KEY],
                'operator',
            );
            await transaction.put(OPERATOR_ARCHIVE_SCAN_KEY, {} satisfies OperatorArchiveScan);
        });
        await scheduleAlarmNoLaterThan(
            state,
            Math.max(Date.now(), archive.nextAttemptAtMs),
        );
    }
    return confirmed;
}
