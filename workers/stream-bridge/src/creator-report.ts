import { studioMessage, studioProof } from '../../../protocol/youtick-market-v2/direct-studio';
import directTarget from '../../../protocol/youtick-market-v2/direct-testnet.json';
import { baseDecode, baseEncode } from 'near-api-js';
import { reportNonce, type ScreeningStats } from '../../../protocol/youtick-market-v2/creator-report';
import { validCardBalances, validCardEarnings, type CardScreening } from '../../../protocol/youtick-market-v2/card-earnings';
import { derivedFastAuthKey, FAST_AUTH_PROVIDERS } from '../../../protocol/youtick-market-v2/fast-auth';
import { readCreatorReport } from '../../../read-model/creator-report';
import { createJwtVerifier, type VerifiedIdentity } from '../../relayer/src/jwt';
import type { Env } from './env';
import { allowedOrigins, formatLog, isHttpsUrl, json, readJsonObject, requireExactKeys, requireObject, withCors } from './helpers';
import { nearPlaybackView, nearRpcRaw, rpcReadBudget } from './near-rpc';
import { rateLimitResponse } from './request-limits';

let verifier: { clientId: string; verify: ReturnType<typeof createJwtVerifier> } | undefined;

async function addCardEarnings(items: ScreeningStats[], market: string, creator: string, env: Env) {
    const works = items.filter(item => item.cards > 0);
    const direct = env.DIRECT_LOGIN_ENABLED === 'true';
    // Never fall back to the old payment service on an unknown direct Market.
    if (direct !== (market === directTarget.market)) return;
    const token = direct ? env.DIRECT_CARD_EARNINGS_TOKEN : env.CARD_EARNINGS_TOKEN;
    if (!works.length || !token || token.length < 32) return;
    if (token === (direct ? env.CARD_EARNINGS_TOKEN : env.DIRECT_CARD_EARNINGS_TOKEN)) return;
    // Fixed testnet destination. Only aggregate amounts cross the service boundary.
    const origin = direct ? directTarget.paymentOrigin : 'https://pay-v2-testnet.youtick.net';
    let response;
    try {
        response = await fetch(origin + '/internal/card-earnings', {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ market, creator }),
        });
        if (!response.ok) throw new Error('unavailable');
        const data = await response.json<{ market: string; creator: string; items: CardScreening[]; balances?: unknown }>();
        if (data.market !== market || data.creator !== creator || !Array.isArray(data.items)
            || data.items.length !== works.length) throw new Error('invalid');
        const rows = new Map(data.items.map(row => [row.publication, row]));
        if (rows.size !== works.length || works.some(work => !rows.has(work.publication))) throw new Error('invalid');
        for (const work of works) {
            const row = rows.get(work.publication);
            if (!row || row.cards !== work.cards || row.cardVoids !== work.cardVoids || !validCardEarnings(row.earnings)) throw new Error('invalid');
            work.cardEarnings = row.earnings;
            if (data.balances !== undefined && row.verifiedCardEarnings !== undefined) work.verifiedCardEarnings = row.verifiedCardEarnings;
        }
        if (data.balances === undefined) return;
        if (!validCardBalances(data.balances, works)) throw new Error('invalid');
        return data.balances;
    } catch {
        for (const work of works) {
            delete work.verifiedCardEarnings;
            work.cardEarnings = response?.ok ? 'review' : 'pending';
        }
    }
}

export async function creatorReport(request: Request, env: Env, verify?: (token: unknown) => Promise<VerifiedIdentity>, context?: ExecutionContext) {
    const origin = request.headers.get('Origin') || '';
    if (!allowedOrigins(env).has(origin)) return json({ error: 'origin_denied' }, 403);
    let stage = 'configuration';
    const fail = (status: number) => {
        if (status === 503) console.warn(formatLog('creator_report_unavailable', { stage }));
        return withCors(json({ error: 'report_unavailable' }, status), origin);
    };
    const market = env.MARKET_CONTRACT_ID;
    const direct = env.DIRECT_LOGIN_ENABLED === 'true';
    const provider = FAST_AUTH_PROVIDERS.testnet;
    const clientId = env.NEAR_AUTH_CLIENT_ID;
    if (env.MEDIA_BRIDGE_ENABLED !== 'true' || env.MARKET_PROTOCOL !== 'v2' || env.VIDEO_ENVIRONMENT !== 'v2-testnet'
        || env.NEAR_NETWORK !== 'testnet' || !market?.endsWith('.testnet') || (direct ? !env.STREAM_CONTROL : !provider || !clientId)
        || !isHttpsUrl(env.NEAR_RPC_URL) || !env.MARKET_READ_MODEL) return fail(503);
    if (request.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }), origin);
    if (request.method !== 'POST') return fail(405);
    const limited = await rateLimitResponse(request, env, '/v2/creator-report');
    if (limited) return withCors(limited, origin);

    let body;
    try {
        body = await readJsonObject(request);
        requireExactKeys(body, direct ? ['creator', 'salt', 'issued', 'creator_public_key', 'signature'] : ['creator', 'salt', 'issued', 'id_token'], 'invalid_request');
    } catch { return fail(400); }
    const { creator, salt, issued } = body;
    if (typeof creator !== 'string' || !/^[a-f0-9]{64}$/.test(creator) || typeof salt !== 'string' || !/^[a-f0-9]{32}$/.test(salt)
        || typeof issued !== 'number' || !Number.isSafeInteger(issued) || issued > Date.now() + 30_000 || Date.now() - issued > 330_000) return fail(400);
    try {
        stage = 'identity';
        const read = rpcReadBudget();
        const nonce = await reportNonce(new URL(request.url).origin, market, creator, issued, salt);
        const resolve = async (publicKey: string) => {
            const answer = await read(() => nearPlaybackView(env, market, 'resolve_studio_creator',
                { creator_public_key: publicKey }));
            return typeof answer.value === 'string' ? answer.value : null;
        };
        if (direct) {
            const message = studioMessage('testnet', market, 'report', creator, nonce);
            if (!await studioProof({ creator, publicKey: body.creator_public_key, signature: body.signature, message,
                decode: baseDecode, encode: baseEncode, resolve })) return fail(401);
            const control = env.STREAM_CONTROL!;
            const used = await control.get(control.idFromName('studio-report:' + market + ':' + creator)).fetch(
                new Request('https://object/internal/report-nonce', { method: 'POST',
                    body: JSON.stringify({ salt, expiresAtMs: issued + 330_000 }) }));
            if (!used.ok) return fail(401);
        } else {
            if (!clientId || !provider) return fail(503);
            if (verifier?.clientId !== clientId) verifier = { clientId, verify: createJwtVerifier({ issuer: provider.issuer, clientId }) };
            const identity = await (verify ? verify(body.id_token) : verifier.verify(body.id_token, { context }));
            if (identity.nonce !== nonce) return fail(401);
            stage = 'creator_key';
            // Fast Auth requests three settings together. Queue them so one 429 pauses
            // the whole group instead of exhausting the shared retry budget in a burst.
            let previous: Promise<unknown> = Promise.resolve();
            const key = await derivedFastAuthKey((account, method, args) => {
                previous = previous.then(async () => (await read(() => nearPlaybackView(env, account, method, args))).value);
                return previous;
            }, provider, identity.sub);
            const bytes = Uint8Array.from(creator.match(/../g)!, hex => parseInt(hex, 16));
            if (key !== 'ed25519:' + baseEncode(bytes)) return fail(403);
        }
        stage = 'report';
        const report = await readCreatorReport(env.MARKET_READ_MODEL, env.NEAR_NETWORK, market, creator);
        // D1's updated_at_ms is the ingestion time. Only the indexed block dates the figures.
        stage = 'indexed_block';
        const block = await read(() => nearRpcRaw(env, 'block', { block_id: report.hash }));
        const header = requireObject(requireObject(block.result, 'missing_block').header, 'missing_header');
        if (block.error || header.height !== report.height || header.hash !== report.hash
            || typeof header.timestamp_nanosec !== 'string' || !/^\d{16,20}$/.test(header.timestamp_nanosec)) return fail(503);
        const asOfMs = Number(BigInt(header.timestamp_nanosec) / 1_000_000n);
        if (asOfMs > Date.now() || asOfMs <= 0) return fail(503);
        stage = 'earnings';
        const cardBalances = await addCardEarnings(report.items, market, creator, env);
        // A rotation can finalize while the read model or card service is responding.
        if (direct && (typeof body.creator_public_key !== 'string' || await resolve(body.creator_public_key) !== creator)) return fail(401);
        return withCors(json({ market, creator, asOfMs, withdrawn: report.withdrawn, items: report.items, cardBalances }), origin);
    } catch (error) {
        return fail(error instanceof Error && error.message === 'invalid_token' ? 401 : 503);
    }
}
