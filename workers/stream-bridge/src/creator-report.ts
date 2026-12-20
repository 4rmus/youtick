import { baseEncode } from 'near-api-js';
import { reportNonce } from '../../../protocol/youtick-market-v2/creator-report';
import { derivedFastAuthKey, FAST_AUTH_PROVIDERS } from '../../../protocol/youtick-market-v2/fast-auth';
import { readCreatorReport } from '../../../read-model/creator-report';
import { createJwtVerifier, type VerifiedIdentity } from '../../relayer/src/jwt';
import type { Env } from './env';
import { allowedOrigins, isHttpsUrl, json, readJsonObject, requireExactKeys, requireObject, withCors } from './helpers';
import { nearPlaybackView, nearRpcRaw } from './near-rpc';
import { rateLimitResponse } from './request-limits';

let verifier: { clientId: string; verify: ReturnType<typeof createJwtVerifier> } | undefined;

export async function creatorReport(request: Request, env: Env, verify?: (token: unknown) => Promise<VerifiedIdentity>) {
    const origin = request.headers.get('Origin') || '';
    if (!allowedOrigins(env).has(origin)) return json({ error: 'origin_denied' }, 403);
    const fail = (status: number) => withCors(json({ error: 'report_unavailable' }, status), origin);
    const market = env.MARKET_CONTRACT_ID;
    const provider = FAST_AUTH_PROVIDERS.testnet;
    const clientId = env.NEAR_AUTH_CLIENT_ID;
    if (env.MEDIA_BRIDGE_ENABLED !== 'true' || env.MARKET_PROTOCOL !== 'v2' || env.VIDEO_ENVIRONMENT !== 'v2-testnet'
        || env.NEAR_NETWORK !== 'testnet' || !market?.endsWith('.testnet') || !provider || !clientId
        || !isHttpsUrl(env.NEAR_RPC_URL) || !env.MARKET_READ_MODEL) return fail(503);
    if (request.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }), origin);
    if (request.method !== 'POST') return fail(405);
    const limited = await rateLimitResponse(request, env, '/v2/creator-report');
    if (limited) return withCors(limited, origin);

    let body;
    try {
        body = await readJsonObject(request);
        requireExactKeys(body, ['creator', 'salt', 'issued', 'id_token'], 'invalid_request');
    } catch { return fail(400); }
    const { creator, salt, issued } = body;
    if (typeof creator !== 'string' || !/^[a-f0-9]{64}$/.test(creator) || typeof salt !== 'string' || !/^[a-f0-9]{32}$/.test(salt)
        || typeof issued !== 'number' || !Number.isSafeInteger(issued) || issued > Date.now() + 30_000 || Date.now() - issued > 330_000) return fail(400);
    try {
        if (verifier?.clientId !== clientId) verifier = { clientId, verify: createJwtVerifier({ issuer: provider.issuer, clientId }) };
        const identity = await (verify ?? verifier.verify)(body.id_token);
        if (identity.nonce !== await reportNonce(new URL(request.url).origin, market, creator, issued, salt)) return fail(401);
        const key = await derivedFastAuthKey(async (account, method, args) =>
            (await nearPlaybackView(env, account, method, args)).value, provider, identity.sub);
        const bytes = Uint8Array.from(creator.match(/../g)!, hex => parseInt(hex, 16));
        if (key !== 'ed25519:' + baseEncode(bytes)) return fail(403);

        const report = await readCreatorReport(env.MARKET_READ_MODEL, env.NEAR_NETWORK, market, creator);
        // D1's updated_at_ms is the ingestion time. Only the indexed block dates the figures.
        const block = await nearRpcRaw(env, 'block', { block_id: report.hash });
        const header = requireObject(requireObject(block.result, 'missing_block').header, 'missing_header');
        if (block.error || header.height !== report.height || header.hash !== report.hash
            || typeof header.timestamp_nanosec !== 'string' || !/^\d{16,20}$/.test(header.timestamp_nanosec)) return fail(503);
        const asOfMs = Number(BigInt(header.timestamp_nanosec) / 1_000_000n);
        if (asOfMs > Date.now() || asOfMs <= 0) return fail(503);
        return withCors(json({ market, creator, asOfMs, withdrawn: report.withdrawn, items: report.items }), origin);
    } catch (error) {
        return fail(error instanceof Error && error.message === 'invalid_token' ? 401 : 503);
    }
}
