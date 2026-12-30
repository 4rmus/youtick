import { KeyPair } from 'near-api-js';
import { studioCreator, studioMessage } from '../../../protocol/youtick-market-v2/direct-studio';
import directTarget from '../../../protocol/youtick-market-v2/direct-testnet.json';
import { StreamControl } from './stream-control';
import { createState } from './stream-test-harness';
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

async function setup(withCard = false) {
    const batch = vi.fn().mockResolvedValue([{ success: true, results: [{ block_height: 55, block_hash: 'tip' }] },
        { success: true, results: [{ publication_id: 'film', generation: 1, tickets: 2, starts: 1, rail: 'crypto',
            gross: '6000000', vat: '1000000', commission: '250000', share: '4750000', settled: 0 },
            ...(withCard ? [{ publication_id: 'film', generation: 1, tickets: 1, starts: 0, rail: 'card', status: 'purchased' }] : [])] },
        { success: true, results: [{ amount: '1500000', withdrawals: 2 }] }]);
    const env = {
        MEDIA_BRIDGE_ENABLED: 'true', MARKET_PROTOCOL: 'v2', NEAR_NETWORK: 'testnet', VIDEO_ENVIRONMENT: 'v2-testnet',
        MARKET_CONTRACT_ID: market, NEAR_AUTH_CLIENT_ID: 'test-client', NEAR_RPC_URL: 'https://rpc.example.org',
        ALLOWED_ORIGINS: origin, PUBLIC_BETA_RATE_LIMITER: { limit: async () => ({ success: true }) },
        MARKET_READ_MODEL: { prepare: () => ({ bind: (...args: unknown[]) => args }), batch },
    } as unknown as Env;
    const nonce = await reportNonce(bridge, market, creator, now, salt);
    const verify = vi.fn().mockResolvedValue({ sub: 'synthetic', nonce });
    const payments = vi.fn(async (_init: RequestInit) => new Response(null, { status: 503 }));
    const directPayments = vi.fn(async (_init: RequestInit) => new Response(null, { status: 503 }));
    const authority = new Map<string, string>();
    const rpc = vi.fn(async (_url: string, init: RequestInit) => {
        if (String(_url) === 'https://pay-v2-testnet.youtick.net/internal/card-earnings') return payments(init);
        if (String(_url) === directTarget.paymentOrigin + '/internal/card-earnings') return directPayments(init);
        const { method, params } = JSON.parse(String(init.body));
        if (method === 'block') return Response.json({ result: { header: { hash: 'tip', height: 55, timestamp_nanosec: String(now * 1000000) } } });
        if (params.method_name === 'resolve_studio_creator') {
            expect(params.finality).toBe('final');
            const { creator_public_key } = JSON.parse(atob(params.args_base64));
            return Response.json({ result: { block_hash: 'tip', result: [...new TextEncoder().encode(
                JSON.stringify(authority.get(creator_public_key) ?? null))] } });
        }
        const data: Record<string, unknown> = { paused: false, mpc_address: 'v1.signer-prod.testnet', mpc_domain_id: 1, derived_public_key: 'ed25519:' + '1'.repeat(32) };
        return Response.json({ result: { block_hash: 'test', result: [...new TextEncoder().encode(JSON.stringify(data[params.method_name]))] } });
    });
    vi.stubGlobal('fetch', rpc);
    const call = (changes = {}, from = origin) => creatorReport(new Request(bridge + '/v2/creator-report', {
        method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json' },
        body: JSON.stringify({ creator, salt, issued: now, id_token: 'simulated', ...changes }),
    }), env, verify);
    return { call, verify, env, batch, rpc, payments, directPayments, authority };
}

describe('private creator report', () => {
    it('isolates direct earnings by Market and never forwards a legacy reader credential', async () => {
        const { env, authority, payments, directPayments, verify } = await setup(true);
        const key = KeyPair.fromRandom('ed25519');
        const publicKey = key.getPublicKey().toString();
        const id = await studioCreator(publicKey);
        authority.set(publicKey, id);
        const control = new StreamControl(createState().state, env);
        env.STREAM_CONTROL = { idFromName: () => 'owner', get: () => control } as unknown as DurableObjectNamespace;
        env.DIRECT_LOGIN_ENABLED = 'true';
        env.NEAR_AUTH_CLIENT_ID = undefined;
        const read = async (target: string) => {
            env.MARKET_CONTRACT_ID = target;
            const random = crypto.randomUUID().replaceAll('-', '');
            const nonce = await reportNonce(bridge, target, id, now, random);
            const message = studioMessage('testnet', target, 'report', id, nonce);
            const signature = Buffer.from(key.sign(new TextEncoder().encode(message)).signature).toString('base64');
            return creatorReport(new Request(bridge + '/v2/creator-report', {
                method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
                body: JSON.stringify({ creator: id, issued: now, salt: random, signature, creator_public_key: publicKey }),
            }), env, verify);
        };
        env.CARD_EARNINGS_TOKEN = 'r'.repeat(40);
        await read(directTarget.market);
        expect(payments).not.toHaveBeenCalled();
        expect(directPayments).not.toHaveBeenCalled();
        env.DIRECT_CARD_EARNINGS_TOKEN = env.CARD_EARNINGS_TOKEN;
        await read(directTarget.market);
        expect(directPayments).not.toHaveBeenCalled();
        env.CARD_EARNINGS_TOKEN = undefined;
        env.DIRECT_CARD_EARNINGS_TOKEN = 's'.repeat(40);
        await read(market);
        expect(directPayments).not.toHaveBeenCalled();
        const earnings = [{ currency: 'USD', gross: 500, refunded: 0, vat: 25, fee: 25, commission: 25, share: 425 }];
        directPayments.mockResolvedValueOnce(Response.json({ market: directTarget.market, creator: id,
            items: [{ publication: 'film', cards: 1, cardVoids: 0, earnings }] }));
        expect(await (await read(directTarget.market)).json()).toMatchObject({ items: [{ cardEarnings: earnings }] });
        expect(directPayments).toHaveBeenCalledOnce();
        expect(directPayments.mock.calls[0][0].redirect).toBe('error');
        expect(payments).not.toHaveBeenCalled();
        expect(verify).not.toHaveBeenCalled();
    });

    it('authenticates a direct Studio report once, without broker or MPC reads', async () => {
        const { env, verify, rpc, batch, authority } = await setup();
        env.DIRECT_LOGIN_ENABLED = 'true';
        env.NEAR_AUTH_CLIENT_ID = undefined;
        const control = new StreamControl(createState().state, env);
        env.STREAM_CONTROL = { idFromName: () => 'owner', get: () => control } as unknown as DurableObjectNamespace;
        const key = KeyPair.fromRandom('ed25519');
        const publicKey = key.getPublicKey().toString();
        const id = await studioCreator(publicKey);
        const issued = Date.now();
        const nonce = await reportNonce(bridge, market, id, issued, salt);
        const message = studioMessage('testnet', market, 'report', id, nonce);
        const signature = Buffer.from(key.sign(new TextEncoder().encode(message)).signature).toString('base64');
        const read = (override = {}) => creatorReport(new Request(bridge + '/v2/creator-report', {
            method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ creator: id, issued, salt, signature, creator_public_key: publicKey, ...override }),
        }), env, verify);
        expect((await read({ creator })).status).toBe(401);
        expect((await read({ issued: issued + 1 })).status).toBe(401);
        // A valid signature from a retired key must not authorize a read or consume the salt.
        expect((await read()).status).toBe(401);
        expect(batch).not.toHaveBeenCalled();
        const replacement = KeyPair.fromRandom('ed25519');
        const rotated = replacement.getPublicKey().toString();
        authority.set(rotated, id);
        const approval = { creator_public_key: rotated,
            signature: Buffer.from(replacement.sign(new TextEncoder().encode(message)).signature).toString('base64') };
        expect((await read(approval)).status).toBe(200);
        expect((await read(approval)).status).toBe(401);
        expect(verify).not.toHaveBeenCalled();
        expect(batch).toHaveBeenCalledOnce();
        const otherSalt = 'c'.repeat(32);
        const other = studioMessage('testnet', market, 'report', id, await reportNonce(bridge, market, id, issued, otherSalt));
        const result = await batch.mock.results[0].value;
        batch.mockImplementationOnce(async () => { authority.clear(); return result; });
        expect((await read({ creator_public_key: rotated, salt: otherSalt,
            signature: Buffer.from(replacement.sign(new TextEncoder().encode(other)).signature).toString('base64') })).status).toBe(401);
        expect(rpc.mock.calls.every(([, init]) => {
            const call = JSON.parse(String(init.body));
            return call.method === 'block' || call.params.method_name === 'resolve_studio_creator';
        })).toBe(true);
    });

    it('reconciles mixed screenings without exposing partial totals or unchecked evidence', async () => {
        const { call, payments, env, batch } = await setup(true);
        env.CARD_EARNINGS_TOKEN = 'r'.repeat(40);
        batch.mockResolvedValue([{ success: true, results: [{ block_height: 55, block_hash: 'tip' }] },
            { success: true, results: [{ publication_id: 'film', generation: 1, tickets: 2, starts: 0, rail: 'card', status: 'purchased' }] },
            { success: true, results: [] }]);
        const line = { currency: 'USD', gross: 600, refunded: 0, vat: 100, fee: 25, commission: 25, share: 450 };
        const balance = { currency: 'USD', pending: 0, payable: 300, paid: 150, offset: 0, review: true };
        const read = async (verifiedCardEarnings: unknown) => {
            const item = { publication: 'film', cards: 2, cardVoids: 0, earnings: 'pending', verifiedCardEarnings };
            payments.mockResolvedValueOnce(Response.json({ market, creator, items: [item], balances: [balance] }));
            return (await call()).json();
        };
        expect(await read([line])).toMatchObject({
            items: [{ cardEarnings: 'pending', verifiedCardEarnings: [line] }], cardBalances: [balance],
        });
        for (const bad of [undefined, [line, line], [{ ...line, share: 451 }], [{ ...line, receipt_ref: 'private' }]]) {
            const result = await read(bad);
            expect(result).toMatchObject({ items: [{ cardEarnings: 'review' }] });
            expect(result).not.toHaveProperty('cardBalances');
            expect(result).not.toHaveProperty('items.0.verifiedCardEarnings');
        }
    });

    it('loads only reconciled card totals for the verified creator without forwarding identity or losing USDC', async () => {
        const { call, payments, env, batch } = await setup(true);
        const read = async () => (await call()).json();
        expect(await read()).toMatchObject({ items: [{ cards: 1, pending: '9500000' }] });
        env.CARD_EARNINGS_TOKEN = 'r'.repeat(40);
        expect((await call({ salt: 'b'.repeat(32) })).status).toBe(401);
        expect(payments).not.toHaveBeenCalled();
        const earnings = [{ currency: 'GBP', gross: 400, refunded: 0, vat: 67, fee: 29, commission: 17, share: 287 }];
        const row = { publication: 'film', cards: 1, cardVoids: 0, earnings };
        const balance = { currency: 'GBP', pending: 0, payable: 187, paid: 100, offset: 0, review: false };
        const response = { market, creator, items: [row], balances: [balance] };
        payments.mockResolvedValueOnce(Response.json(response));
        expect(await read()).toMatchObject({ cardBalances: [balance], items: [{ cardEarnings: earnings, pending: '9500000' }] });
        const init = payments.mock.calls[0][0];
        expect(JSON.parse(String(init.body))).toEqual({ market, creator });
        expect(init.redirect).toBe('error');
        for (const bad of [{ creator: 'another' }, { market: 'another' }, { items: [row, row] },
            { balances: [balance, balance] }, { balances: [{ ...balance, paid: 101 }] },
            { balances: [{ ...balance, receipt_ref: 'private' }] },
            { items: [{ ...row, cards: 2 }] }, { items: [{ ...row, cardVoids: 1 }] },
            { items: [{ ...row, earnings: [{ ...earnings[0], private: 'hidden' }] }] }]) {
            payments.mockResolvedValueOnce(Response.json({ ...response, ...bad }));
            const result = await read();
            expect(result).toMatchObject({ items: [{ cardEarnings: 'review', pending: '9500000' }] });
            expect(result).not.toHaveProperty('cardBalances');
        }
        expect(await read()).toMatchObject({ items: [{ cardEarnings: 'pending', pending: '9500000' }] });
        batch.mockResolvedValueOnce([{ success: true, results: [{ block_height: 55, block_hash: 'tip' }] },
            { success: true, results: ['film', 'other'].map(publication_id => ({
                publication_id, generation: 1, tickets: 1, starts: 0, rail: 'card', status: 'purchased',
            })) }, { success: true, results: [] }]);
        payments.mockResolvedValueOnce(Response.json({ ...response, items: [row, row] }));
        expect(await read()).toMatchObject({ items: [{ cardEarnings: 'review' }, { cardEarnings: 'review' }] });
    });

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

    it('can open Studio when the RPC budget is exhausted at the start of verification', async () => {
        const { call, batch, verify, rpc } = await setup();
        const base = rpc.getMockImplementation()!;
        const ready = Date.now() + 900;
        rpc.mockImplementation(async (url, init) => Date.now() < ready
            ? new Response(null, { status: 429 }) : base(url, init));
        expect((await call()).status).toBe(200);
        expect(verify).toHaveBeenCalledOnce();
        expect(batch).toHaveBeenCalledOnce();
        expect(rpc).toHaveBeenCalledTimes(6);
    });

    it('retries only the failed RPC reads with one identity check and one report query', async () => {
        const { call, batch, verify, rpc } = await setup();
        const base = rpc.getMockImplementation()!;
        const failed = new Set(['mpc_address', 'block']);
        rpc.mockImplementation(async (url, init) => {
            const { method, params } = JSON.parse(String(init.body));
            if (failed.delete(params.method_name ?? method)) return new Response(null, { status: 429 });
            return base(url, init);
        });
        const response = await call();
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ asOfMs: now, creator });
        expect(rpc).toHaveBeenCalledTimes(7);
        expect(verify).toHaveBeenCalledOnce();
        expect(batch).toHaveBeenCalledOnce();
    });

    it('does not retry an invalid cutoff or wait past a long upstream cooldown', async () => {
        const { call, batch, rpc } = await setup();
        const base = rpc.getMockImplementation()!;
        rpc.mockImplementation(async (url, init) => JSON.parse(String(init.body)).method === 'block'
            ? new Response(null, { status: 429, headers: { 'Retry-After': '30' } }) : base(url, init));
        expect((await call()).status).toBe(503);
        expect(rpc).toHaveBeenCalledTimes(5);
        expect(batch).toHaveBeenCalledOnce();
    });

    it('bounds shared RPC retries and never guesses totals after a persistent failure', async () => {
        const { call, batch, rpc } = await setup();
        rpc.mockImplementation(async () => new Response(null, { status: 503 }));
        expect((await call()).status).toBe(503);
        expect(rpc).toHaveBeenCalledTimes(3);
        expect(batch).not.toHaveBeenCalled();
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
