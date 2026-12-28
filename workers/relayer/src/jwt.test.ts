import { describe, expect, it, vi } from 'vitest';
import { ckdGateNonce, createJwtVerifier, identityHash } from './jwt';

const ISSUER = 'https://login.testnet.fast-auth.com/';
const CLIENT = 'client-1';
const NOW = 1_791_360_000_000;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const encode = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

async function keyPair(kid: string) {
    const pair = await crypto.subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true, ['sign', 'verify'],
    ) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey;
    return { kid, privateKey: pair.privateKey, jwk: { kty: 'RSA', kid, n: jwk.n, e: jwk.e, alg: 'RS256', use: 'sig' } };
}

async function sign(key: { kid: string; privateKey: CryptoKey }, claims: Record<string, unknown>, header: Record<string, unknown> = {}) {
    const signing = `${encode({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header })}.${encode(claims)}`;
    const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(signing)));
    return `${signing}.${b64url(signature)}`;
}

const claims = (extra: Record<string, unknown> = {}) => ({
    iss: ISSUER, aud: CLIENT, sub: 'google-oauth2|42', iat: NOW / 1000 - 10, exp: NOW / 1000 + 600, nonce: 'n', ...extra,
});

describe('id_token verification', () => {
    it('shares one cold key read but verifies each caller, including a separate guard audience', async () => {
        const key = await keyPair('k1');
        const wrong = await keyPair('k1');
        const fetcher = vi.fn(async () => Response.json({ keys: [key.jwk] }));
        const verify = createJwtVerifier({ issuer: ISSUER, clientId: CLIENT, fetch: fetcher, now: () => NOW });
        const tokens = await Promise.all([
            sign(key, claims({ sub: 'viewer-one', nonce: 'a' })),
            sign(key, claims({ sub: 'viewer-two', nonce: 'b' })),
            sign(key, claims({ aud: 'guard', azp: CLIENT, fatxn: [3, 5] })),
            sign(wrong, claims()), sign(key, claims({ exp: NOW / 1000 })), sign(key, claims({ aud: 'foreign' })),
        ]);
        const results = await Promise.allSettled(tokens.map((token, i) =>
            verify(token, i === 2 ? { audience: 'guard' } : {})));
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(results[0]).toMatchObject({ status: 'fulfilled', value: { sub: 'viewer-one', nonce: 'a', fatxn: null } });
        expect(results[1]).toMatchObject({ status: 'fulfilled', value: { sub: 'viewer-two', nonce: 'b', fatxn: null } });
        expect(results[2]).toMatchObject({ status: 'fulfilled', value: { fatxn: Uint8Array.from([3, 5]) } });
        for (const result of results.slice(3)) expect(result).toMatchObject({ status: 'rejected', reason: new Error('invalid_token') });
    });

    it('coalesces forced rotation and TTL expiry, including unknown key IDs', async () => {
        const old = await keyPair('k1');
        const current = await keyPair('k2');
        let now = NOW;
        let keys = [old.jwk];
        const fetcher = vi.fn(async () => Response.json({ keys }));
        const verify = createJwtVerifier({ issuer: ISSUER, clientId: CLIENT, fetch: fetcher, now: () => now });
        const value = claims({ exp: NOW / 1000 + 3600 });
        const before = await sign(old, value);
        const after = await sign(current, value);
        const unknown = await sign(current, value, { kid: 'missing' });
        await verify(before);
        keys = [current.jwk];
        now += 59_999;
        await expect(verify(after)).rejects.toThrow('invalid_token');
        expect(fetcher).toHaveBeenCalledTimes(1);
        now++;
        const rotated = await Promise.allSettled([verify(unknown), ...Array.from({ length: 32 }, () => verify(after))]);
        expect(rotated[0].status).toBe('rejected');
        expect(rotated.slice(1).every(r => r.status === 'fulfilled')).toBe(true);
        expect(fetcher).toHaveBeenCalledTimes(2);
        await expect(verify(before)).rejects.toThrow('invalid_token');
        now += 600_000;
        await Promise.all(Array.from({ length: 32 }, () => verify(after)));
        expect(fetcher).toHaveBeenCalledTimes(3);
    });

    it('shares one retry, rejects all waiters on failure and allows a later recovery', async () => {
        const key = await keyPair('k1');
        const token = await sign(key, claims());
        let outage = true;
        const fetcher = vi.fn(async () => outage ? new Response(null, { status: 503 }) : Response.json({ keys: [key.jwk] }));
        const verify = createJwtVerifier({ issuer: ISSUER, clientId: CLIENT, fetch: fetcher, now: () => NOW });
        const results = await Promise.allSettled(Array.from({ length: 16 }, () => verify(token)));
        expect(results.every(r => r.status === 'rejected' && r.reason.message === 'jwks_unavailable')).toBe(true);
        expect(fetcher).toHaveBeenCalledTimes(2);
        outage = false;
        await expect(verify(token)).resolves.toMatchObject({ iss: ISSUER });
        expect(fetcher).toHaveBeenCalledTimes(3);
    });

    it('isolates overlapping verifier instances even for the same key ID', async () => {
        const [one, two] = await Promise.all([keyPair('shared'), keyPair('shared')]);
        const otherIssuer = 'https://other.invalid/';
        const fetcher = vi.fn(async (url: RequestInfo | URL) =>
            Response.json({ keys: [String(url).startsWith(ISSUER) ? one.jwk : two.jwk] }));
        const config = { clientId: CLIENT, fetch: fetcher, now: () => NOW };
        const first = createJwtVerifier({ ...config, issuer: ISSUER });
        const second = createJwtVerifier({ ...config, issuer: otherIssuer });
        const [a, b] = await Promise.all([sign(one, claims()), sign(two, claims({ iss: otherIssuer }))]);
        const identities = await Promise.all([first(a), second(b)]);
        expect(identities.map(identity => identity.iss)).toEqual([ISSUER, otherIssuer]);
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('does not use expired keys when a shared refresh is throttled', async () => {
        const key = await keyPair('k1');
        const token = await sign(key, claims({ exp: NOW / 1000 + 3600 }));
        const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ keys: [key.jwk] }))
            .mockImplementation(async () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
        let now = NOW;
        const verify = createJwtVerifier({ issuer: ISSUER, clientId: CLIENT, fetch: fetcher, now: () => now });
        await verify(token);
        now += 600_000;
        const results = await Promise.allSettled([verify(token), verify(token)]);
        expect(results.every(r => r.status === 'rejected' && r.reason.message === 'jwks_unavailable')).toBe(true);
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('accepts a signed token for this issuer and client and refetches keys once on an unknown kid', async () => {
        const first = await keyPair('k1');
        const second = await keyPair('k2');
        let keys = [first.jwk];
        let now = NOW;
        const fetcher = vi.fn(async () => Response.json({ keys }));
        const verify = createJwtVerifier({ issuer: ISSUER, clientId: CLIENT, fetch: fetcher as unknown as typeof fetch, now: () => now });
        await expect(verify(await sign(first, claims()))).resolves.toEqual({ iss: ISSUER, sub: 'google-oauth2|42', exp: NOW / 1000 + 600, iat: NOW / 1000 - 10, nonce: 'n', fatxn: null });
        expect(String(fetcher.mock.calls[0]![0 as never])).toBe(`${ISSUER}.well-known/jwks.json`);
        // The Workers runtime at this compatibility date throws on a `cache` field.
        expect(fetcher.mock.calls[0]![1 as never]).not.toHaveProperty('cache');
        keys = [first.jwk, second.jwk];
        now += 61_000;
        await expect(verify(await sign(second, claims({ nonce: undefined, iat: now / 1000 })))).resolves.toMatchObject({ nonce: null });
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it.each(['timeout', '503', '429'])('recovers one temporary signing key read failure (%s)', async reason => {
        const key = await keyPair('k1');
        const fetcher = vi.fn().mockImplementationOnce(async () => {
            if (reason === 'timeout') throw new DOMException('timeout', 'TimeoutError');
            return new Response(null, { status: Number(reason) });
        }).mockResolvedValueOnce(Response.json({ keys: [key.jwk] }));
        const verify = createJwtVerifier({ issuer: ISSUER, clientId: CLIENT, fetch: fetcher, now: () => NOW });
        await expect(verify(await sign(key, claims()))).resolves.toMatchObject({ iss: ISSUER });
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('recovers a timeout during signing key body delivery', async () => {
        const key = await keyPair('k1');
        const interrupted = new ReadableStream({ start(controller) {
            controller.error(new DOMException('timeout', 'TimeoutError'));
        } });
        const fetcher = vi.fn().mockResolvedValueOnce(new Response(interrupted)).mockResolvedValueOnce(Response.json({ keys: [key.jwk] }));
        const verify = createJwtVerifier({ issuer: ISSUER, clientId: CLIENT, fetch: fetcher, now: () => NOW });
        await expect(verify(await sign(key, claims()))).resolves.toMatchObject({ iss: ISSUER });
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('bounds a persistent key service outage without accepting the token', async () => {
        const fetcher = vi.fn().mockRejectedValue(new TypeError('network'));
        const verify = createJwtVerifier({ issuer: ISSUER, clientId: CLIENT, fetch: fetcher, now: () => NOW });
        await expect(verify(await sign(await keyPair('k1'), claims()))).rejects.toThrow('jwks_unavailable');
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('limits forced JWKS refreshes for unknown key ids', async () => {
        const key = await keyPair('k1');
        const stranger = await keyPair('kx');
        let now = NOW;
        const fetcher = vi.fn(async () => Response.json({ keys: [key.jwk] }));
        const verify = createJwtVerifier({ issuer: ISSUER, clientId: CLIENT, fetch: fetcher as unknown as typeof fetch, now: () => now });
        await verify(await sign(key, claims()));
        for (let i = 0; i < 5; i += 1) await expect(verify(await sign(stranger, claims()))).rejects.toThrow('invalid_token');
        expect(fetcher).toHaveBeenCalledTimes(1);
        now += 61_000;
        await expect(verify(await sign(stranger, claims()))).rejects.toThrow('invalid_token');
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('rejects forged, foreign, expired and malformed tokens', async () => {
        const key = await keyPair('k1');
        const other = await keyPair('k1');
        const verify = createJwtVerifier({ issuer: ISSUER, clientId: CLIENT, now: () => NOW,
            fetch: (async () => Response.json({ keys: [key.jwk] })) as unknown as typeof fetch });
        const bad = [
            await sign(other, claims()),
            await sign(key, claims({ iss: 'https://evil.example/' })),
            await sign(key, claims({ aud: 'other' })),
            await sign(key, claims({ aud: [CLIENT, 'other'] })),
            await sign(key, claims({ azp: 'other' })),
            await sign(key, claims({ exp: NOW / 1000 })),
            await sign(key, claims({ nbf: NOW / 1000 + 60 })),
            await sign(key, claims({ sub: 'a#b' })),
            await sign(key, claims({ sub: 'ü'.repeat(129) })),
            await sign(key, claims(), { alg: 'HS256' }),
            await sign(key, claims(), { kid: 'missing' }),
            'a.b',
            `${await sign(key, claims())}x`.replace(/\.[^.]+$/, '.!!'),
        ];
        for (const token of bad) await expect(verify(token)).rejects.toThrow('invalid_token');
    });

    it('hashes identities and computes the ckd-gate nonce', async () => {
        expect(await identityHash({ iss: ISSUER, sub: 'a' })).toMatch(/^[0-9a-f]{64}$/);
        expect(await identityHash({ iss: ISSUER, sub: 'a' })).not.toBe(await identityHash({ iss: ISSUER, sub: 'b' }));
        const expected = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('ckd-gate|g.testnet|p1|p2'))));
        expect(await ckdGateNonce('g.testnet', 'p1', 'p2')).toBe(expected);
    });
});
