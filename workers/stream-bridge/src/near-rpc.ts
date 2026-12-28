import { throttleDelay } from '../../../protocol/youtick-market-v2/rpc-backoff';
import { dependencyFetch } from './dependency-fetch';
import type { Env } from './env';
import type {
    JsonObject,
    OnChainJob,
    FinalizePublication,
} from './types';
import { ACCOUNT_ID_PATTERN } from './constants';
import { requireObject, isHttpsUrl, bytesToBase64 } from './helpers';

type FinalJob = { job: OnChainJob; blockHash: string };
export async function readFinalMediaJob(env: Env, jobId: string): Promise<FinalJob> {
    if (!isHttpsUrl(env.NEAR_RPC_URL) || !ACCOUNT_ID_PATTERN.test(env.MARKET_CONTRACT_ID || '')) {
        throw new Error('runtime_not_configured');
    }
    let response: Response;
    let payload: { result?: { result?: number[]; block_hash?: unknown }; error?: unknown };
    try {
        response = await dependencyFetch('near_rpc', 'get_media_job', env.NEAR_RPC_URL!, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 'paid-media-v1-job',
                method: 'query',
                params: {
                    request_type: 'call_function',
                    finality: 'final',
                    account_id: env.MARKET_CONTRACT_ID,
                    method_name: 'get_media_job',
                    args_base64: bytesToBase64(new TextEncoder().encode(JSON.stringify({ job_id: jobId }))),
                },
            }),
            signal: AbortSignal.timeout(2_500),
        });
        payload = await response.json() as typeof payload;
    } catch {
        throw new Error('near_job_query_failed');
    }
    if (!response.ok
        || payload.error
        || !Array.isArray(payload.result?.result)
        || typeof payload.result.block_hash !== 'string') {
        throw new Error('near_job_query_failed');
    }
    const raw = new TextDecoder().decode(new Uint8Array(payload.result.result));
    let job: unknown;
    try {
        job = raw ? JSON.parse(raw) as unknown : null;
    } catch {
        throw new Error('near_job_response_invalid');
    }
    if (!job || typeof job !== 'object' || Array.isArray(job)) throw new Error('near_job_not_found');
    return { job: job as OnChainJob, blockHash: payload.result.block_hash };
}

export class TemporaryPlaybackReadError extends Error {
    constructor(readonly delayMs = 0, code = 'playback_authorization_unavailable', options?: ErrorOptions) {
        super(code, options);
    }
}

// These retries belong to one read-only operation, even when several views run concurrently.
export function rpcReadBudget() {
    let remaining = 2;
    const deadline = Date.now() + 8_000;
    return async function read<T>(query: () => Promise<T>): Promise<T> {
        for (;;) {
            try {
                return await query();
            } catch (error) {
                if (!(error instanceof TemporaryPlaybackReadError) || !remaining) throw error;
                const delay = Math.max(error.delayMs, remaining === 2 ? 400 : 1_250);
                if (delay > 3_000 || Date.now() + delay > deadline) throw error;
                remaining--;
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
    };
}

export class BroadcastThrottled extends Error {
    constructor(readonly delayMs: number) { super('near_finalize_pending'); }
}

export async function nearPlaybackView(
    env: Env,
    contractId: string,
    methodName: string,
    args: JsonObject,
    blockId?: string,
): Promise<{ value: unknown; blockHash: string }> {
    let response: Response;
    let payload: { result?: { result?: number[]; block_hash?: unknown }; error?: { name?: string; cause?: { name?: string } } };
    try {
        response = await dependencyFetch('near_rpc', 'playback_authorization', env.NEAR_RPC_URL!, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: `paid-media-v1-playback-${methodName}`,
                method: 'query',
                params: {
                    request_type: 'call_function',
                    ...(blockId ? { block_id: blockId } : { finality: 'final' }),
                    account_id: contractId,
                    method_name: methodName,
                    args_base64: bytesToBase64(new TextEncoder().encode(JSON.stringify(args))),
                },
            }),
            signal: AbortSignal.timeout(2_500),
        });
        if (response.status === 429 || response.status === 408 || response.status >= 500) {
            throw new TemporaryPlaybackReadError(response.status === 429 ? throttleDelay(response) : 0);
        }
        if (!response.ok) throw new Error('playback_authorization_unavailable');
        payload = await response.json() as typeof payload;
    } catch (error) {
        if (error instanceof TemporaryPlaybackReadError) throw error;
        if (error instanceof TypeError
            || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) throw new TemporaryPlaybackReadError();
        throw new Error('playback_authorization_unavailable');
    }
    const cause = payload?.error?.cause?.name ?? payload?.error?.name;
    if (cause === 'TIMEOUT_ERROR' || cause === 'INTERNAL_ERROR' || (blockId && cause === 'UNKNOWN_BLOCK')) {
        throw new TemporaryPlaybackReadError();
    }
    if (!payload || payload.error
        || !Array.isArray(payload.result?.result)
        || !payload.result.result.length
        || !payload.result.result.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
        || typeof payload.result.block_hash !== 'string'
        || !payload.result.block_hash || (blockId && payload.result.block_hash !== blockId)) {
        throw new Error('playback_authorization_unavailable');
    }
    const raw = new TextDecoder().decode(new Uint8Array(payload.result.result));
    try {
        return {
            value: JSON.parse(raw) as unknown,
            blockHash: payload.result.block_hash,
        };
    } catch {
        throw new Error('playback_authorization_unavailable');
    }
}

export async function finalTicketStatus(
    env: Env, ticketId: string, check?: { epoch: number; phase: 'dequeue' | 'retry' },
): Promise<string | null> {
    const { value, blockHash } = await nearPlaybackView(env, env.MARKET_CONTRACT_ID!, 'get_ticket', { ticket_id: ticketId });
    if (value === null) return null;
    const ticket = requireObject(value, 'playback_authorization_unavailable');
    if (ticket.ticket_id !== ticketId || typeof ticket.status !== 'string') throw new Error('playback_authorization_unavailable');
    if (check) {
        if (ticket.device_epoch !== check.epoch || ticket.status === 'voided' || ticket.status === 'refunded') throw new Error('playback_denied');
        if (check.phase === 'retry' && ticket.status === 'purchased') {
            if (typeof ticket.publication_id !== 'string' || !ticket.publication_id) throw new Error('playback_denied');
            const publication = await nearPlaybackView(env, env.MARKET_CONTRACT_ID!, 'get_publication',
                { publication_id: ticket.publication_id }, blockHash);
            const item = requireObject(publication.value, 'playback_denied');
            if (item.publication_id !== ticket.publication_id
                || (item.availability !== 'ACTIVE' && item.availability !== 'SALES_SUSPENDED')) throw new Error('playback_denied');
        }
    }
    return ticket.status;
}

export async function sendTransaction(env: Env, signedTxBase64: string): Promise<'sent' | 'invalid_nonce' | 'failed' | 'unknown'> {
    const payload = await nearRpcRaw(env, 'send_tx', {
        signed_tx_base64: signedTxBase64,
        wait_until: 'FINAL',
    });
    if (payload.error) return classifyNearError(payload.error);
    const result = requireObject(payload.result, 'near_finalize_pending');
    const status = result.status;
    if (status && typeof status === 'object' && !Array.isArray(status) && 'Failure' in status) {
        return 'failed';
    }
    return 'sent';
}

export async function queryTransaction(env: Env, txHash: string): Promise<'sent' | 'invalid_nonce' | 'failed' | 'unknown'> {
    return queryTransactionForAccount(env, txHash, env.NEAR_OPERATOR_ACCOUNT_ID!);
}

export async function queryTransactionForAccount(
    env: Env,
    txHash: string,
    senderAccountId: string,
): Promise<'sent' | 'invalid_nonce' | 'failed' | 'unknown'> {
    const payload = await nearRpcRaw(env, 'tx', {
        tx_hash: txHash,
        sender_account_id: senderAccountId,
        wait_until: 'FINAL',
    });
    if (payload.error) {
        const cause = (payload.error as { cause?: { name?: string } }).cause?.name;
        if (cause === 'UNKNOWN_TRANSACTION' || cause === 'TIMEOUT_ERROR') return 'unknown';
        const status = classifyNearError(payload.error);
        if (status === 'unknown') throw new Error('near_finalize_pending');
        return status;
    }
    const result = requireObject(payload.result, 'near_finalize_pending');
    const status = result.status;
    if (status && typeof status === 'object' && !Array.isArray(status) && 'Failure' in status) {
        return 'failed';
    }
    return 'sent';
}

function classifyNearError(error: unknown): 'invalid_nonce' | 'failed' | 'unknown' {
    const value = JSON.stringify(error);
    // INVALID_TRANSACTION is NEAR's generic class (signature, balance, action errors); only its InvalidNonce cause is a nonce race.
    if (/InvalidNonce|EXPIRED_TRANSACTION/i.test(value)) return 'invalid_nonce';
    if (/UNKNOWN_TRANSACTION|TIMEOUT_ERROR|timeout/i.test(value)) return 'unknown';
    return 'failed';
}

export async function finalPublicationMatches(env: Env, submission: FinalizePublication): Promise<boolean> {
    const value = await readFinalPublication(env, submission);
    if (!value) return false;
    if (!publicationMatches(submission, value)) throw new Error('near_finalize_mismatch');
    return true;
}

export async function readFinalPublication(
    env: Env,
    submission: FinalizePublication,
): Promise<JsonObject | null> {
    return readFinalPublicationById(env, submission.job_id);
}

export async function finalPublicationSalesSuspended(env: Env, publicationId: string): Promise<boolean> {
    const publication = await readFinalPublicationById(env, publicationId);
    return publication?.publication_id === publicationId
        && ['SALES_SUSPENDED', 'TAKEDOWN'].includes(String(publication.availability));
}

export async function readFinalPublicationById(env: Env, publicationId: string): Promise<JsonObject | null> {
    const payload = await nearRpc(env, {
        request_type: 'call_function',
        finality: 'final',
        account_id: env.MARKET_CONTRACT_ID,
        method_name: 'get_publication',
        args_base64: bytesToBase64(new TextEncoder().encode(JSON.stringify({
            publication_id: publicationId,
        }))),
    });
    const result = requireObject(payload.result, 'near_finalize_pending');
    if (!Array.isArray(result.result) || !result.result.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
        throw new Error('near_finalize_pending');
    }
    const raw = new TextDecoder().decode(new Uint8Array(result.result as number[]));
    if (raw === 'null') return null;
    let publication: unknown;
    try {
        publication = JSON.parse(raw);
    } catch {
        throw new Error('near_finalize_mismatch');
    }
    return requireObject(publication, 'near_finalize_mismatch');
}

export function publicationMatches(submission: FinalizePublication, value: JsonObject): boolean {
    return value.publication_id === submission.job_id
        && value.creator_id === submission.creator_id
        && value.generation === submission.generation
        && value.expected_source_bytes === submission.expected_source_bytes
        && value.profile_id === submission.profile_id
        && value.profile_config_sha256 === submission.profile_config_sha256
        && value.asset_id_hash === submission.asset_id_hash
        && value.playback_id === submission.playback_id
        && value.project_id_hash === submission.project_id_hash
        && value.verified_source_bytes === submission.verified_source_bytes
        && value.provider_source_fingerprint === submission.provider_source_fingerprint
        && value.ready_at_ms === submission.ready_at_ms
        && value.published_availability === submission.availability;
}

export async function nearRpc(env: Env, params: JsonObject): Promise<JsonObject> {
    const payload = await nearRpcRaw(env, 'query', params);
    if (payload.error) throw new Error('near_finalize_pending');
    return payload;
}

export async function nearRpcRaw(env: Env, method: string, params: unknown): Promise<JsonObject> {
    let response: Response;
    try {
        response = await dependencyFetch(
            'near_rpc',
            method === 'send_tx' ? 'operator_broadcast' : 'operator_query',
            env.NEAR_RPC_URL!,
            {
                method: 'POST',
                redirect: 'error',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: `paid-media-v1-${method}`, method, params }),
                signal: AbortSignal.timeout(5_000),
            },
        );
    } catch (cause) {
        if (method === 'block' || method === 'query') {
            throw new TemporaryPlaybackReadError(0, 'near_finalize_pending', { cause });
        }
        throw new Error('near_finalize_pending', { cause });
    }
    if (method === 'send_tx' && response.status === 429) throw new BroadcastThrottled(throttleDelay(response));
    const read = method === 'block' || method === 'query';
    if (read && (response.status === 429 || response.status === 408 || response.status >= 500)) {
        throw new TemporaryPlaybackReadError(response.status === 429 ? throttleDelay(response) : 0, 'near_finalize_pending');
    }
    if (!response.ok) throw new Error('near_finalize_pending');
    const payload = requireObject(await response.json().catch(() => null), 'near_finalize_pending');
    const error = payload.error as { cause?: { name?: string }; name?: string } | undefined;
    const name = error?.cause?.name ?? error?.name;
    if (read && (name === 'TIMEOUT_ERROR' || name === 'INTERNAL_ERROR')) {
        throw new TemporaryPlaybackReadError(0, 'near_finalize_pending');
    }
    return payload;
}
