import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { rotatingLogin } from './google';
import { fingerprint } from './jwks';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const kid = '1'.repeat(40);
const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
const clientId = '100000000001-viewer-testing.apps.googleusercontent.com';
const nonce = randomBytes(32).toString('base64url');
const base64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
const header = base64({ alg: 'RS256', kid, typ: 'JWT' });
const now = Math.floor(Date.now() / 1000);
const claims = { iss: 'https://accounts.google.com', azp: clientId, aud: clientId, sub: '2'.repeat(21),
    nonce, nbf: now - 10, iat: now, exp: now + 3600, jti: 'test123' };
const profile = { clientId, kid, modulus: jwk.n, header,
    fields: Object.entries(claims).map(([name, value]) => ({
        name, size: ['iss', 'aud', 'azp', 'nonce'].includes(name) ? 0 : String(value).length,
    })) };
function login(change = {}, key = privateKey) {
    const text = header + '.' + base64({ ...claims, ...change });
    return text + '.' + sign('RSA-SHA256', Buffer.from(text), key).toString('base64url');
}
const accepted = [await fingerprint(kid,jwk.n)];
const verifyGoogleLogin = (profile, token, nonce, fetcher) => rotatingLogin(profile, token, nonce, accepted, fetcher);
const certs = (keys = [jwk]) => vi.fn(async () => Response.json({ keys }));

it('verifies the signed recipient and exact Google proof layout with a pinned, still published key', async () => {
    const fetcher = certs();
    const result = await verifyGoogleLogin(profile, login(), nonce, fetcher);
    expect(result.hidden.sub === claims.sub && result.nonce === nonce).toBe(true);
    expect(Object.keys(result.hidden)).toEqual(['sub', 'nbf', 'iat', 'exp', 'jti']);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe('https://www.googleapis.com/oauth2/v3/certs');
    expect(options.redirect).toBe('manual');
    expect(options.headers).toBeUndefined();
    expect(options.body).toBeUndefined();
});

it('rejects a foreign signature, replay to a different recipient, stale login, extra claims and changed shape', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const fetcher = certs();
    for (const token of [login({}, other.privateKey), login({ nonce: randomBytes(32).toString('base64url') }),
        login({ iss: 'https://invalid.test' }), login({ aud: 'other' }), login({ azp: 'other' }),
        login({ exp: now }), login({ iat: now - 350 }), login({ nbf: now + 10 }), login({ email: 'extra' }),
        login({ sub: '2'.repeat(20) }), login({ jti: 'different-length' })]) {
        await expect(verifyGoogleLogin(profile, token, nonce, fetcher)).rejects.toThrow();
    }
    // A lookup only contacts the fixed public directory, without the identity.
    for (const [url, init] of fetcher.mock.calls) {
        expect(url).toBe('https://www.googleapis.com/oauth2/v3/certs');
        expect(init.body).toBeUndefined();
    }
});

it('never adopts a replacement key or follows a redirect from the issuer', async () => {
    for (const fetcher of [certs([]), certs([jwk, jwk]), certs([{ ...jwk, n: 'x'.repeat(342) }]),
        async () => Response.redirect('https://invalid.test'), async () => new Response(null, { status: 503 })]) {
        await expect(verifyGoogleLogin(profile, login(), nonce, fetcher)).rejects.toThrow();
    }
});
