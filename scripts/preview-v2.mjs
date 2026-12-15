import { randomBytes } from 'node:crypto';
import policy from '../workers/livepeer-bridge/scripts/v2-testnet-bootstrap-policy.json' with { type: 'json' };
import { COMPONENTS, MARKET_V2, PREVIEW_ORIGIN, checkPreviewOrigin, componentHost, request } from './v2-testnet-release.mjs';
import { STREAM, bridgeHost } from './v2-testnet-bridge-release.mjs';

const market = policy.accounts.find(({ role }) => role === 'market_v2').account_id;
const gate = policy.accounts.find(({ role }) => role === 'ckd_gate').account_id;
const bridge = `https://${bridgeHost()}`;
const payment = COMPONENTS['payment-service'];

export const PREVIEW_V2_WEB = Object.freeze({
    NEXT_PUBLIC_MARKET_CONTRACT_ID: market,
    NEXT_PUBLIC_MARKET_V2_CONTRACT_ID: market,
    NEXT_PUBLIC_CKD_GATE_ACCOUNT_ID: gate,
    NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2: 'true',
    NEXT_PUBLIC_NEAR_AUTH_CLIENT_ID: policy.ckd_gate.client_id,
    NEXT_PUBLIC_RELAYER_URL: `https://${componentHost(COMPONENTS.relayer)}`,
    NEXT_PUBLIC_PAYMENT_SERVICE_URL: `https://${componentHost(payment)}`,
    NEXT_PUBLIC_MEDIA_BRIDGE_URL: bridge,
    NEXT_PUBLIC_V2_MEDIA_PROFILE: 'stream',
    NEXT_PUBLIC_STREAM_CUSTOMER_CODE: STREAM.customerCode,
    NEXT_PUBLIC_USDC_CONTRACT_ID: policy.usdc.contract_id,
});

// Use the same popup redirect as the app without a session, interaction or token exchange.
export async function checkPreviewV2(fetchImpl = fetch, authOnly = false) {
    const random = () => randomBytes(32).toString('base64url');
    const state = random();
    const url = new URL('authorize', policy.ckd_gate.issuer);
    url.search = new URLSearchParams({
        client_id: policy.ckd_gate.client_id, redirect_uri: PREVIEW_ORIGIN, prompt: 'none',
        response_type: 'code', response_mode: 'web_message', scope: 'openid', state,
        nonce: random(), code_challenge: random(), code_challenge_method: 'S256',
    });
    const response = await fetchImpl(url, {
        method: 'GET', credentials: 'omit', redirect: 'manual', signal: AbortSignal.timeout(15000),
    });
    const body = await response.text();
    if (response.status !== 200 || !body.includes('login_required') || !body.includes(state)
        || !body.includes(JSON.stringify(PREVIEW_ORIGIN))) throw new Error('preview_near_auth_callback_unavailable');
    if (authOnly) return;

    const health = await request(fetchImpl, `${bridge}/__health`, { method: 'GET', headers: { Origin: PREVIEW_ORIGIN } });
    if (health.status !== 200 || health.origin !== PREVIEW_ORIGIN || health.body?.stage !== 'ENABLED'
        || health.body.marketBinding?.network !== 'testnet' || health.body.marketBinding.market !== market
        || health.body.streamConfigured !== true || health.body.newUploadReady !== true || health.body.playbackReady !== true) {
        throw new Error('preview_stream_bridge_not_ready');
    }
    for (const service of [COMPONENTS.relayer, payment]) {
        await checkPreviewOrigin(fetchImpl, `https://${componentHost(service)}${service.smokePath}`);
    }
    await checkPreviewOrigin(fetchImpl, `${bridge}/v3/playback-tokens`);
}

if (import.meta.main) {
    if (MARKET_V2 !== market || COMPONENTS.relayer.vars.CKD_GATE_ACCOUNT_IDS !== gate
        || COMPONENTS.relayer.vars.NEAR_AUTH_CLIENT_ID !== policy.ckd_gate.client_id) {
        throw new Error('preview_testnet_cutover_required');
    }
    const authOnly = process.argv[2] === '--auth-only';
    if (!authOnly) {
        const { ckdGates } = await import('../apps/web/lib/ticket-keys/ckd.ts');
        if (ckdGates('testnet').current?.gateAccountId !== gate) throw new Error('preview_gate_not_pinned');
    }
    await checkPreviewV2(fetch, authOnly);
}
