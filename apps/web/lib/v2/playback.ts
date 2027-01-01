import { MEDIA_WIRE } from '../../../../protocol/paid-media-v1/compatibility';
// `/v3/playback-tokens`: a device-signed request per token. The Bridge records the first watch
// (`mark_watched`) before the first token, so `playback_pending` is retried briefly.
// A Stream answer (`provider: 'cloudflare-stream'`) carries the token in the HLS URL path; that URL
// must be exactly the one the configured customer code and the answered token give.
import { STREAM_CUSTOMER_CODE_PATTERN, V2_MEDIA_CONFIG } from '../constants';
import { buildPlaybackV3Body, MAX_PLAYBACK_REQUEST_TTL_MS, playbackDeviceNonce } from '../ticket-keys/messages';
import { studioPlaybackMessage } from '../../../../protocol/youtick-market-v2/direct-studio';
import type { StudioKey } from './direct-studio';
import type { DeviceKey } from './device-key';
import { expectedStreamHlsUrl, STREAM_TOKEN_PATTERN } from './stream-playback';

export interface PlaybackV3Token {
    playbackId: string;
    token: string;
    hlsUrl: string;
    expiresAtMs: number;
    provider: 'cloudflare-stream';
}

function validStreamAnswer(value: Record<string, unknown>, customerCode: string): boolean {
    return STREAM_CUSTOMER_CODE_PATTERN.test(customerCode)
        && typeof value.token === 'string' && STREAM_TOKEN_PATTERN.test(value.token)
        && value.hls_url === expectedStreamHlsUrl(customerCode, value.token);
}

export class PlaybackV3Error extends Error {
    constructor(code: string, readonly status: number) {
        super(code);
    }
}

/** No answer, or a Bridge or provider outage (5xx): the same request may succeed a moment later. */
export function isTransientPlaybackError(error: unknown): boolean {
    return error instanceof PlaybackV3Error && (error.status === 0 || error.status >= 500);
}

export type PlaybackSource =
    | { studio?: never; ticketId: string; device: DeviceKey }
    | { studio: StudioKey; publication: string; generation: number };

export async function requestPlaybackV3Token(input: PlaybackSource & {
    bridgeUrl: string;
    network: string;
    contractId: string;
    origin: string;
    signal?: AbortSignal;
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    phase?: 'start' | 'renewal';
    pendingRetries?: number;
    /** Public delivery code a Stream answer's host must use; defaults to the build's value. */
    streamCustomerCode?: string;
}): Promise<PlaybackV3Token> {
    const fetcher = input.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    const now = input.now ?? (() => Date.now());
    let pendingRetries = input.pendingRetries ?? 10;
    // Renewals already back off. At startup allow one fresh signed check after an unavailable final read.
    let retryAuthorization = input.phase !== 'renewal';
    for (;;) {
        input.signal?.throwIfAborted();
        const nowMs = now();
        let body;
        if (input.studio) {
            const preview = {
                creator: input.studio.creatorId, publication: input.publication, generation: input.generation,
                nonce: playbackDeviceNonce(), expires_at_ms: nowMs + 90_000,
            };
            const message = studioPlaybackMessage(input.network, input.contractId, input.bridgeUrl, input.origin, preview);
            body = { ...preview, creator_public_key: input.studio.publicKey, signature: await input.studio.sign(message) };
        } else {
            body = await buildPlaybackV3Body({
                network: input.network, contract_id: input.contractId, ticket_id: input.ticketId,
                session_public_key: input.device.sessionPublicKey, origin: input.origin, device_nonce: playbackDeviceNonce(),
                expires_at_ms: String(nowMs + MAX_PLAYBACK_REQUEST_TTL_MS - 30_000),
            }, input.device.sign, nowMs);
        }
        input.signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(30_000);
        let response: Response;
        try {
            const path = input.studio ? '/v3/studio-playback-tokens' : '/v3/playback-tokens';
            response = await fetcher(input.bridgeUrl + path, {
                method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error',
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
                signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
            });
        } catch {
            input.signal?.throwIfAborted();
            throw new PlaybackV3Error('playback_unavailable', 0);
        }
        const value = await response.json().catch(() => ({})) as Record<string, unknown>;
        if (response.ok) {
            if (value.schema !== MEDIA_WIRE.playbackToken || typeof value.playback_id !== 'string'
                || typeof value.token !== 'string' || typeof value.hls_url !== 'string'
                || typeof value.expires_at_ms !== 'string' || !/^[1-9][0-9]{0,15}$/.test(value.expires_at_ms)) {
                throw new PlaybackV3Error('playback_unavailable', response.status);
            }
            const access = { playbackId: value.playback_id, token: value.token, hlsUrl: value.hls_url, expiresAtMs: Number(value.expires_at_ms) };
            if (value.provider !== 'cloudflare-stream'
                || !validStreamAnswer(value, input.streamCustomerCode ?? V2_MEDIA_CONFIG.streamCustomerCode)) {
                throw new PlaybackV3Error('playback_unavailable', response.status);
            }
            return { ...access, provider: 'cloudflare-stream' };
        }
        const code = typeof value.error === 'string' && /^[a-z_]{1,64}$/.test(value.error) ? value.error : 'playback_unavailable';
        if (response.status === 503 && code === 'playback_authorization_unavailable' && retryAuthorization) {
            retryAuthorization = false;
        } else if (!input.studio && response.status === 503 && code === 'playback_pending' && pendingRetries > 0) {
            pendingRetries--;
        } else {
            throw new PlaybackV3Error(code, response.status);
        }
        await sleep(2_000);
    }
}
