import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { creatorPayoutMessage, type CreatorPayoutOverview } from '../../../../protocol/youtick-market-v2/payout-review';
import type { V2Config } from '@/lib/v2/config';
import { creatorPayouts } from '@/lib/v2/creator-payouts';

const origin = 'https://studio.example';
const service = 'https://payment.example';
const config: V2Config = {
    auth: { network: 'testnet' }, marketContractId: 'market.testnet', paymentServiceUrl: service,
    relayerUrl: 'https://relay.example', bridgeUrl: 'https://bridge.example', gateAccountId: 'private:v1',
    direct: { googleClientId: '123-fixture.apps.googleusercontent.com', cardPayoutsEnabled: true, walletEnabled: false },
};
const creator = 'a'.repeat(64), beneficiary = 'f'.repeat(32);
const studio = { creatorId: creator, publicKey: 'ed25519:' + '2'.repeat(43), sign: vi.fn<(message: string) => Promise<string>>().mockResolvedValue('proof') };
const row = { currency: 'TRY', pending: 50, payable: 12345, paid: 0, offset: 0, review: false };
const snapshot: CreatorPayoutOverview = { creator, beneficiary_ref: beneficiary, balances: [row] };
const request = { request_id: '9'.repeat(32), requested_at_ms: Date.now(), amount_minor: row.payable, status: 'requested' as const };
const signal = new AbortController().signal;
const fetcher = vi.fn<typeof fetch>();

beforeEach(() => {
    vi.stubGlobal('location', { origin });
    vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { vi.unstubAllGlobals(); fetcher.mockReset(); });

it('uses the current Studio key for each read and signs only the full reviewed amount and pinned beneficiary', async () => {
    fetcher.mockResolvedValueOnce(Response.json(snapshot)).mockImplementationOnce(async (_, init) => {
        const { action } = JSON.parse(String(init?.body));
        return Response.json({ ...snapshot, balances: [{ ...row, request: { ...request, request_id: action.request_id } }], outcome: 'applied' });
    });
    const viewed = await creatorPayouts(config, studio, signal);
    await creatorPayouts(config, studio, signal, { snapshot: viewed, currency: row.currency });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const nonces = new Set();
    for (const [index, [url, init]] of fetcher.mock.calls.entries()) {
        expect(url).toBe(service + '/v1/creator-payouts');
        expect(init).toMatchObject({ cache: 'no-store', credentials: 'omit', redirect: 'error', method: 'POST' });
        const { action, issued, nonce, ...body } = JSON.parse(String(init?.body));
        expect(body).toEqual({ creator, creator_public_key: studio.publicKey, signature: 'proof' });
        expect(nonce).toMatch(/^[a-f0-9]{32}$/);
        nonces.add(nonce);
        expect(action).toEqual(index === 0 ? { kind: 'list' } : { kind: 'request', request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
            amount_minor: row.payable, currency: 'TRY', beneficiary_ref: beneficiary });
        const message = creatorPayoutMessage(service, config.marketContractId, origin, creator, studio.publicKey, issued, nonce, action);
        expect(studio.sign.mock.calls[index]).toEqual([message]);
    }
    expect(nonces.size).toBe(2);
    expect(localStorage.length + sessionStorage.length).toBe(0);
});

it('blocks an unverified beneficiary, already open requests, empty balances and another artist before signing', async () => {
    const attempt = (candidate: CreatorPayoutOverview) => creatorPayouts(config, studio, signal, { snapshot: candidate, currency: 'TRY' });
    await expect(attempt({ ...snapshot, beneficiary_ref: null })).rejects.toThrow();
    await expect(attempt({ ...snapshot, creator: 'b'.repeat(64) })).rejects.toThrow();
    for (const change of [{ payable: 0 }, { currency: 'EUR' }, { request }, { request: { ...request, status: 'approved' as const } }]) {
        await expect(attempt({ ...snapshot, balances: [{ ...row, ...change }] })).rejects.toThrow();
    }
    await expect(creatorPayouts({ ...config, direct: undefined }, studio, signal)).rejects.toThrow();
    await expect(creatorPayouts({ ...config, marketContractId: 'market.near' }, studio, signal)).rejects.toThrow();
    expect(studio.sign).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
});

it('rejects malformed or unexpected financial records and accepts an open legacy approval without a request ID', async () => {
    for (const change of [{ creator: 'b'.repeat(64) }, { beneficiary_ref: 'untrusted' }, { balances: [row, row] },
        ...[{ payable: -1 }, { paid: 1.5 }, { offset: 1 }, { pending: 2 ** 53 }, { currency: 'USDC' },
            { request: { ...request, status: 'sent' } }, { request: { ...request, request_id: undefined } },
            { request: { ...request, receipt_ref: 'unexpected' } }].map(value => ({ balances: [{ ...row, ...value }] }))]) {
        fetcher.mockResolvedValueOnce(Response.json({ ...snapshot, ...change }));
        await expect(creatorPayouts(config, studio, signal)).rejects.toThrow();
    }
    const legacy = { balances: [{ ...row, request: { ...request, status: 'approved', request_id: undefined } }] };
    fetcher.mockResolvedValueOnce(Response.json({ ...snapshot, ...legacy }));
    const current = await creatorPayouts(config, studio, signal);
    await expect(creatorPayouts(config, studio, signal, { snapshot: current, currency: 'TRY' })).rejects.toThrow();
});

it('never retries a lost or mismatched mutation response and stops before sending if the session closes', async () => {
    const send = (active = signal) => creatorPayouts(config, studio, active, { snapshot, currency: 'TRY' });
    fetcher.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(Response.json({
        ...snapshot, outcome: 'applied', balances: [{ ...row, request }],
    }));
    await expect(send()).rejects.toThrow();
    await expect(send()).rejects.toThrow();
    const controller = new AbortController();
    studio.sign.mockImplementationOnce(async () => { controller.abort(); return 'cancelled'; });
    await expect(send(controller.signal)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each(['declined', 'cancelled', 'paid'] as const)('permits a new request after a closed %s instruction with remaining funds', async status => {
    const viewed = { ...snapshot, balances: [{ ...row, request: { ...request, status } }] };
    fetcher.mockImplementationOnce(async (_, init) => {
        const { action } = JSON.parse(String(init?.body));
        expect(action.request_id).not.toBe(request.request_id);
        return Response.json({ ...snapshot, outcome: 'applied',
            balances: [{ ...row, request: { ...request, request_id: action.request_id } }] });
    });
    const result = await creatorPayouts(config, studio, signal, { snapshot: viewed, currency: row.currency });
    expect(result.balances[0].request?.status).toBe('requested');
});
