import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { v2Config } from '@/lib/v2/config';
import { beginDirectLogin, finishDirectLogin } from '@/lib/v2/direct-login';

vi.mock('@/lib/v2/device-key', () => ({ loadDeviceKey: async () => ({ sessionPublicKey: 'synthetic' }) }));

const client = '123-test.apps.googleusercontent.com';
const scope = { market: 'market.testnet', fingerprint: '4'.repeat(64) };
const config = v2Config({ marketContractId: scope.market, fingerprint: scope.fingerprint, bridgeUrl: 'https://bridge.test',
    relayerUrl: 'https://relayer.test', directLogin: 'true', deviceLink: 'true', network: 'testnet', googleClientId: client })!;
const step = { challenge: 'a'.repeat(43), verifier: 'b'.repeat(43) };
const grant = { account_id: '5'.repeat(64), device_session: '6'.repeat(64), link_token: 't'.repeat(43), ticket_key: '7'.repeat(64) };
const signal = new AbortController().signal;
const fetcher = vi.fn<typeof fetch>();

function google(overrides: Record<string, unknown> = {}) {
    const token = [{ alg: 'RS256' }, {
        iss: 'https://accounts.google.com', nonce: step.challenge, aud: client, exp: Math.floor(Date.now() / 1000) + 120, ...overrides,
    }].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
    return { google: token + '.fixture' };
}

beforeEach(() => {
    fetcher.mockReset();
    vi.stubGlobal('location', new URL('https://app.test'));
    vi.stubGlobal('fetch', fetcher);
});

afterEach(() => vi.unstubAllGlobals());

it('uses the browser-bound challenge once and keeps both key generations in memory', async () => {
    fetcher.mockResolvedValueOnce(Response.json({ ...scope, ...step }))
        .mockResolvedValueOnce(Response.json({ ...scope, ...grant, ticket_key: undefined,
            ticket_key_v1: grant.ticket_key, ticket_key_v2: '8'.repeat(64) }));
    const start = await beginDirectLogin(config, 'google', signal);
    const result = await finishDirectLogin(config, start, signal, google());
    if (!('gateKeys' in result)) throw new Error('expected_completed_login');
    expect(result.gateKeys.map(key => key.gateAccountId)).toEqual(['private:v2', 'private:v1']);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['challenge', 'finish'].map(route => config.relayerUrl + '/v1/identity/' + route));
    expect(Object.keys(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).sort()).toEqual(['device_key_hash', 'method']);
    expect(Object.keys(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).sort()).toEqual(['challenge', 'credential', 'verifier']);
    for (const [, init] of fetcher.mock.calls) {
        expect(init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store' });
    }
});

it('never sends a late popup, expired token, wrong client or wrong issuer to the Worker', async () => {
    for (const change of [{ nonce: 'late' }, { exp: 1 }, { aud: 'old' }, { azp: 'old' }, { iss: 'https://other.test' }]) {
        await expect(finishDirectLogin(config, step, signal, google(change))).rejects.toThrow('identity_failed');
    }
    expect(fetcher).not.toHaveBeenCalled();
});

it('does not accept malformed or mixed grants, an unexpected pending reply, a wrong market or an unpinned root', async () => {
    for (const change of [{ market: 'other.testnet' }, { fingerprint: undefined }, { device_session: '' },
        { account_id: undefined }, { ticket_key_v1: '2'.repeat(64) }, { ticket_key: 'bad' }]) {
        fetcher.mockResolvedValueOnce(Response.json({ ...grant, ...scope, ...change }));
        await expect(finishDirectLogin(config, step, signal, google())).rejects.toThrow('identity_failed');
    }
    fetcher.mockResolvedValueOnce(Response.json({ ...scope, ...step }, { status: 202 }));
    await expect(finishDirectLogin(config, step, signal, google())).rejects.toThrow('identity_failed');
    expect(fetcher).toHaveBeenCalledTimes(7);
});

it('discards a valid grant received after cancellation and never links with a missing session', async () => {
    const controller = new AbortController();
    fetcher.mockImplementationOnce(async () => {
        controller.abort();
        return Response.json({ ...scope, ...grant });
    });
    await expect(finishDirectLogin(config, step, controller.signal, google())).rejects.toMatchObject({ name: 'AbortError' });
    await expect(beginDirectLogin(config, 'link', signal)).rejects.toThrow('identity_failed');
    expect(fetcher).toHaveBeenCalledOnce();
});
