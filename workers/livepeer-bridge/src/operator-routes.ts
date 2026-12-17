import { DURABLE_OBJECT_MAX_PERSISTENT_RECORDS } from './durable-object-capacity';
import { KeyPairSigner } from 'near-api-js';
import type { Env } from './env';
import type { JsonObject, AdmissionReopenInput } from './types';
import { JOB_ID_PATTERN, PROVIDER_ID_PATTERN } from './constants';
import {
    formatLog,
    constantTimeEqual,
    readJsonObject,
    requireExactKeys,
    errorStatus,
    safeErrorCode,
    json,
} from './helpers';
import { validOperatorArchiveConfig, validAdmissionReopenConfig, validOperatorStatusConfig } from './config';
import { jobObjectName, operatorObjectName, admissionObjectName } from './object-names';
import { parseAdmissionReopenInput } from './admission';
import { closedIncidentTarget } from './operator-reconciliation';

export async function forwardAdmissionReopen(request: Request, env: Env): Promise<Response> {
    try {
        if (!env.LIVEPEER_CONTROL || !validAdmissionReopenConfig(env)) {
            throw new Error('runtime_not_configured');
        }
        await requireOperatorAuthorization(request, env);
        const input = parseAdmissionReopenRequest(await readJsonObject(request), env);
        const object = env.LIVEPEER_CONTROL.get(env.LIVEPEER_CONTROL.idFromName(admissionObjectName(
            env.NEAR_NETWORK!,
            env.MARKET_CONTRACT_ID!,
        )));
        return await object.fetch(new Request('https://object/internal/admission/reopen', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
        }));
    } catch (error) {
        const code = safeErrorCode(error);
        console.error(formatLog('livepeer_admission_reopen_failed', { code }));
        return json({ error: code }, errorStatus(code));
    }
}

export async function forwardPublicBetaAssetDelete(request: Request, env: Env): Promise<Response> {
    try {
        await requireOperatorAuthorization(request, env);
        const input = await readJsonObject(request);
        requireExactKeys(input, ['job_id', 'generation', 'asset_id'], 'invalid_outbox');
        if (typeof input.job_id !== 'string'
            || !JOB_ID_PATTERN.test(input.job_id)
            || input.generation !== 1
            || typeof input.asset_id !== 'string'
            || !PROVIDER_ID_PATTERN.test(input.asset_id)) {
            throw new Error('invalid_outbox');
        }
        const object = env.LIVEPEER_CONTROL!.get(env.LIVEPEER_CONTROL!.idFromName(jobObjectName(
            env.NEAR_NETWORK!,
            env.MARKET_CONTRACT_ID!,
            input.job_id,
            input.generation,
        )));
        return await object.fetch(new Request('https://object/internal/provider-asset-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                jobId: input.job_id,
                generation: input.generation,
                assetId: input.asset_id,
            }),
        }));
    } catch (error) {
        const code = safeErrorCode(error);
        console.error(formatLog('public_beta_provider_delete_failed', { code }));
        return json({ error: code }, errorStatus(code));
    }
}

export async function forwardAdmissionStatus(request: Request, env: Env): Promise<Response> {
    try {
        if (!env.LIVEPEER_CONTROL || !validAdmissionReopenConfig(env)) {
            throw new Error('runtime_not_configured');
        }
        await requireOperatorAuthorization(request, env);
        const object = env.LIVEPEER_CONTROL.get(env.LIVEPEER_CONTROL.idFromName(admissionObjectName(
            env.NEAR_NETWORK!,
            env.MARKET_CONTRACT_ID!,
        )));
        return await object.fetch(new Request('https://object/internal/admission/status'));
    } catch (error) {
        const code = safeErrorCode(error);
        console.error(formatLog('livepeer_admission_status_failed', { code }));
        return json({ error: code }, errorStatus(code));
    }
}

async function operatorControlObject(env: Env): Promise<DurableObjectStub> {
    if (!env.LIVEPEER_CONTROL || !validOperatorStatusConfig(env)) {
        throw new Error('runtime_not_configured');
    }
    const signer = KeyPairSigner.fromSecretKey(env.NEAR_OPERATOR_PRIVATE_KEY as `ed25519:${string}`);
    const publicKey = (await signer.getPublicKey()).toString();
    return env.LIVEPEER_CONTROL.get(env.LIVEPEER_CONTROL.idFromName(operatorObjectName(
        env.NEAR_NETWORK!,
        publicKey,
        Number(env.NEAR_OPERATOR_KEY_EPOCH),
    )));
}

export async function forwardOperatorOutboxStatus(
    request: Request,
    env: Env,
    inspect = false,
): Promise<Response> {
    try {
        await requireOperatorAuthorization(request, env);
        return await (await operatorControlObject(env)).fetch(
            new Request('https://object/internal/operator-outbox/status' + (inspect ? '?inspect' : '')),
        );
    } catch (error) {
        const code = safeErrorCode(error);
        console.error(formatLog('livepeer_operator_outbox_status_failed', { code }));
        return json({ error: code }, errorStatus(code));
    }
}

export async function forwardOperatorReconciliation(request: Request, env: Env): Promise<Response> {
    if (!closedIncidentTarget(env) || !validOperatorStatusConfig(env) || request.headers.has('Origin')
        || !['GET', 'POST'].includes(request.method)) return json({ error: 'not_found' }, 404);
    try {
        await requireOperatorAuthorization(request, { ...env, LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN_PREVIOUS: undefined });
        return await (await operatorControlObject(env)).fetch(new Request('https://object/internal/operator-outbox/reconcile', {
            method: request.method, headers: { 'If-Match': request.headers.get('If-Match') || '' },
        }));
    } catch (error) {
        const code = safeErrorCode(error);
        return json({ error: code }, errorStatus(code));
    }
}

// Closed testnet only. Keep the detailed admission route closed, including its creator and job IDs.
export async function closedQueueStatus(request: Request, env: Env): Promise<Response> {
    const unavailable = () => json({ error: 'queue_unavailable' }, 503);
    if (!env.LIVEPEER_CONTROL || !env.MARKET_READ_MODEL || !validOperatorStatusConfig(env)) return unavailable();
    try {
        const response = await forwardOperatorOutboxStatus(request, env, true);
        if (!response.ok) return response;
        const outbox = await response.json<{ schema: string; totalRecords: number; confirmedRecords: number; invalidRecords: number; scanActive: boolean; inspections?: string[] }>();
        const { totalRecords, confirmedRecords, invalidRecords } = outbox;
        if (outbox.schema !== 'youtick.livepeer-operator-outbox-status.v1' || outbox.scanActive !== false
            || ![totalRecords, confirmedRecords, invalidRecords].every(n => Number.isSafeInteger(n) && n >= 0)
            || totalRecords >= DURABLE_OBJECT_MAX_PERSISTENT_RECORDS || confirmedRecords + invalidRecords > totalRecords) return unavailable();
        const id = env.LIVEPEER_CONTROL.idFromName(admissionObjectName(env.NEAR_NETWORK!, env.MARKET_CONTRACT_ID!));
        const admission = await env.LIVEPEER_CONTROL.get(id).fetch(new Request('https://object/internal/admission/queue-count'));
        if (!admission.ok) return unavailable();
        const { activeUploads } = await admission.json<{ activeUploads: number }>();
        if (!Number.isSafeInteger(activeUploads) || activeUploads < 0) return unavailable();
        // A job awaiting finalization may outlive its lease. Flag every unmatched job for review.
        const catalog = await env.MARKET_READ_MODEL.prepare(`SELECT COUNT(*) AS jobs,
            COUNT(CASE WHEN p.publication_id IS NULL THEN 1 END) AS unpublished
            FROM media_jobs j LEFT JOIN publications p ON p.network = j.network AND p.contract_id = j.contract_id
                AND p.publication_id = j.job_id AND p.generation = j.generation
            WHERE j.network = ? AND j.contract_id = ?`).bind(env.NEAR_NETWORK, env.MARKET_CONTRACT_ID)
            .first<{ jobs: number; unpublished: number }>();
        if (!catalog || !Number.isSafeInteger(catalog.jobs) || catalog.jobs < 1 || !Number.isSafeInteger(catalog.unpublished)
            || catalog.unpublished < 0 || catalog.unpublished > catalog.jobs) return unavailable();
        return json({ market: env.MARKET_CONTRACT_ID!, epoch: env.NEAR_OPERATOR_KEY_EPOCH!, unpublished: catalog.unpublished,
            activeUploads, unconfirmed: totalRecords - confirmedRecords, invalid: invalidRecords, inspections: outbox.inspections });
    } catch {
        return unavailable();
    }
}

export async function forwardOperatorOutboxArchiveScan(
    request: Request,
    env: Env,
): Promise<Response> {
    try {
        if (!validOperatorArchiveConfig(env)) throw new Error('runtime_not_configured');
        await requireOperatorAuthorization(request, env);
        return await (await operatorControlObject(env)).fetch(new Request(
            'https://object/internal/operator-outbox/archive-scan',
            { method: 'POST' },
        ));
    } catch (error) {
        const code = safeErrorCode(error);
        console.error(formatLog('livepeer_operator_outbox_archive_scan_failed', { code }));
        return json({ error: code }, errorStatus(code));
    }
}

function parseAdmissionReopenRequest(input: JsonObject, env: Env): AdmissionReopenInput {
    requireExactKeys(input, [
        'idempotency_key',
        'network',
        'contract_id',
        'closure_code',
        'closure_observed_at_ms',
        'incident_id',
        'evidence_sha256',
        'resolution_code',
        'job_id',
        'generation',
    ], 'invalid_admission_reopen');
    if (input.network !== env.NEAR_NETWORK || input.contract_id !== env.MARKET_CONTRACT_ID) {
        throw new Error('admission_reopen_denied');
    }
    return parseAdmissionReopenInput({
        idempotencyKey: input.idempotency_key,
        operatorId: env.LIVEPEER_PAID_MEDIA_OPERATOR_ID,
        closureCode: input.closure_code,
        closureObservedAtMs: typeof input.closure_observed_at_ms === 'string'
            && /^[1-9][0-9]{0,15}$/.test(input.closure_observed_at_ms)
            ? Number(input.closure_observed_at_ms)
            : Number.NaN,
        incidentId: input.incident_id,
        evidenceSha256: input.evidence_sha256,
        resolutionCode: input.resolution_code,
        jobId: input.job_id,
        generation: input.generation,
    });
}

async function requireOperatorAuthorization(request: Request, env: Env): Promise<void> {
    const authorization = request.headers.get('Authorization') || '';
    const encoder = new TextEncoder();
    const actual = encoder.encode(authorization);
    const authorized = [
        env.LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN,
        env.LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN_PREVIOUS,
    ].filter((value): value is string => typeof value === 'string').reduce((matched, token) => (
        constantTimeEqual(actual, encoder.encode(`Bearer ${token}`)) || matched
    ), false);
    if (!authorized) {
        throw new Error('operator_unauthorized');
    }
}
