import { createJwtVerifier } from '../jwt';

// Only a reviewed build may select a client, issuer key and the ordered claim
// lengths of the deployed viewer circuit. Neither a login nor JWKS selects them.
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

export function matchesLayout(profile: GoogleProfile, hidden: Record<string, string>) {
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

export async function verifyGoogleLogin(profile: GoogleProfile, token: string, nonce: string, fetcher = fetch) {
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
    // A live directory can revoke the circuit key, but cannot introduce one.
    const response = await fetcher('https://www.googleapis.com/oauth2/v3/certs', {
        redirect: 'manual', signal: AbortSignal.timeout(5000),
    });
    requireLogin(response.status === 200);
    const { keys } = await response.json<{ keys: Record<string, unknown>[] }>();
    requireLogin(Array.isArray(keys));
    const matches = keys.filter(key => key?.kid === kid);
    requireLogin(matches.length === 1 && Object.entries(pinned).every(([name, value]) => matches[0][name] === value));
    return { nonce, signature, hidden };
}
