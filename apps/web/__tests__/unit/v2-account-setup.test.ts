import { afterEach, describe, expect, it, vi } from 'vitest';
import { NEAR_AUTH_PROVIDERS } from '@/lib/near-auth/config';
import { loginWithNonce } from '@/lib/near-auth/oidc';
import { accountReady, prepareAccount } from '@/lib/v2/account-setup';
import type { ViewContract } from '@/lib/v2/tickets';
import type { V2Config } from '@/lib/v2/config';

vi.unmock('near-api-js');
vi.mock('@/lib/near-auth/oidc', () => ({ loginWithNonce: vi.fn() }));

const account = { accountId: '0'.repeat(64), publicKey: 'ed25519:11111111111111111111111111111111' };
const provider = NEAR_AUTH_PROVIDERS.testnet!;
const config: V2Config = {
    auth: { network: 'testnet', provider, clientId: 'test-client' },
    relayerUrl: 'https://relayer.test', gateAccountId: 'gate.testnet', marketContractId: 'market.testnet',
    bridgeUrl: 'https://bridge.test', paymentServiceUrl: null,
};
const view = (storage: unknown = null): ViewContract => {
    const replies: Record<string, unknown> = {
        paused: false, mpc_address: provider.mpcContractId, mpc_domain_id: provider.fastAuthDomainId,
        derived_public_key: account.publicKey, storage_balance_of: storage,
    };
    return async <T>(_id: string, method: string) => replies[method] as T;
};

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
});

describe('on-demand account setup', () => {
    it('distinguishes missing accounts, registered users and RPC failure without funding on reads', async () => {
        const ready = { result: { nonce: 7, block_height: 1000, permission: 'FullAccess' } };
        const fetcher = vi.fn()
            .mockResolvedValueOnce(Response.json({ error: { cause: { name: 'UNKNOWN_ACCOUNT' } } }))
            .mockResolvedValueOnce(Response.json({ error: { cause: { name: 'TIMEOUT_ERROR' } } }))
            .mockImplementation(async () => Response.json(ready));
        vi.stubGlobal('fetch', fetcher);
        const check = vi.fn(view({ total: '1' })) as unknown as ViewContract;
        await expect(accountReady(account, 'usdc', check)).resolves.toBe(false);
        await expect(accountReady(account, 'upload', check)).rejects.toThrow();
        await expect(accountReady(account, 'upload', check)).resolves.toBe(true);
        expect(check).not.toHaveBeenCalled();
        await expect(accountReady(account, 'usdc', view())).resolves.toBe(false);
        await expect(accountReady(account, 'usdc', view({}))).rejects.toThrow('invalid_storage_balance');
        await expect(accountReady(account, 'usdc', check)).resolves.toBe(true);
        expect(check).toHaveBeenCalledWith(expect.any(String), 'storage_balance_of', { account_id: account.accountId });
        expect(fetcher.mock.calls.every(([url]) => url.endsWith('/api/near-rpc'))).toBe(true);
    });

    function setup() {
        Object.assign(window, { location: { origin: 'https://app.test' } });
        const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>().mockImplementation(async () => Response.json({ ready: true, accountId: account.accountId }));
        vi.stubGlobal('fetch', fetcher);
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
        vi.mocked(loginWithNonce).mockImplementation(async (_popup, { issuer, clientId, nonce }) => {
            const claims = { iss: issuer, aud: clientId, sub: 'synthetic', nonce, exp: Math.floor(Date.now() / 1000) + 600 };
            return [encode({ alg: 'RS256' }), encode(claims), 'test'].join('.');
        });
        const popup = { closed: false, close: vi.fn(), location: { href: 'about:blank' } };
        return { fetcher, popup, controller: new AbortController() };
    }

    it.each(['usdc', 'upload'] as const)('uses a separate, purpose-bound login for %s without requesting a CKD key', async purpose => {
        const { fetcher, popup, controller } = setup();
        await prepareAccount(config, account, purpose, view(), popup, controller.signal);
        const nonce = vi.mocked(loginWithNonce).mock.calls[0][1].nonce;
        expect(nonce).toMatch(new RegExp('^yt-' + purpose + '-[a-f0-9]{32}$'));
        expect(fetcher).toHaveBeenCalledOnce();
        const [url, init] = fetcher.mock.calls[0];
        expect(url).toBe(config.relayerUrl + '/v1/accounts');
        expect(JSON.parse(String(init.body))).toEqual({ id_token: expect.any(String), purpose, account_id: account.accountId });
        expect(popup.close).toHaveBeenCalledOnce();
    });

    it('refuses account switches, aborts and unexpected responses without starting a payment', async () => {
        const { fetcher, popup, controller } = setup();
        const run = (expected = account) => prepareAccount(config, expected, 'usdc', view(), popup, controller.signal);
        await expect(run({ ...account, accountId: 'b'.repeat(64) })).rejects.toThrow('account_changed');
        expect(fetcher).not.toHaveBeenCalled();
        fetcher.mockResolvedValueOnce(Response.json({ ready: true, accountId: 'b'.repeat(64) }));
        await expect(run()).rejects.toThrow('account_changed');
        const pending = run();
        controller.abort();
        await expect(pending).rejects.toThrow();
        expect(fetcher).toHaveBeenCalledOnce();
    });
});
