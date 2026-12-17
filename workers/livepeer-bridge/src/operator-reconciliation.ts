import { JOB_ID_PATTERN, OPERATOR_ARCHIVE_SCAN_KEY } from './constants';
import { DURABLE_OBJECT_MAX_PERSISTENT_RECORDS } from './durable-object-capacity';
import type { Env } from './env';
import { canonicalJson, json, requireObject, sha256Hex } from './helpers';
import { nearPlaybackView } from './near-rpc';
import { inspectTransaction, validOperatorOutboxRecord } from './operator-archive-scan';
import type { OperatorRecord } from './types';

// Only the four broadcasts observed by the protected check on December 17.
const RECEIPT = 'operator:reconciliation:50030009519';
const OBSERVED_AT = Date.parse('2026-12-17T10:25:43.293Z');
const MARKET = 'v2-market-261215.youtick-dev-v3.testnet';
const PREVIOUS = 'v2-market-261007.youtick-dev-v3.testnet';
const TESTNET_ARCHIVE = 'https://archival-rpc.testnet.fastnear.com';

export function closedIncidentTarget(env: Env): boolean {
    return env.VIDEO_ENVIRONMENT === 'v2-testnet' && env.NEAR_NETWORK === 'testnet'
        && env.MARKET_PROTOCOL === 'v2' && env.MARKET_CONTRACT_ID === MARKET
        && env.NEAR_OPERATOR_ACCOUNT_ID === 'v2-bridge-261215.youtick-dev-v3.testnet'
        && env.NEAR_OPERATOR_KEY_EPOCH === '2' && !!env.CF_VERSION_METADATA?.id
        && [env.LIVEPEER_BRIDGE_ENABLED, env.LIVEPEER_NEW_UPLOADS_ENABLED, env.LIVEPEER_PROVIDER_MUTATIONS_ENABLED,
            env.LIVEPEER_OPERATOR_MUTATIONS_ENABLED, env.LIVEPEER_PLAYBACK_ISSUANCE_ENABLED, env.LIVEPEER_PLAYBACK_V3_ENABLED,
            env.MARKET_V2_RELEASE_ENABLED, env.OPERATOR_OUTBOX_ARCHIVE_ENABLED].every(flag => flag === 'false');
}

async function snapshot(storage: DurableObjectStorage | DurableObjectTransaction) {
    if (await storage.get(RECEIPT) !== undefined || await storage.get(OPERATOR_ARCHIVE_SCAN_KEY) !== undefined) return;
    const entries = await storage.list<OperatorRecord>({ prefix: 'outbox:', limit: DURABLE_OBJECT_MAX_PERSISTENT_RECORDS });
    if (entries.size >= DURABLE_OBJECT_MAX_PERSISTENT_RECORDS) return;
    const records: [string, OperatorRecord][] = [];
    for (const [key, record] of entries) {
        if (!validOperatorOutboxRecord(key, record)) return;
        if (record.state === 'CONFIRMED') continue;
        if (record.state !== 'BROADCAST' || record.createdAtMs > OBSERVED_AT
            || !['mark_watched', 'suspend_sales'].includes(record.method)) return;
        records.push([key, record]);
    }
    if (records.length !== 4 || records.filter(([, r]) => r.method === 'mark_watched').length !== 1
        || new Set(records.map(([, r]) => r.txHash)).size !== 4) return;
    return records;
}

async function resolveBroadcast(env: Env, record: OperatorRecord) {
    const watch = record.method === 'mark_watched';
    const suffix = watch ? ':mark-watched' : ':suspend-sales';
    const id = record.idempotencyKey.slice(0, -suffix.length);
    const args = watch ? { ticket_id: id } : { publication_id: id };
    if (!record.idempotencyKey.endsWith(suffix) || !JOB_ID_PATTERN.test(id)
        || record.payloadSha256 !== await sha256Hex(canonicalJson(args))) return { outcome: 'MISMATCH' };
    // Only the three historical suspension receipts need archival lookup. Keep final views on the configured RPC.
    const result = await inspectTransaction(watch ? env : { ...env, NEAR_RPC_URL: TESTNET_ARCHIVE }, record);
    if (result !== 'SUCCESS' && result !== 'FAILURE') return { outcome: result };
    try {
        const { value, blockHash } = await nearPlaybackView(env, MARKET, watch ? 'get_ticket' : 'get_publication', args);
        if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(blockHash)) return { outcome: 'UNKNOWN' };
        if (watch) {
            const ticket = requireObject(value, 'missing_ticket');
            if (ticket.ticket_id !== id || result !== 'SUCCESS' || typeof ticket.status !== 'string') return { outcome: 'MISMATCH' };
            if (['watched', 'watched_in_escrow'].includes(ticket.status)) return { outcome: 'WATCH_CONFIRMED', result, blockHash };
            if (['released', 'voided', 'refunded'].includes(ticket.status)) return { outcome: 'WATCH_SUPERSEDED', result, blockHash };
        } else if (value === null && result === 'FAILURE') {
            // A missing publication alone could still be a current upload.
            const job = await nearPlaybackView(env, MARKET, 'get_media_job', { job_id: id }, blockHash);
            const old = await nearPlaybackView(env, PREVIOUS, 'get_publication', args, blockHash);
            const prior = requireObject(old.value, 'missing_previous_publication');
            if (job.value === null && prior.publication_id === id && prior.generation === 1) {
                return { outcome: 'RETIRED_MARKET', result, blockHash };
            }
        } else if (value !== null) {
            const publication = requireObject(value, 'missing_publication');
            if (publication.publication_id === id && publication.generation === 1
                && (publication.availability === 'SALES_SUSPENDED' || publication.availability === 'TAKEDOWN')) {
                return { outcome: 'SALES_CLOSED', result, blockHash };
            }
        }
        return { outcome: 'UNRESOLVED' };
    } catch {
        return { outcome: 'UNKNOWN' };
    }
}

export async function reconcileIncident(state: DurableObjectState, env: Env, request: Request): Promise<Response> {
    const blocked = () => json({ status: 'BLOCKED' }, 409);
    const apply = request.method === 'POST';
    const match = request.headers.get('If-Match');
    if (!closedIncidentTarget(env) || (apply ? !/^"[a-f0-9]{64}"$/.test(match || '') : request.method !== 'GET')) return blocked();
    const receipt = await state.storage.get<{ digest: string; records: unknown[] }>(RECEIPT);
    if (receipt !== undefined) {
        if (apply || !Array.isArray(receipt?.records) || receipt.records.length !== 4
            || typeof receipt.digest !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.digest)) return blocked();
        return json({ status: 'APPLIED', count: 4, digest: receipt.digest });
    }
    const records = await snapshot(state.storage);
    if (!records) return blocked();
    const evidence: { outcome: string; result?: string; blockHash?: string }[] = [];
    for (const [, record] of records) evidence.push(await resolveBroadcast(env, record));
    const outcomes = evidence.map(entry => entry.outcome);
    if (evidence.some(entry => !entry.blockHash)) return json({ status: 'BLOCKED', outcomes }, 409);
    const version = env.CF_VERSION_METADATA.id;
    const digest = await sha256Hex(canonicalJson({ version, records, outcomes, results: evidence.map(entry => entry.result) }));
    if (!apply) return json({ status: 'READY', outcomes, digest });
    if (match !== '"' + digest + '"') return blocked();
    // Keep the exact originals in the same object. No failure is relabelled as a confirmed call.
    const applied = await state.storage.transaction(async tx => {
        const current = await snapshot(tx);
        if (!current || canonicalJson(current) !== canonicalJson(records)) return false;
        await tx.put(RECEIPT, { version, records, evidence, digest, appliedAtMs: Date.now() });
        await tx.delete(records.map(([key]) => key));
        return true;
    });
    return applied ? json({ status: 'APPLIED', count: records.length, digest }) : blocked();
}
