// A Studio authorization is never a wallet signature. The caller supplies canonical base58 codecs.
export const STUDIO_DOMAIN = 'youtick.studio.v1';

export function studioMessage(network: string, market: string, purpose: 'register' | 'screening' | 'report' | 'playback',
    creator: string, digest: string) {
    return [STUDIO_DOMAIN, network, market, purpose, creator, digest].join('\n');
}

export interface StudioPlayback {
    creator: string;
    publication: string;
    generation: number;
    nonce: string;
    expires_at_ms: number;
}

export function studioPlaybackMessage(network: string, market: string, bridge: string, origin: string, input: StudioPlayback) {
    return studioMessage(network, market, 'playback', input.creator, JSON.stringify([
        bridge, origin, input.publication, input.generation, input.nonce, input.expires_at_ms,
    ]));
}

export async function studioCreator(publicKey: string) {
    const bytes = new TextEncoder().encode(STUDIO_DOMAIN + '|' + publicKey);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
}

interface StudioSignature {
    publicKey: unknown; message: string; signature: unknown;
    decode: (text: string) => Uint8Array; encode: (bytes: Uint8Array) => string;
}

export async function studioSignature(input: StudioSignature) {
    const { publicKey, signature, message } = input;
    if (typeof publicKey !== 'string' || !/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(publicKey)
        || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
    try {
        const raw = input.decode(publicKey.slice(8));
        if (raw.length !== 32 || input.encode(raw) !== publicKey.slice(8)) return false;
        const key = await crypto.subtle.importKey('raw', raw as BufferSource, 'Ed25519', false, ['verify']);
        const bytes = atob(signature);
        return btoa(bytes) === signature && await crypto.subtle.verify('Ed25519', key,
            Uint8Array.from(bytes, c => c.charCodeAt(0)), new TextEncoder().encode(message));
    } catch { return false; }
}

// After rotation the original hash identifies the artist, not the current signing key.
// Protected readers must supply a final Market resolver. Never fall back on lookup failure.
export async function studioProof(input: StudioSignature & {
    creator: string;
    resolve: (publicKey: string) => Promise<string | null>;
}) {
    if (typeof input.publicKey !== 'string' || !await studioSignature(input)) return false;
    const owner = await input.resolve(input.publicKey);
    return typeof owner === 'string' && /^[0-9a-f]{64}$/.test(owner) && owner === input.creator;
}
