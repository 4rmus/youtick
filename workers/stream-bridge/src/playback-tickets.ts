import { MEDIA_WIRE } from '../../../protocol/paid-media-v1/compatibility';
import { canonicalPlaybackV3Message, decideTicketPlayback, parsePlaybackV3Body } from './playback-v3';
import { streamSupportsProfile, type ProviderPlayback } from './media-provider';
import { base58Decode } from './base58';
import type { Env } from './env';
import { PLAYBACK_V2_TTL_SECONDS, PROVIDER_POLICY_CACHE_MS } from './constants';
import {
    formatLog,
    base64Decode,
    sha256Hex,
    readJsonObject,
    requireObject,
    allowedOrigins,
    errorStatus,
    safeErrorCode,
    json,
} from './helpers';
import { nearPlaybackView, TemporaryPlaybackReadError } from './near-rpc';
import { mediaProvider, publicationProfileHash } from './provider-registry';
import { forwardMarkWatched } from './operator-outbox';
// Retry only the final reads. A new final block requires a new ticket check too.
async function playbackViews(env: Env, ticketId: string, remaining = 4): Promise<{
    ticket: Record<string, unknown>;
    publication: unknown;
}> {
    try {
        remaining--;
        const view = await nearPlaybackView(env, env.MARKET_CONTRACT_ID!, 'get_ticket', { ticket_id: ticketId });
        if (view.value === null) throw new Error('playback_denied');
        const ticket = requireObject(view.value, 'playback_authorization_unavailable');
        if (ticket.status === 'voided' || ticket.status === 'refunded') throw new Error('playback_denied');
        remaining--;
        const publication = await nearPlaybackView(
            env, env.MARKET_CONTRACT_ID!, 'get_publication', { publication_id: ticket.publication_id }, view.blockHash,
        );
        return { ticket, publication: publication.value };
    } catch (error) {
        // Keep room for a fresh ticket and its pinned publication within the four-read budget.
        if (!(error instanceof TemporaryPlaybackReadError) || remaining < 2) throw error;
        const delay = Math.max(error.delayMs, remaining === 3 ? 300 : 1_000);
        if (delay > 3_000) throw error;
        await new Promise(resolve => setTimeout(resolve, delay));
        return playbackViews(env, ticketId, remaining);
    }
}

// The device key signs the request. Final ticket and publication views authorize playback.
// First play confirms mark_watched before token issuance and moves no funds.
export async function issueTicketPlaybackToken(request: Request, env: Env): Promise<Response> {
    const startedAtMs = performance.now();
    try {
        const input = parsePlaybackV3Body(await readJsonObject(request), {
            network: env.NEAR_NETWORK!,
            contractId: env.MARKET_CONTRACT_ID!,
            origins: allowedOrigins(env),
            nowMs: Date.now(),
        });
        await verifyEd25519Signature(
            input.request.session_public_key,
            input.signature,
            canonicalPlaybackV3Message(input.request),
        );
        const { ticket, publication } = await playbackViews(env, input.request.ticket_id);
        if (Number(input.request.expires_at_ms) <= Date.now()) throw new Error('control_request_expired');
        if ((publication as { availability?: unknown } | null)?.availability === 'TAKEDOWN') {
            console.warn(formatLog('takedown_playback_token_attempted', { protocol: 'MARKET_V2' }));
        }
        let decision = decideTicketPlayback(ticket, publication, input.request, Date.now());
        const profileConfigSha256 = publicationProfileHash(publication);
        if (!streamSupportsProfile(profileConfigSha256)
            || (publication as Record<string, unknown>).profile_id !== 'paid-media-v1') {
            throw new Error('playback_denied');
        }
        let markWatchedRequired = false;
        if (decision.kind === 'watch') {
            markWatchedRequired = true;
            const response = await forwardMarkWatched(env, input.request.ticket_id, Number.isSafeInteger(ticket.device_epoch) ? {
                digest: await sha256Hex(canonicalPlaybackV3Message(input.request)),
                epoch: Number(ticket.device_epoch),
                expiresAtMs: Math.min(decision.deviceExpiresAtMs, Number(input.request.expires_at_ms)),
            } : undefined);
            if (response.status !== 200) {
                // Only a refusal is reported as such; operator internals stay private.
                const failure = await response.json().catch(() => ({})) as { error?: unknown };
                throw new Error(failure.error === 'playback_denied' ? 'playback_denied' : 'playback_pending');
            }
        }
        const providerCacheKey = await playbackCacheKey(
            env,
            'provider-policy',
            `stream:${decision.playbackId}`,
        );
        const providerCacheHit = Boolean(playbackCacheGet(providerCacheKey));
        if (!providerCacheHit) {
            await verifyStatelessProviderPolicy(env, decision.playbackId, profileConfigSha256);
            playbackCachePut(providerCacheKey, true, Date.now() + PROVIDER_POLICY_CACHE_MS);
        }
        // A refund, device removal or takedown can finalize while the operator or Stream responds.
        if (markWatchedRequired || !providerCacheHit) {
            const latest = await playbackViews(env, input.request.ticket_id);
            const current = decideTicketPlayback(latest.ticket, latest.publication, input.request, Date.now());
            if (latest.ticket.publication_id !== ticket.publication_id || current.playbackId !== decision.playbackId
                || publicationProfileHash(latest.publication) !== profileConfigSha256
                || (latest.publication as Record<string, unknown>).profile_id !== 'paid-media-v1') throw new Error('playback_denied');
            if (current.kind === 'watch') throw new Error('playback_pending');
            decision = current;
        }
        const nowMs = Date.now();
        if (Number(input.request.expires_at_ms) <= nowMs) throw new Error('control_request_expired');
        const deviceRemainingSeconds = Math.floor((decision.deviceExpiresAtMs - nowMs) / 1000);
        if (deviceRemainingSeconds < 1) throw new Error('playback_denied');
        const ttlSeconds = Math.min(PLAYBACK_V2_TTL_SECONDS, deviceRemainingSeconds);
        const issuedAtSeconds = Math.floor(nowMs / 1000);
        const response = await signStreamPlayback(env, decision.playbackId, profileConfigSha256, ttlSeconds, issuedAtSeconds);
        console.info(formatLog('ticket_playback_authorization_completed', {
            markWatched: markWatchedRequired,
            providerCacheHit,
            latencyMs: Math.max(0, performance.now() - startedAtMs),
        }));
        return response;
    } catch (error) {
        const code = safeErrorCode(error);
        const httpCode = errorStatus(code);
        console.error(formatLog('ticket_playback_request_failed', {
            code, httpCode, latencyMs: Math.max(0, performance.now() - startedAtMs),
        }));
        return json({ error: code }, httpCode);
    }
}

export async function signStreamPlayback(env: Env, playbackId: string, profile: string | undefined, ttl: number, issuedAt: number) {
    const signed = await mediaProvider(env, profile).signPlayback(playbackId, ttl, issuedAt);
    return json({
        schema: MEDIA_WIRE.playbackToken,
        playback_id: playbackId,
        token: signed.token,
        expires_at_ms: String(signed.expiresAtSeconds * 1000),
        hls_url: signed.hlsUrl,
        provider: 'cloudflare-stream',
    });
}

const PLAYBACK_CACHE_MAX_RECORDS = 1024;
const playbackAuthorizationCache = new Map<string, { value: unknown; expiresAtMs: number }>();

async function verifyEd25519Signature(
    publicKey: string,
    encodedSignature: string,
    message: string,
): Promise<void> {
    let signature: Uint8Array;
    let publicKeyBytes: Uint8Array;
    try {
        signature = base64Decode(encodedSignature);
        publicKeyBytes = base58Decode(publicKey);
    } catch {
        throw new Error('playback_denied');
    }
    if (signature.length !== 64 || publicKeyBytes.length !== 32) throw new Error('playback_denied');
    const key = await crypto.subtle.importKey('raw', publicKeyBytes, 'Ed25519', false, ['verify']);
    if (!await crypto.subtle.verify(
        'Ed25519',
        key,
        signature,
        new TextEncoder().encode(message),
    )) {
        throw new Error('playback_denied');
    }
}

export async function verifyStatelessProviderPolicy(
    env: Env,
    playbackId: string,
    profileConfigSha256: string | undefined,
): Promise<void> {
    const provider = mediaProvider(env, profileConfigSha256);
    let playback: ProviderPlayback | undefined;
    // One more read after an outage answer: a cold isolate has no policy cache, and a single slow
    // provider read (M4, 2026-10-28: Stream API timed out at 5 s) would otherwise stop a renewal.
    for (let attempt = 0; !playback; attempt += 1) {
        try {
            playback = await provider.readPlayback(playbackId);
        } catch (error) {
            if (safeErrorCode(error) !== 'provider_unavailable') throw new Error('playback_denied');
            if (attempt >= 1) throw error;
        }
    }
    if (playback.kind !== 'vod' || playback.policy !== 'jwt') throw new Error('playback_denied');
}

async function playbackCacheKey(env: Env, kind: string, value: string): Promise<string> {
    return `${env.CF_VERSION_METADATA.id}:${kind}:${await sha256Hex(value)}`;
}

function playbackCacheGet<T>(key: string): T | undefined {
    const entry = playbackAuthorizationCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAtMs <= Date.now()) {
        playbackAuthorizationCache.delete(key);
        return undefined;
    }
    playbackAuthorizationCache.delete(key);
    playbackAuthorizationCache.set(key, entry);
    return entry.value as T;
}

function playbackCachePut(key: string, value: unknown, expiresAtMs: number): void {
    if (expiresAtMs <= Date.now()) return;
    playbackAuthorizationCache.delete(key);
    while (playbackAuthorizationCache.size >= PLAYBACK_CACHE_MAX_RECORDS) {
        const oldest = playbackAuthorizationCache.keys().next().value as string | undefined;
        if (!oldest) break;
        playbackAuthorizationCache.delete(oldest);
    }
    playbackAuthorizationCache.set(key, { value, expiresAtMs });
}
