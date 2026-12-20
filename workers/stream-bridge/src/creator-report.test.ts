import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportNonce } from '../../../protocol/youtick-market-v2/creator-report';
import { creatorReport } from './creator-report';
import type { Env } from './env';

const origin = 'https://app.example.org';
const bridge = 'https://bridge.example.org';
const market = 'market.testnet';
const creator = '0'.repeat(64);
const now = Date.now();
const salt = 'a'.repeat(32);

afterEach(() => { vi.unstubAllGlobals(); });

async function setup() {
    const batch = vi.fn().mockResolvedValue([{ success: true, results: [{ block_height: 55, block_hash: 'tip' }] },
        { success: true, results: [{ publication_id: 'film', generation: 1, tickets: 2, starts: 1, rail: 'crypto',
            gross: '6000000', vat: '1000000', commission: '250000', share: '4750000', settled: 0 }] },
        { success: true, results: [{ amount: '1500000', withdrawals: 2 }] }]);
    const env = {
        MEDIA_BRIDGE_ENABLED: 'true', MARKET_PROTOCOL: 'v2', NEAR_NETWORK: 'testnet', VIDEO_ENVIRONMENT: 'v2-testnet',
        MARKET_CONTRACT_ID: market, NEAR_AUTH_CLIENT_ID: 'test-client', NEAR_RPC_URL: 'https://rpc.example.org',
        ALLOWED_ORIGINS: origin, PUBLIC_BETA_RATE_LIMITER: { limit: async () => ({ success: true }) },
        MARKET_READ_MODEL: { prepare: () => ({ bind: (...args: unknown[]) => args }), batch },
    } as unknown as Env;
    const nonce = await reportNonce(bridge, market, creator, now, salt);
    const verify = vi.fn().mockResolvedValue({ sub: 'synthetic', nonce });
    const rpc = vi.fn(async (_url: string, init: RequestInit) => {
        const { method, params } = JSON.parse(String(init.body));
        if (method === 'block') return Response.json({ result: { header: { hash: 'tip', height: 55, timestamp_nanosec: String(now * 1000000) } } });
        const data: Record<string, unknown> = { paused: false, mpc_address: 'v1.signer-prod.testnet', mpc_domain_id: 1, derived_public_key: 'ed25519:' + '1'.repeat(32) };
        return Response.json({ result: { block_hash: 'test', result: [...new TextEncoder().encode(JSON.stringify(data[params.method_name]))] } });
    });
    vi.stubGlobal('fetch', rpc);
    const call = (changes = {}, from = origin) => creatorReport(new Request(bridge + '/v2/creator-report', {
        method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json' },
        body: JSON.stringify({ creator, salt, issued: now, id_token: 'simulated', ...changes }),
    }), env, verify);
    return { call, verify, env, batch, rpc };
}

describe('private creator report', () => {
    it('checks the fresh, scoped identity and returns only aggregated figures and a verified cutoff', async () => {
        const { call, batch } = await setup();
        const response = await call();
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('access-control-allow-origin')).toBe(origin);
        expect(await response.json()).toMatchObject({ creator, market, asOfMs: now, withdrawn: '3000000',
            items: [{ publication: 'film', tickets: 2, starts: 1, gross: '12000000', vat: '2000000', commission: '500000', pending: '9500000' }] });
        expect(batch.mock.calls[0][0][1]).toContain(creator);
        expect(batch.mock.calls[0][0][2]).toEqual(['testnet', market, creator]);
    });

    it('never touches D1 for an invalid origin, expired request, login nonce, other identity or disabled Bridge', async () => {
        const { call, batch, verify, env } = await setup();
        expect((await call({}, 'https://other.example.org')).status).toBe(403);
        expect((await call({ issued: now - 600_000 })).status).toBe(400);
        expect((await call({ salt: 'b'.repeat(32) })).status).toBe(401);
        const other = '1'.repeat(64);
        verify.mockResolvedValueOnce({ sub: 'synthetic', nonce: await reportNonce(bridge, market, other, now, salt) });
        expect((await call({ creator: other })).status).toBe(403);
        env.MEDIA_BRIDGE_ENABLED = 'false';
        expect((await call()).status).toBe(503);
        expect(batch).not.toHaveBeenCalled();
    });

    it('does not turn an unavailable or mismatched index into zero sales', async () => {
        const { call, batch } = await setup();
        batch.mockResolvedValueOnce([{ success: true, results: [] }, { success: true, results: [] }]);
        expect((await call()).status).toBe(503);
        batch.mockResolvedValueOnce([{ success: true, results: [{ block_height: 54, block_hash: 'different' }] },
            { success: true, results: [] }, { success: true, results: [] }]);
        expect((await call()).status).toBe(503);
        batch.mockResolvedValueOnce([{ success: true, results: [{ block_height: 55, block_hash: 'tip' }] },
            { success: true, results: [] }, { success: false, results: [] }]);
        expect((await call()).status).toBe(503);
    });
});
