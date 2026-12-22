// Scope the OIDC login to this app, market, key version and browser. The random
// verifier stays in memory and is never sent to the OIDC provider.
export interface PrivateBinding {
    network: string;
    market: string;
    origin: string;
    fingerprint: string;
    verifier: string;
    device?: string;
    invite?: boolean;
}

export async function privateNonce(input: PrivateBinding): Promise<string> {
    const data = JSON.stringify(['youtick.private.v1', input.network, input.market, input.origin,
        input.fingerprint, input.verifier, input.device ?? null, !!input.invite]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
    return (input.invite ? 'yt-credit-v1-' : 'yt-private-v1-')
        + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
