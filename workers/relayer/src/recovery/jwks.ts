// All voters derive the same fixed-length snapshot from Google's complete
// signing set. Only public key fingerprints and signatures go on chain.
import { bytes, digest, hex, utf8, valid } from './salt-store';

const DOMAIN = 'youtick.google-jwks.v1|testnet|yt-viewer-v3.testnet|RS256|65537|';
const SIZE = 265;
const certs = 'https://www.googleapis.com/oauth2/v3/certs';
export const period = (seconds: number) => Math.floor(seconds / 300);
export type SigningKey = { kid: string; n: string; kty: 'RSA'; use: 'sig'; e: 'AQAB'; alg: 'RS256' };
export interface Vote { snapshot: string; signature: string }

function need(condition: unknown): asserts condition {
    if (!condition) throw new Error('issuer_keys_unavailable');
}

export function modulusBytes(n: string) {
    need(typeof n === 'string' && /^[A-Za-z0-9_-]{341}[AQgw]$/.test(n));
    const raw = Uint8Array.from(atob(n.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
    need(raw.length === 256 && raw[0] >= 128 && raw[255] % 2 && raw.some(b => b !== 255));
    return raw;
}

export async function fingerprint(kid: string, n: string) {
    need(valid(kid, 40));
    return hex(await digest(new Uint8Array([...utf8(kid), ...modulusBytes(n)])));
}

export async function googleKeys(fetcher = fetch): Promise<SigningKey[]> {
    const response = await fetcher(certs, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    need(response.status === 200);
    const { keys } = await response.json<{ keys: SigningKey[] }>();
    need(Array.isArray(keys) && keys.length >= 1 && keys.length <= 8);
    const seen = new Set<string>();
    for (const key of keys) {
        need(key?.kty === 'RSA' && key.use === 'sig' && key.alg === 'RS256' && key.e === 'AQAB'
            && valid(key.kid, 40) && !seen.has(key.kid));
        modulusBytes(key.n);
        seen.add(key.kid);
    }
    return keys;
}

export function parseSnapshot(raw: Uint8Array, now: number, publishing = false) {
    need(raw.length === SIZE && raw[8] > 0 && raw[8] <= 8);
    const epoch = Number(new DataView(raw.buffer, raw.byteOffset, 8).getBigUint64(0, true));
    need(epoch > 0 && (epoch === period(now) || (!publishing && epoch === period(now) - 1)));
    const hashes: string[] = [];
    for (let i = 0; i < raw[8]; i++) {
        const hash = hex(raw.slice(9 + 32 * i, 41 + 32 * i));
        need(hash > (hashes.at(-1) ?? '0'.repeat(64)));
        hashes.push(hash);
    }
    need(raw.slice(9 + 32 * hashes.length).every(b => b === 0));
    return { epoch, hashes };
}

function message(raw: Uint8Array) {
    return new Uint8Array([...utf8(DOMAIN), ...raw]);
}

// Each independent operator has one signing key and fetches Google itself.
// No caller can supply a URL, observation time or key set to the HTTP worker.
export async function observe(signer: CryptoKey, now: number, fetcher = fetch): Promise<Vote> {
    const hashes = await Promise.all((await googleKeys(fetcher)).map(k => fingerprint(k.kid, k.n)));
    const raw = new Uint8Array(SIZE);
    new DataView(raw.buffer).setBigUint64(0, BigInt(period(now)), true);
    raw[8] = hashes.length;
    hashes.sort().forEach((hash, i) => raw.set(bytes(hash, 32), 9 + i * 32));
    return { snapshot: hex(raw), signature: hex(new Uint8Array(await crypto.subtle.sign('Ed25519', signer, message(raw)))) };
}

export function voterPins(keys: readonly string[]) {
    need(keys.length === 3 && new Set(keys).size === 3 && keys.every(k => valid(k, 64) && !/^0+$/.test(k)));
    return bytes(keys.join(''), 96);
}

export async function quorum(keys: readonly string[], votes: (Vote | null)[], now: number) {
    voterPins(keys);
    need(votes.length === 3);
    const first = new Map<string, number[]>();
    for (const [i, vote] of votes.entries()) {
        if (!vote) continue;
        try {
            const raw = bytes(vote.snapshot, SIZE);
            parseSnapshot(raw, now, true);
            const key = await crypto.subtle.importKey('raw', bytes(keys[i], 32), 'Ed25519', false, ['verify']);
            const sig = bytes(vote.signature, 64);
            if (!await crypto.subtle.verify('Ed25519', key, sig, message(raw))) continue;
            const matching = first.get(vote.snapshot);
            if (matching) return new Uint8Array([...raw, ...matching, i, ...sig]);
            first.set(vote.snapshot, [i, ...sig]);
        } catch { /* A single invalid or unavailable voter cannot block the other two. */ }
    }
    throw new Error('no_google_quorum');
}
