import { baseDecode, baseEncode } from 'near-api-js';
import { isStreamPublication, STREAM_PROFILE } from '../../../protocol/paid-media-v1/stream';
import { studioPlaybackMessage, studioSignature, type StudioPlayback } from '../../../protocol/youtick-market-v2/direct-studio';
import { IDENTIFIER_PATTERN, PLAYBACK_V2_TTL_SECONDS } from './constants';
import type { Env } from './env';
import { allowedOrigins, errorStatus, json, readJsonObject, requireExactKeys, requireObject, safeErrorCode } from './helpers';
import { nearPlaybackView, rpcReadBudget } from './near-rpc';
import { signStreamPlayback, verifyStatelessProviderPolicy } from './playback-tickets';

const denied = 'playback_denied';

function parse(body: Record<string, unknown>): StudioPlayback {
    requireExactKeys(body, ['creator', 'creator_public_key', 'publication', 'generation', 'nonce', 'expires_at_ms', 'signature'],
        'invalid_playback_v3_request');
    const { creator, publication, generation, nonce, expires_at_ms } = body;
    const now = Date.now();
    if (typeof creator !== 'string' || !/^[a-f0-9]{64}$/.test(creator)
        || typeof publication !== 'string' || !IDENTIFIER_PATTERN.test(publication)
        || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1
        || typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)
        || typeof expires_at_ms !== 'number' || !Number.isSafeInteger(expires_at_ms)
        || expires_at_ms <= now || expires_at_ms > now + 120_000) throw new Error(denied);
    return { creator, publication, generation, nonce, expires_at_ms };
}

// Only the active Direct Studio signer may watch its own work. No ticket lookup, operator or sale.
export async function issueStudioPlaybackToken(request: Request, env: Env): Promise<Response> {
    const market = env.MARKET_CONTRACT_ID;
    // The loopback sandbox has no deployment environment. Hosted configs also pass validPlaybackConfig.
    const bridge = new URL(request.url).origin;
    const local = env.VIDEO_ENVIRONMENT === undefined && bridge === 'https://bridge.invalid'
        && env.ALLOWED_ORIGINS === 'http://localhost:3000';
    if (env.DIRECT_LOGIN_ENABLED !== 'true' || env.NEAR_NETWORK !== 'testnet' || !market?.endsWith('.testnet')
        || (!local && env.VIDEO_ENVIRONMENT !== 'v2-testnet') || !env.STREAM_CONTROL) {
        return json({ error: 'control_plane_disabled' }, 503);
    }
    const origin = request.headers.get('Origin') || '';
    if (!allowedOrigins(env).has(origin)) return json({ error: 'origin_denied' }, 403);
    try {
        const body = await readJsonObject(request);
        const input = parse(body);
        const message = studioPlaybackMessage(env.NEAR_NETWORK, market, bridge, origin, input);
        if (!await studioSignature({ publicKey: body.creator_public_key, signature: body.signature, message,
            decode: baseDecode, encode: baseEncode })) throw new Error(denied);

        const read = rpcReadBudget();
        const view = (method: string, args: Record<string, unknown>, block?: string) =>
            read(() => nearPlaybackView(env, market, method, args, block));
        const authorize = async () => {
            const signer = await view('resolve_studio_creator', { creator_public_key: body.creator_public_key });
            if (signer.value !== input.creator) throw new Error(denied);
            const result = await view('get_publication', { publication_id: input.publication }, signer.blockHash);
            const work = requireObject(result.value, denied);
            if (work.publication_id !== input.publication || work.generation !== input.generation
                || work.creator_id !== input.creator || !isStreamPublication(work)
                || (work.availability !== 'ACTIVE' && work.availability !== 'SALES_SUSPENDED')
                || typeof work.playback_id !== 'string' || !/^[a-f0-9]{32}$/.test(work.playback_id)) throw new Error(denied);
            return { playbackId: work.playback_id, block: signer.blockHash };
        };

        const first = await authorize();
        const control = env.STREAM_CONTROL;
        const used = await control.get(control.idFromName('studio-playback:' + market + ':' + input.creator)).fetch(
            new Request('https://object/internal/studio-playback-nonce', { method: 'POST',
                body: JSON.stringify({ salt: input.nonce, expiresAtMs: input.expires_at_ms }) }));
        if (used.status !== 200) throw new Error(denied);
        await verifyStatelessProviderPolicy(env, first.playbackId, STREAM_PROFILE.profile_config_sha256);

        // Never carry an authorization across a slow provider response or a renewal.
        const latest = await authorize();
        if (latest.playbackId !== first.playbackId) throw new Error(denied);
        const direct = await view('is_direct_studio_job', { job_id: input.publication }, latest.block);
        const governance = await view('get_governance_state', {}, latest.block);
        if (direct.value !== true || requireObject(governance.value, denied).bridge_frozen !== false) throw new Error(denied);
        const now = Date.now();
        if (input.expires_at_ms <= now) throw new Error(denied);
        return await signStreamPlayback(env, latest.playbackId, STREAM_PROFILE.profile_config_sha256,
            PLAYBACK_V2_TTL_SECONDS, Math.floor(now / 1000));
    } catch (error) {
        const code = safeErrorCode(error);
        return json({ error: code }, errorStatus(code));
    }
}
