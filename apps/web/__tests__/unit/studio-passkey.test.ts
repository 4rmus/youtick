import { createHash, hkdfSync } from 'node:crypto';
import { baseEncode, KeyPair, PublicKey } from 'near-api-js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginDirectLogin, finishDirectLogin } from '@/lib/v2/direct-login';
import { v2Config } from '@/lib/v2/config';
import { signStudioRecovery } from '@/lib/v2/studio-passkey';

vi.unmock('near-api-js');
vi.mock('@/lib/v2/device-key', () => ({ loadDeviceKey: async () => ({ sessionPublicKey: 'fixture' }) }));

const scope = { market: 'market.testnet', fingerprint: 'c'.repeat(64) };
const config = v2Config({ marketContractId: scope.market, fingerprint: scope.fingerprint, bridgeUrl: 'https://bridge.test',
    relayerUrl: 'https://relayer.test', directLogin: 'true', deviceLink: 'true', network: 'testnet',
    googleClientId: '123-local.apps.googleusercontent.com' })!;
const user = '1'.repeat(64);
const current = KeyPair.fromRandom('ed25519').getPublicKey().toString();
const next = KeyPair.fromRandom('ed25519').getPublicKey().toString();
const creator = createHash('sha256').update('youtick.studio.v1|' + current).digest('hex');
const secret = () => new Uint8Array(32).fill(47);
const verification = { ...scope, account_id: user, studio_verified: true };
const grant = { account_id: user, device_session: '2'.repeat(64), link_token: null, ticket_key: '3'.repeat(64) };
const enroll = () => ({ kind: 'enroll' as const, current, expires: String(Date.now() + 180_000) });
const fetcher = vi.fn<typeof fetch>();
const get = vi.fn();
const create = vi.fn();
const signal = new AbortController().signal;
const raw = () => new Uint8Array([1, 2, 3]).buffer;

class SyntheticCredential {
    id = 'AQID';
    type = 'public-key';
    rawId = raw();
    response = { clientDataJSON: raw(), authenticatorData: raw(), signature: raw(), userHandle: raw(), attestationObject: raw() };
    constructor(readonly output?: Uint8Array) {}
    getClientExtensionResults() { return { prf: { results: { first: this.output } }, other: 'never-forward' }; }
    toJSON() { return { id: this.id, clientExtensionResults: this.getClientExtensionResults() }; }
}

function challenge(register = false) {
    const challenge = 'a'.repeat(43);
    const scopeOptions = register ? { rp: { id: 'app.test', name: 'test' }, user: { id: 'AQID' } } : { rpId: 'app.test' };
    return { ...scope, challenge, verifier: 'b'.repeat(43), options: { challenge, ...scopeOptions } };
}

beforeEach(() => {
    vi.stubGlobal('location', new URL('https://app.test'));
    vi.stubGlobal('PublicKeyCredential', SyntheticCredential);
    Object.assign(window, { PublicKeyCredential: SyntheticCredential });
    vi.stubGlobal('navigator', { credentials: { get, create } });
    vi.stubGlobal('fetch', fetcher);
    let method: string;
    fetcher.mockReset().mockImplementation(async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith('/challenge')) {
            method = body.method;
            return Response.json(challenge(method === 'register'));
        }
        if (String(url).endsWith('/finish')) return Response.json(method === 'studio' ? verification : { ...scope, ...grant });
        throw new Error('unexpected_request');
    });
    get.mockReset().mockImplementation(async () => new SyntheticCredential(secret()));
    create.mockReset().mockImplementation(async () => new SyntheticCredential(secret()));
});

afterEach(() => {
    Reflect.deleteProperty(window, 'PublicKeyCredential');
    vi.unstubAllGlobals();
});

it('never forwards browser extension data, even if toJSON would serialize it', async () => {
    for (const method of ['register', 'passkey'] as const) {
        const step = await beginDirectLogin(config, method, signal);
        if (method === 'register') fetcher.mockResolvedValueOnce(Response.json(challenge(), { status: 202 }));
        await finishDirectLogin(config, step, signal, method === 'register' ? 'create' : 'verify');
        const body = JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body));
        expect(Object.keys(body.credential.clientExtensionResults).length).toBe(0);
        expect(Object.keys(body.credential).sort()).toEqual(['clientExtensionResults', 'id', 'rawId', 'response', 'type']);
    }
    expect(create.mock.calls[0][0].publicKey.extensions).toEqual({ prf: {} });
});

it('signs only the two Studio messages after verification without a second session and wipes PRF output', async () => {
    const output = secret();
    get.mockResolvedValueOnce(new SyntheticCredential(output));
    const init = enroll();
    const first = await signStudioRecovery(config, user, creator, init, signal);
    const salt = createHash('sha256').update(JSON.stringify(['youtick.studio.prf.v1', location.origin, 'testnet', scope.market, user, creator])).digest();
    const expected = hkdfSync('sha256', secret(), salt, 'youtick.studio.recovery.ed25519.v1', 32);
    const expectedKey = 'ed25519:' + baseEncode(ed25519.getPublicKey(new Uint8Array(expected)));
    expect(first.publicKey === expectedKey).toBe(true);
    expect(output.every(byte => byte === 0)).toBe(true);
    const request = get.mock.calls[0][0].publicKey;
    expect(request.userVerification).toBe('required');
    expect(request.rpId).toBe('app.test');
    expect(Buffer.from(request.extensions.prf.eval.first).equals(salt)).toBe(true);
    const rotate = { kind: 'recover' as const, epoch: 0, current, next, expires: init.expires, expectedRecoveryKey: first.publicKey };
    const second = await signStudioRecovery(config, user, creator, rotate, signal);
    expect(second.publicKey === first.publicKey).toBe(true);
    const preamble = ['youtick.studio.v1', 'testnet', scope.market];
    expect(first.message).toBe([...preamble, 'enroll_studio_recovery', creator, current, expectedKey, init.expires].join('\n'));
    expect(second.message).toBe([...preamble, 'recover_studio', creator, '0', current, next, init.expires].join('\n'));
    for (const { signature, message } of [first, second]) {
        const sig = Buffer.from(signature, 'base64');
        const verify = (text: string) => PublicKey.fromString(expectedKey).verify(new TextEncoder().encode(text), sig);
        expect(verify(message)).toBe(true);
        expect(verify(message.replace(creator, user))).toBe(false);
    }
    expect(fetcher.mock.calls.map(([url]) => String(url).split('/').at(-1)))
        .toEqual(['challenge', 'finish', 'challenge', 'finish']);
    for (const [url, init] of fetcher.mock.calls) {
        expect(init).toMatchObject({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error' });
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith('finish')) {
            expect(Object.keys(body).sort()).toEqual(['challenge', 'credential', 'verifier']);
            expect(Object.keys(body.credential.clientExtensionResults)).toEqual([]);
        } else {
            expect(Object.keys(body).sort()).toEqual(['device_key_hash', 'method']);
            expect(body.method).toBe('studio');
        }
    }
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
});

it('rejects wrong-account responses, another passkey and absent PRF before releasing a Studio proof', async () => {
    const output = secret();
    get.mockResolvedValueOnce(new SyntheticCredential(output));
    fetcher.mockResolvedValueOnce(Response.json(challenge()))
        .mockResolvedValueOnce(Response.json({ ...verification, account_id: '4'.repeat(64) }));
    await expect(signStudioRecovery(config, user, creator, enroll(), signal)).rejects.toThrow('account_changed');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(output.every(b => b === 0)).toBe(true);
    const action = { ...enroll(), kind: 'recover' as const, epoch: 1, next, expectedRecoveryKey: next };
    await expect(signStudioRecovery(config, user, creator, action, signal)).rejects.toThrow('recovery_key_mismatch');
    get.mockResolvedValueOnce(new SyntheticCredential());
    await expect(signStudioRecovery(config, user, creator, enroll(), signal)).rejects.toThrow('prf_unavailable');
    get.mockRejectedValueOnce(new DOMException('cancelled', 'NotAllowedError'));
    await expect(signStudioRecovery(config, user, creator, enroll(), signal)).rejects.toThrow('passkey_cancelled');
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('finish'))).toHaveLength(2);
});

it('refuses malformed scope, stale intent, invalid epochs and unbound replacements before user verification', async () => {
    const rotate = { kind: 'recover' as const, epoch: 1, current, next, expectedRecoveryKey: next, expires: enroll().expires };
    for (const intent of [{ ...enroll(), expires: String(Date.now() - 1) }, { ...enroll(), expires: String(Date.now() + 310_000) },
        { ...enroll(), current: next }, { ...rotate, epoch: -1 }, { ...rotate, epoch: 0xffffffff },
        { ...rotate, epoch: 1.2 }, { ...rotate, next: current }, { ...rotate, next: next + '\n' }]) {
        await expect(signStudioRecovery(config, user, creator, intent, signal)).rejects.toThrow();
    }
    await expect(signStudioRecovery({ ...config, marketContractId: 'x.near' }, user, creator, enroll(), signal)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
});

it('refuses partial, mixed and out-of-scope Studio verifications and wipes each output', async () => {
    for (const change of [{ studio_verified: false }, { studio_verified: undefined }, { account_id: undefined },
        { market: 'other.testnet' }, { fingerprint: 'f'.repeat(64) }, { link_token: null }, { ticket_key: grant.ticket_key },
        { device_session: grant.device_session }, { ticket_key_v1: grant.ticket_key }, { ticket_key_v2: grant.ticket_key }]) {
        const output = secret();
        get.mockResolvedValueOnce(new SyntheticCredential(output));
        fetcher.mockResolvedValueOnce(Response.json(challenge())).mockResolvedValueOnce(Response.json({ ...verification, ...change }));
        await expect(signStudioRecovery(config, user, creator, enroll(), signal)).rejects.toThrow('identity_failed');
        expect(output.every(b => b === 0)).toBe(true);
    }
    fetcher.mockResolvedValueOnce(Response.json(challenge())).mockResolvedValueOnce(Response.json(verification, { status: 202 }));
    await expect(signStudioRecovery(config, user, creator, enroll(), signal)).rejects.toThrow('identity_failed');
});

it('aborts after a late verification and wipes secret outputs', async () => {
    const late = new AbortController();
    const output = secret();
    get.mockResolvedValueOnce(new SyntheticCredential(output));
    fetcher.mockResolvedValueOnce(Response.json(challenge())).mockImplementationOnce(async () => {
        late.abort();
        return Response.json(verification);
    });
    await expect(signStudioRecovery(config, user, creator, enroll(), late.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(output.every(b => b === 0)).toBe(true);
});
