import { INTERNAL_WEBHOOK_PATH } from './storage-compatibility';
import { MEDIA_PROVIDER_HEADER, MEDIA_WEBHOOK_TIME_HEADER } from './media-provider';
import { paymentAssets, paymentOptions, paymentQuote, paymentStatus } from './payments';
import type { Env } from './env';
import type { StreamWebhookQueueMessage } from './types';
import { MAX_CONTROL_BODY_BYTES, JOB_ID_PATTERN } from './constants';
import {
    formatLog,
    sha256Hex,
    allowedOrigins,
    base64Decode,
    safeErrorCode,
    json,
    withHealthCors,
    withCors,
} from './helpers';
import {
    isMarketV2,
    rateLimitedEnvironment,
    creatorAllowlist,
    isMarketV2TestnetCreatorScope,
    streamEnabled,
    validStreamConfig,
    directStreamEventsReady,
    requiresDirectStreamEvents,
    validWebhookConfig,
    validStreamWebhookConfig,
    validWebhookQueuePolicy,
    validTerminalArchiveConfig,
    validOperatorArchiveConfig,
    validAdmissionConfig,
    validAdmissionReopenConfig,
    validOperatorStatusConfig,
    validPlaybackConfig,
} from './config';
import { jobObjectName } from './object-names';
import { consumeDirectStreamEvents, DIRECT_STREAM_QUEUE } from './direct-stream-events';
import { rateLimitResponse } from './request-limits';
import { streamHealthBlock } from './admission';
import { runScheduledRelease } from './operator-outbox';
import {
    forwardVoidedWatchArchive,
    closedQueueStatus,
    forwardAdmissionReopen,
    forwardAdmissionStatus,
    forwardOperatorOutboxStatus,
    forwardOperatorOutboxArchiveScan,
} from './operator-routes';
import { logStreamStorageHeadroom } from './upload-job-lifecycle';
import { creatorReport } from './creator-report';
import { forwardUploadIntent, forwardUploadHeartbeat, forwardUploadPreflight } from './upload-routes';
import {
    forwardProviderWebhook,
    parseStreamWebhookQueueMessage,
} from './webhook-ingress';
import { issueStudioPlaybackToken } from './playback-studio';
import { issueTicketPlaybackToken } from './playback-tickets';
import { publicationCoverRoute, publicationCover } from './publication-cover';

export type { Env } from './env';
export { sanitizeForLog, formatLog } from './helpers';
export { jobObjectName, operatorObjectName, admissionObjectName } from './object-names';
export { dueReleaseTicketIds, runScheduledRelease } from './operator-outbox';
export {
    forwardAdmissionReopen,
    forwardAdmissionStatus,
    forwardOperatorOutboxStatus,
    forwardOperatorOutboxArchiveScan,
} from './operator-routes';
export { forwardUploadIntent, forwardUploadHeartbeat, forwardUploadPreflight } from './upload-routes';
export { StreamControl } from './stream-control';

const PUBLIC_CONTROL_REQUESTS_IMPLEMENTED = true;
const RATE_LIMIT_ROUTES = new Set([
    '/v1/upload-preflight',
    '/v1/upload-intents',
    '/v1/upload-heartbeats',
    '/v1/upload-cancellations',
    '/v3/playback-tokens',
    '/v3/studio-playback-tokens',
]);
let edgeColdStartPending = true;

// Web checks upload readiness before asking for payment. A direct deployment
// cannot admit paid work while its event consumer is unable to process jobs.
function uploadAdmissionConfigured(env: Env): boolean {
    return validAdmissionConfig(env) && (!requiresDirectStreamEvents(env) || directStreamEventsReady(env));
}

const bridgeWorker = {
    async fetch(request: Request, env: Env, context?: ExecutionContext): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname !== '/__health' && !isMarketV2(env)) return json({ error: 'not_found' }, 404);
        if (url.pathname === '/v2/creator-report') return creatorReport(request, env, undefined, context);
        // The V2 web reads `streamConfigured` here before it takes an upload fee, so the configured
        // web origins may read health cross-origin (GET only, no credentials).
        if (request.method === 'OPTIONS' && url.pathname === '/__health') {
            const origin = request.headers.get('Origin') || '';
            if (!allowedOrigins(env).has(origin)) return json({ error: 'origin_denied' }, 403);
            return withHealthCors(new Response(null, { status: 204 }), request, env);
        }
        if (request.method === 'GET' && url.pathname === '/__health') {
            // Health stays observable without the binding; it reports publicBetaRateLimitReady itself.
            if (env.PUBLIC_BETA_RATE_LIMITER && rateLimitedEnvironment(env)) {
                const limited = await rateLimitResponse(request, env, '/__health');
                if (limited?.status === 429) return withHealthCors(limited, request, env);
            }
            return withHealthCors(json({
                status: 'ok',
                service: 'stream-bridge',
                operatorEpoch: env.NEAR_OPERATOR_KEY_EPOCH,
                publicationRecovery: env.MEDIA_PUBLICATION_RECOVERY_SHA256,
                mediaRuntime: isMarketV2(env) ? 'market-v2' : 'retired',
                marketBinding: { network: env.NEAR_NETWORK, market: env.MARKET_CONTRACT_ID },
                versionId: env.CF_VERSION_METADATA.id,
                stage: isMarketV2(env) && env.MEDIA_BRIDGE_ENABLED === 'true' ? 'ENABLED' : 'DISABLED',
                publicControlImplemented: PUBLIC_CONTROL_REQUESTS_IMPLEMENTED,
                providerMutationEnabled: streamEnabled(env) && env.MEDIA_BRIDGE_ENABLED === 'true'
                    && env.MEDIA_PROVIDER_MUTATIONS_ENABLED === 'true',
                operatorMutationEnabled: isMarketV2(env) && env.MEDIA_BRIDGE_ENABLED === 'true'
                    && env.MEDIA_OPERATOR_MUTATIONS_ENABLED === 'true'
                    && (isMarketV2TestnetCreatorScope(env)
                        || (JOB_ID_PATTERN.test(env.MEDIA_OPERATOR_JOB_ID || '')
                            && creatorAllowlist(env).size === 1)),
                operatorJobFingerprint: JOB_ID_PATTERN.test(env.MEDIA_OPERATOR_JOB_ID || '')
                    ? await sha256Hex(env.MEDIA_OPERATOR_JOB_ID!)
                    : null,
                sponsoredUploadQuoteReady: false,
                sponsoredUploadRelayReady: false,
                newUploadReady: env.MEDIA_BRIDGE_ENABLED === 'true'
                    && env.MEDIA_NEW_UPLOADS_ENABLED === 'true'
                    && env.MEDIA_PROVIDER_MUTATIONS_ENABLED === 'true'
                    && Boolean(env.STREAM_CONTROL)
                    && uploadAdmissionConfigured(env)
                    && validPlaybackConfig(env),
                controlPlaneReady: env.MEDIA_BRIDGE_ENABLED === 'true'
                    && Boolean(env.STREAM_CONTROL)
                    && validWebhookConfig(env)
                    && uploadAdmissionConfigured(env)
                    && validAdmissionReopenConfig(env),
                playbackReady: env.MEDIA_BRIDGE_ENABLED === 'true'
                    && env.MEDIA_PLAYBACK_ISSUANCE_ENABLED === 'true'
                    && Boolean(env.STREAM_CONTROL)
                    && validPlaybackConfig(env),
                playbackV2Ready: false,
                playbackShadowV2Ready: false,
                directStreamEventsReady: directStreamEventsReady(env),
                webhookQueueReady: env.MEDIA_BRIDGE_ENABLED === 'true'
                    && env.MEDIA_WEBHOOK_QUEUE_ENABLED === 'true'
                    && Boolean(env.MEDIA_EVENTS)
                    && validWebhookQueuePolicy(env)
                    && validWebhookConfig(env),
                uploadJobArchiveReady: validTerminalArchiveConfig(env),
                operatorOutboxArchiveReady: validOperatorArchiveConfig(env),
                publicBetaRateLimitReady: rateLimitedEnvironment(env) && Boolean(env.PUBLIC_BETA_RATE_LIMITER),
                mediaProvider: { kind: streamEnabled(env) ? 'stream' : null },
                // Never true with the flag off: empty STREAM_* values then mean "not configured".
                streamConfigured: streamEnabled(env) && validStreamConfig(env),
                ...(streamEnabled(env) ? { stream: await streamHealthBlock(env) } : {}),
            }), request, env);
        }

        if (request.method === 'POST'
            && RATE_LIMIT_ROUTES.has(url.pathname)
            && rateLimitedEnvironment(env)) {
            const limited = await rateLimitResponse(request, env, url.pathname);
            if (limited) return limited;
        }

        if (request.method === 'OPTIONS'
            && ['/v1/payments/assets', '/v1/payments/quote', '/v1/payments/status']
                .includes(url.pathname)) {
            return paymentOptions(request, env);
        }
        if (request.method === 'GET' && url.pathname === '/v1/payments/assets') {
            return paymentAssets(request, env);
        }
        if (request.method === 'POST' && url.pathname === '/v1/payments/quote') {
            return paymentQuote(request, env);
        }
        if (request.method === 'GET' && url.pathname === '/v1/payments/status') {
            return paymentStatus(request, env);
        }

        const coverRoute = publicationCoverRoute(url.pathname);
        if (request.method === 'GET' && coverRoute) {
            if (env.MEDIA_BRIDGE_ENABLED !== 'true') {
                return json({ error: 'control_plane_disabled' }, 503);
            }
            if (!validPlaybackConfig(env)) {
                return json({ error: 'runtime_not_configured' }, 503);
            }
            return publicationCover(request, env, coverRoute.jobId, coverRoute.generation);
        }

        if (request.method === 'OPTIONS' && RATE_LIMIT_ROUTES.has(url.pathname)) {
            const origin = request.headers.get('Origin') || '';
            if (!allowedOrigins(env).has(origin)) return json({ error: 'origin_denied' }, 403);
            return withCors(new Response(null, { status: 204 }), origin);
        }

        if (request.method === 'POST' && url.pathname === '/v1/stream-webhooks') {
            if (env.MEDIA_BRIDGE_ENABLED !== 'true') {
                return json({ error: 'control_plane_disabled' }, 503);
            }
            if (!env.STREAM_CONTROL || !validStreamWebhookConfig(env)) {
                return json({ error: 'runtime_not_configured' }, 503);
            }
            return forwardProviderWebhook(request, env, 'stream');
        }

        if (request.method === 'POST' && url.pathname === '/v1/operations/admission-reopen') {
            if (env.MEDIA_BRIDGE_ENABLED !== 'true') {
                return json({ error: 'control_plane_disabled' }, 503);
            }
            if (!env.STREAM_CONTROL || !validAdmissionReopenConfig(env)) {
                return json({ error: 'runtime_not_configured' }, 503);
            }
            return forwardAdmissionReopen(request, env);
        }

        if (request.method === 'POST' && url.pathname === '/v1/operations/archive-voided-watch'
            && env.VIDEO_ENVIRONMENT === 'v2-testnet' && env.NEAR_NETWORK === 'testnet'
            && env.MEDIA_BRIDGE_ENABLED === 'false' && env.MEDIA_ARCHIVE_VOIDED_WATCH === 'true') {
            return forwardVoidedWatchArchive(request, env);
        }

        if (request.method === 'GET' && url.pathname === '/v1/operations/queue-status' && !request.headers.has('Origin')
            && env.VIDEO_ENVIRONMENT === 'v2-testnet' && env.NEAR_NETWORK === 'testnet' && env.MEDIA_BRIDGE_ENABLED === 'false') {
            return closedQueueStatus(request, env);
        }

        if (request.method === 'GET' && url.pathname === '/v1/operations/admission-status') {
            if (env.MEDIA_BRIDGE_ENABLED !== 'true') {
                return json({ error: 'control_plane_disabled' }, 503);
            }
            if (!env.STREAM_CONTROL || !validAdmissionReopenConfig(env)) {
                return json({ error: 'runtime_not_configured' }, 503);
            }
            return forwardAdmissionStatus(request, env);
        }

        if (request.method === 'GET' && url.pathname === '/v1/operations/operator-outbox-status') {
            if (!env.STREAM_CONTROL || !validOperatorStatusConfig(env)) {
                return json({ error: 'runtime_not_configured' }, 503);
            }
            return forwardOperatorOutboxStatus(request, env);
        }

        if (request.method === 'POST'
            && url.pathname === '/v1/operations/operator-outbox-archive-scan') {
            if (!env.STREAM_CONTROL
                || !validOperatorStatusConfig(env)
                || !validOperatorArchiveConfig(env)) {
                return json({ error: 'runtime_not_configured' }, 503);
            }
            return forwardOperatorOutboxArchiveScan(request, env);
        }

        if (request.method === 'POST' && url.pathname === '/v1/upload-preflight') {
            const origin = request.headers.get('Origin') || '';
            const corsOrigin = allowedOrigins(env).has(origin) ? origin : '';
            if (!PUBLIC_CONTROL_REQUESTS_IMPLEMENTED || env.MEDIA_BRIDGE_ENABLED !== 'true') {
                return withCors(json({ error: 'control_plane_disabled' }, 503), corsOrigin);
            }
            if (!streamEnabled(env) || !env.STREAM_CONTROL || !uploadAdmissionConfigured(env)) {
                return withCors(json({ error: 'runtime_not_configured' }, 503), corsOrigin);
            }
            return forwardUploadPreflight(request, env);
        }

        if (request.method === 'POST' && url.pathname === '/v1/upload-intents') {
            const origin = request.headers.get('Origin') || '';
            const corsOrigin = allowedOrigins(env).has(origin) ? origin : '';
            if (!PUBLIC_CONTROL_REQUESTS_IMPLEMENTED || env.MEDIA_BRIDGE_ENABLED !== 'true') {
                return withCors(json({ error: 'control_plane_disabled' }, 503), corsOrigin);
            }
            if (!env.STREAM_CONTROL || !validWebhookConfig(env) || !uploadAdmissionConfigured(env)) {
                return withCors(json({ error: 'runtime_not_configured' }, 503), corsOrigin);
            }
            return forwardUploadIntent(request, env);
        }

        if (request.method === 'POST' && ['/v1/upload-heartbeats', '/v1/upload-cancellations'].includes(url.pathname)) {
            const origin = request.headers.get('Origin') || '';
            const corsOrigin = allowedOrigins(env).has(origin) ? origin : '';
            if (!PUBLIC_CONTROL_REQUESTS_IMPLEMENTED || env.MEDIA_BRIDGE_ENABLED !== 'true') {
                return withCors(json({ error: 'control_plane_disabled' }, 503), corsOrigin);
            }
            if (!streamEnabled(env) || !env.STREAM_CONTROL || !validAdmissionConfig(env)) {
                return withCors(json({ error: 'runtime_not_configured' }, 503), corsOrigin);
            }
            return forwardUploadHeartbeat(request, env);
        }

        const studioPlayback = url.pathname === '/v3/studio-playback-tokens';
        if (request.method === 'POST' && (url.pathname === '/v3/playback-tokens' || studioPlayback)) {
            const origin = request.headers.get('Origin') || '';
            const corsOrigin = allowedOrigins(env).has(origin) ? origin : '';
            if (!PUBLIC_CONTROL_REQUESTS_IMPLEMENTED
                || env.MEDIA_BRIDGE_ENABLED !== 'true'
                || env.MEDIA_PLAYBACK_ISSUANCE_ENABLED !== 'true'
                || env.MEDIA_PLAYBACK_V3_ENABLED !== 'true'
                || !isMarketV2(env)) {
                return withCors(json({ error: 'control_plane_disabled' }, 503), corsOrigin);
            }
            if (!validPlaybackConfig(env)) {
                return withCors(json({ error: 'runtime_not_configured' }, 503), corsOrigin);
            }
            const issue = studioPlayback ? issueStudioPlaybackToken : issueTicketPlaybackToken;
            return withCors(await issue(request, env), corsOrigin);
        }

        return json({ error: 'not_found', endpoints: ['/__health'] }, 404);
    },
};

export default {
    async fetch(request: Request, env: Env, context?: ExecutionContext): Promise<Response> {
        const startedAtMs = Date.now();
        const coldStart = request.cf ? edgeColdStartPending : false;
        if (request.cf) edgeColdStartPending = false;
        let status = 500;
        try {
            const response = await bridgeWorker.fetch(request, env, context);
            status = response.status;
            return response;
        } finally {
            if (request.cf) {
                console.info(formatLog('edge_request_completed', {
                    requestId: request.headers.get('CF-Ray') || crypto.randomUUID(),
                    environment: env.NEAR_NETWORK || 'unknown',
                    releaseVersion: env.CF_VERSION_METADATA.id,
                    route: new URL(request.url).pathname,
                    method: request.method,
                    httpCode: status,
                    latencyMs: Date.now() - startedAtMs,
                    coldStart,
                }));
            }
        }
    },

    async scheduled(_controller: ScheduledController, env: Env, context: ExecutionContext): Promise<void> {
        if (!isMarketV2(env)) return;
        context.waitUntil(runScheduledRelease(env).then(() => undefined, (error) => {
            console.error(formatLog('market_v2_release_failed', { code: safeErrorCode(error) }));
        }));
        if (streamEnabled(env)) {
            context.waitUntil(logStreamStorageHeadroom(env).then(() => undefined, (error) => {
                console.error(formatLog('stream_storage_headroom_failed', { code: safeErrorCode(error) }));
            }));
        }
    },

    async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
        if (batch.queue === DIRECT_STREAM_QUEUE || requiresDirectStreamEvents(env)) {
            return consumeDirectStreamEvents(batch, env);
        }
        const deliver = async (message: Message<unknown>) => {
            if (!streamEnabled(env) || env.MEDIA_WEBHOOK_QUEUE_ENABLED !== 'true'
                || !env.STREAM_CONTROL
                || !validWebhookQueuePolicy(env)) {
                message.retry();
                return;
            }
            let input: StreamWebhookQueueMessage;
            let rawBody: Uint8Array;
            try {
                input = parseStreamWebhookQueueMessage(message.body);
                if (input.network !== env.NEAR_NETWORK
                    || input.contract_id !== env.MARKET_CONTRACT_ID) {
                    throw new Error('deployment_binding_mismatch');
                }
                rawBody = base64Decode(input.raw_body_base64);
                if (rawBody.byteLength > MAX_CONTROL_BODY_BYTES) {
                    throw new Error('control_body_too_large');
                }
            } catch (error) {
                console.error(formatLog('webhook_queue_message_rejected', {
                    code: safeErrorCode(error),
                }));
                message.ack();
                return;
            }
            const deliveryStartedAtMs = Date.now();
            const deliveryStarted = performance.now();
            const queueLagMs = Math.max(0, deliveryStartedAtMs - Number(input.enqueued_at_ms));
            try {
                const object = env.STREAM_CONTROL.get(env.STREAM_CONTROL.idFromName(jobObjectName(
                    input.network,
                    input.contract_id,
                    input.job_id,
                    input.generation,
                )));
                const response = await object.fetch(new Request(
                    'https://object' + INTERNAL_WEBHOOK_PATH,
                    {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            ...(input.provider ? { [MEDIA_PROVIDER_HEADER]: input.provider } : {}),
                            ...(input.signed_time_ms ? { [MEDIA_WEBHOOK_TIME_HEADER]: input.signed_time_ms } : {}),
                        },
                        body: rawBody,
                    },
                ));
                const outcome = response.ok ? 'ACK' : 'RETRY';
                if (response.ok) message.ack();
                else message.retry();
                console.info(formatLog('webhook_queue_delivery_completed', {
                    outcome,
                    queueLagMs,
                    processingMs: Math.max(0, performance.now() - deliveryStarted),
                }));
            } catch {
                message.retry();
                console.info(formatLog('webhook_queue_delivery_completed', {
                    outcome: 'RETRY',
                    queueLagMs,
                    processingMs: Math.max(0, performance.now() - deliveryStarted),
                }));
            }
        };
        const parallelism = 1;
        for (let offset = 0; offset < batch.messages.length; offset += parallelism) {
            await Promise.all(batch.messages.slice(offset, offset + parallelism).map(deliver));
        }
    },
};
