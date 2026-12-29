import { fingerprint, googleKeys } from './jwks';
import { createJwtVerifier } from '../jwt';

// The reviewed build fixes the client and claim layout. Only a published
// Google key also approved by the on-chain quorum can fill the other fields.
export interface GoogleProfile {
    readonly clientId: string;
    readonly kid: string;
    readonly modulus: string;
    readonly header: string;
    readonly fields: readonly { readonly name: string; readonly size: number }[];
}

const issuer = 'https://accounts.google.com';
const encode = (s: string) => btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
function requireLogin(ok: unknown): asserts ok {
    if (!ok) throw new Error('recovery_unavailable');
}

function canonical(part: string): Record<string, unknown> {
    const data = JSON.parse(atob(part.replaceAll('-', '+').replaceAll('_', '/')));
    requireLogin(data && typeof data === 'object' && !Array.isArray(data) && encode(JSON.stringify(data)) === part);
    return data;
}

export function matchesLayout(profile: Pick<GoogleProfile, 'fields'>, hidden: Record<string, string>) {
    const names = new Set<string>();
    for (const { name, size } of profile.fields) {
        if (names.has(name)) return false;
        names.add(name);
        if (['iss', 'aud', 'azp', 'nonce'].includes(name)) {
            if (size !== 0) return false;
            continue;
        }
        const value = hidden[name];
        if (!Object.hasOwn(hidden, name) || typeof value !== 'string' || value.length !== size) return false;
        if (name === 'sub') {
            if (!/^[0-9]{1,32}$/.test(value)) return false;
        } else if (['iat', 'exp', 'nbf', 'auth_time'].includes(name)) {
            if (!/^[1-9][0-9]{9}$/.test(value)) return false;
        } else if (!['sid', 'jti', 'at_hash', 'c_hash'].includes(name) || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) return false;
    }
    return ['iss', 'aud', 'nonce', 'sub', 'iat', 'exp'].every(name => names.has(name))
        && Object.keys(hidden).length === profile.fields.filter(field => field.size > 0).length;
}

async function signedLogin(profile: GoogleProfile, token: string, nonce: string) {
    const { kid, clientId, modulus } = profile;
    requireLogin(/^[a-f0-9]{40}$/.test(kid) && /^[0-9]{4,24}-[a-z0-9_-]{4,96}\.apps\.googleusercontent\.com$/.test(clientId)
        && /^[A-Za-z0-9_-]{342}$/.test(modulus) && /^[A-Za-z0-9_-]{43}$/.test(nonce));
    const pinned = { kty: 'RSA', alg: 'RS256', use: 'sig', kid, n: modulus, e: 'AQAB' };
    const verify = createJwtVerifier({ issuer, clientId, fetch: async () => Response.json({ keys: [pinned] }) });
    const identity = await verify(token);
    const [head, body, signature] = token.split('.');
    requireLogin(identity.nonce === nonce && head === profile.header && /^[A-Za-z0-9_-]{341}[AQgw]$/.test(signature));
    const header = canonical(head);
    requireLogin(header.kid === kid && header.typ === 'JWT' && header.alg === 'RS256' && Object.keys(header).length === 3);
    const claims = canonical(body);
    requireLogin(claims.iss === issuer && claims.aud === clientId && (!Object.hasOwn(claims, 'azp') || claims.azp === clientId));
    const hidden: Record<string, string> = Object.create(null);
    const names = Object.keys(claims);
    requireLogin(names.length === profile.fields.length && names.every((name, i) => name === profile.fields[i].name));
    for (const [name, value] of Object.entries(claims)) {
        if (['iss', 'aud', 'azp', 'nonce'].includes(name)) continue;
        if (['iat', 'exp', 'nbf', 'auth_time'].includes(name)) requireLogin(Number.isSafeInteger(value));
        else requireLogin(typeof value === 'string');
        hidden[name] = String(value);
    }
    requireLogin(matchesLayout(profile, hidden));
    const now = Math.floor(Date.now() / 1000);
    const iat = Number(hidden.iat);
    requireLogin(iat <= now && iat > now - 300 && Number(hidden.exp) > now + 120
        && (!hidden.nbf || Number(hidden.nbf) <= iat) && (!hidden.auth_time || Number(hidden.auth_time) <= iat));
    return { nonce, signature, hidden };
}

// A directory entry can only be used if both final RPC reads agree with
// the quorum-approved fingerprint. Require the exact JOSE encoding proved.
export async function rotatingLogin(profile: Pick<GoogleProfile, 'clientId' | 'fields'>, token: string,
    nonce: string, approved: readonly string[], fetcher = fetch) {
    const { kid } = canonical(token.split('.')[0]);
    requireLogin(typeof kid === 'string' && /^[0-9a-f]{40}$/.test(kid));
    const header = encode(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
    requireLogin(token.startsWith(header + '.'));
    const key = (await googleKeys(fetcher)).find(jwk => jwk.kid === kid);
    requireLogin(key && approved.includes(await fingerprint(kid, key.n)));
    const login = await signedLogin({ ...profile, kid, modulus: key.n, header }, token, nonce);
    return { ...login, kid, modulus: key.n };
}
