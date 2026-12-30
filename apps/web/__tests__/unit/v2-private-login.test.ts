import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NEAR_AUTH_PROVIDERS } from '@/lib/near-auth/config';
import { loginWithNonce } from '@/lib/near-auth/oidc';
import { findOwnedTickets, type ViewContract } from '@/lib/v2/tickets';
import { v2Config } from '@/lib/v2/config';
import { createRelayerClient } from '@/lib/v2/relayer-client';
import { privateSignIn } from '@/lib/v2/private-login';
import { deriveRootKey, ticketKey } from '@/lib/ticket-keys/keys';

vi.unmock('near-api-js');
vi.mock('@/lib/near-auth/oidc', () => ({ loginWithNonce: vi.fn() }));

const auth = { network: 'testnet' as const, clientId: 'test', provider: NEAR_AUTH_PROVIDERS.testnet! };
const env = { auth, marketContractId: 'market.testnet', bridgeUrl: 'https://bridge.test', relayerUrl: 'https://relay.test',
    privateLogin: 'true', cryptoRail: 'off', fingerprint: '7'.repeat(64) };
const config = v2Config(env)!;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(loginWithNonce).mockImplementation(async (_popup, { issuer, clientId, nonce }) => {
        const claims = { iss: issuer, aud: clientId, sub: 'viewer', nonce, exp: Math.floor(Date.now() / 1000) + 300 };
        return [encode({ alg: 'RS256' }), encode(claims), 'test'].join('.');
    });
});

function simulate(reply: unknown, status = 200) {
    const controller = new AbortController();
    const popup = { closed: false, close: vi.fn(), location: { href: 'about:blank' } };
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(reply, { status }));
    const client = createRelayerClient({ relayerUrl: env.relayerUrl, fetch: fetcher, signal: controller.signal });
    const view = vi.fn(async () => { throw new Error('unexpected_rpc'); });
    const input = { config, client, popup, view, redirectUri: 'https://app.test', signal: controller.signal };
    return { controller, input, fetcher };
}

describe('private ticket sessions', () => {
    it('refuses incomplete configurations, mixed checkout and accidental public fallback', () => {
        expect(config.gateAccountId).toBe('private:v1');
        for (const invalid of [{ privateLogin: 'tru' }, { privateLogin: undefined }, { fingerprint: undefined },
            { fingerprint: 'short' }, { cryptoRail: undefined }, { cryptoRail: 'on' }, { auth: { ...auth, network: 'mainnet' as const } }]) {
            expect(v2Config({ ...env, gateAccountId: 'gate.testnet', ...invalid })).toBeNull();
        }
    });

    it('recovers the same ticket with fresh browser proof and no account lookup, CKD or setup', async () => {
        const { input, fetcher } = simulate({ ticket_key: '2c'.repeat(32), device_session: '3'.repeat(64) });
        const run = (device: string) => privateSignIn({ ...input, deviceKeyHash: async () => device, prompt: 'login' });
        const one = await run('4'.repeat(64));
        const two = await run('5'.repeat(64));
        expect(ticketKey(deriveRootKey(one.ckdKey), 3).ticketId).toBe(ticketKey(deriveRootKey(two.ckdKey), 3).ticketId);
        expect(one.accountId).not.toBe(two.accountId);
        expect(one.viewerOnly).toBe(true);
        expect(input.view).not.toHaveBeenCalled();
        expect(fetcher).toHaveBeenCalledTimes(2);
        for (const [url, init] of fetcher.mock.calls) {
            expect(url).toBe(env.relayerUrl + '/v1/private-login');
            expect(init).toMatchObject({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error' });
        }
        const [a, b] = vi.mocked(loginWithNonce).mock.calls;
        expect(a[1].nonce).toMatch(/^yt-private-v1-[a-f0-9]{64}$/);
        expect(b[1].nonce).not.toBe(a[1].nonce);
        expect(b[1]).toMatchObject({ prompt: 'login', maxAge: 0 });
    });

    it('scans both generations after rotation and reserves new indices only under the new root', async () => {
        const first = '3'.repeat(64), second = '4'.repeat(64);
        const { input } = simulate({ ticket_key_v1: first, ticket_key_v2: second });
        const login = await privateSignIn(input);
        expect(login.gateKeys.map(item => item.gateAccountId)).toEqual(['private:v2', 'private:v1']);
        const old = ticketKey(deriveRootKey(new Uint8Array(32).fill(0x33)), 3);
        const active = ticketKey(deriveRootKey(login.ckdKey), 0);
        expect(active.ticketId).toBe(ticketKey(deriveRootKey(new Uint8Array(32).fill(0x44)), 0).ticketId);
        const lookup = (id: string) => {
            const item = [old, active].find(key => key.ticketId === id);
            return item ? { ticket_id: id, ticket_public_key: item.publicKey, publication_id: 'film', creator_id: 'artist.testnet',
                status: 'watched', rail: 'card', gross_usdc_micro: '0', purchased_at_ms: '1', device_epoch: 0, devices: [] } : null;
        };
        const view = (async (_market, method, args) => method === 'get_tickets'
            ? (args.ticket_ids as string[]).map(lookup) : lookup(String(args.ticket_id))) as ViewContract;
        const library = await findOwnedTickets(view, config.marketContractId, login.gateKeys);
        expect(library.tickets.map(row => row.ticket.ticket_id)).toEqual([active.ticketId, old.ticketId]);
        expect(library.nextIndex).toBe(1);
        for (const reply of [{ ticket_key_v2: second }, { ticket_key_v1: first },
            { ticket_key_v1: first, ticket_key_v2: first }, { ticket_key: first, ticket_key_v1: first, ticket_key_v2: second }]) {
            await expect(privateSignIn(simulate(reply).input)).rejects.toThrow('relayer_failed');
        }
    });

    it('requires the device session and rejects a mismatched Studio identity before any account read', async () => {
        const { input } = simulate({ ticket_key: '2c'.repeat(32) });
        await expect(privateSignIn({ ...input, deviceKeyHash: async () => 'a'.repeat(64) })).rejects.toThrow('relayer_failed');
        await expect(privateSignIn({ ...input, expectedKey: new Uint8Array(32), creator: true })).rejects.toThrow('account_changed');
        expect(input.view).not.toHaveBeenCalled();
    });

    it('stops on error, cancellation or a malformed response without a second request', async () => {
        for (const status of [200, 202, 503]) {
            const { input, fetcher } = simulate({ ticket_key: 'bad' }, status);
            await expect(privateSignIn(input)).rejects.toThrow();
            expect(fetcher).toHaveBeenCalledOnce();
            expect(input.popup.close).toHaveBeenCalled();
        }
        const { controller, input, fetcher } = simulate({});
        const login = privateSignIn(input);
        controller.abort();
        await expect(login).rejects.toThrow();
        expect(fetcher).not.toHaveBeenCalled();
    });
});
