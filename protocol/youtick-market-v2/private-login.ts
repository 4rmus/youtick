export const FRESH_LOGIN_MS = 5 * 60_000;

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

// A rotated response intentionally cannot be read as a single v1 key by an old client.
export function privateTicketKeys(value: Record<string, unknown>) {
    const valid = (key: unknown): key is string => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key);
    const { ticket_key, ticket_key_v1, ticket_key_v2 } = value;
    if (ticket_key_v1 === undefined && ticket_key_v2 === undefined && valid(ticket_key)) return { ticket_key };
    if (ticket_key === undefined && valid(ticket_key_v1) && valid(ticket_key_v2) && ticket_key_v1 !== ticket_key_v2) {
        return { ticket_key_v1, ticket_key_v2 };
    }
    return null;
}
