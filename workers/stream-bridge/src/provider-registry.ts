import type { MediaProvider, MediaProviderKind, ProviderIdentityExpectation } from './media-provider';
import { streamSupportsProfile } from './media-provider';
import { CloudflareStreamProvider } from './cloudflare-stream-provider';
import type { Env } from './env';
import type { JsonObject, JobRecord } from './types';
import { JOB_ID_PATTERN, PLAYBACK_MIN_TTL_SECONDS, STREAM_DEFAULT_STUCK_TIMEOUT_MS } from './constants';
import { sha256Hex } from './helpers';
import { streamEnabled, streamMaxDurationSeconds, streamStuckTimeoutMs, validStreamConfig } from './config';

const WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;
const STREAM_MIN_READY_PENDING_MS = 60 * 60 * 1000;

export function streamProvider(env: Env): CloudflareStreamProvider {
    return new CloudflareStreamProvider({
        accountId: env.STREAM_ACCOUNT_ID,
        directEvents: env.DIRECT_STREAM_EVENTS_ENABLED === 'true',
        apiToken: env.STREAM_API_TOKEN,
        customerCode: env.STREAM_CUSTOMER_CODE,
        signingKeyId: env.STREAM_SIGNING_KEY_ID,
        signingKey: env.STREAM_SIGNING_KEY_PEM,
        webhookSecrets: [env.STREAM_WEBHOOK_SECRET, env.STREAM_WEBHOOK_SECRET_PREVIOUS],
        webhookToleranceMs: WEBHOOK_TOLERANCE_MS,
        maxDurationSeconds: streamMaxDurationSeconds(env) ?? undefined,
        // A ready webhook may precede the ladder by a long transcode: never shorter than 60 minutes.
        readyPendingWindowMs: Math.max(streamStuckTimeoutMs(env) ?? STREAM_DEFAULT_STUCK_TIMEOUT_MS, STREAM_MIN_READY_PENDING_MS),
        verificationTokenTtlSeconds: PLAYBACK_MIN_TTL_SECONDS,
        sha256: sha256Hex,
        isValidJobId: (jobId) => JOB_ID_PATTERN.test(jobId),
        readyVerificationEnabled: validStreamConfig(env),
    });
}

export function mediaProvider(
    env: Env,
    selector: { provider?: MediaProviderKind } | string | null | undefined,
): MediaProvider {
    const stream = selector && typeof selector === 'object'
        ? selector.provider === 'stream' : streamSupportsProfile(selector);
    if (!stream || !streamEnabled(env)) throw new Error('unsupported_profile');
    return streamProvider(env);
}

export function jobProviderKind(job: Pick<JobRecord, 'provider'>): MediaProviderKind {
    if (job.provider !== 'stream') throw new Error('unsupported_profile');
    return job.provider;
}

export function uploadProfileAccepted(env: Env, hash: unknown): boolean {
    return streamEnabled(env) && streamSupportsProfile(hash);
}

export function supportedMediaProfile(hash: unknown): hash is string {
    return streamSupportsProfile(hash);
}

export function providerIdentity(
    job: JobRecord,
    assetId: string,
    apiTokenName: string | null | undefined,
): ProviderIdentityExpectation {
    return {
        jobId: job.jobId,
        generation: job.generation,
        assetId,
        playbackId: job.playbackId,
        projectId: job.projectId,
        apiTokenName,
    };
}

export function publicationProfileHash(publication: unknown): string | undefined {
    return publication && typeof publication === 'object'
        && typeof (publication as JsonObject).profile_config_sha256 === 'string'
        ? (publication as JsonObject).profile_config_sha256 as string
        : undefined;
}
