// Private Worker only. No NEAR account key or general-purpose signing endpoint.
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { STUDIO_DOMAIN, studioCreator } from '../../../protocol/youtick-market-v2/direct-studio';
import type { RecoveryEnv } from './managed-recovery';

type Base = { creator_id: string; creator_public_key: string; expires_at_ms: string };
export type GoogleStudioIntent = Base & (
    { action: 'enroll_google_studio' }
    | { action: 'recover_studio'; epoch: number; new_public_key: string; recovery_public_key: string }
);

const utf8 = (text: string) => new TextEncoder().encode(text);
const hex64 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function validKey(value: unknown): value is string {
    if (typeof value !== 'string' || !/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return false;
    try {
        const bytes = base58.decode(value.slice(8));
        if (bytes.length !== 32 || base58.encode(bytes) !== value.slice(8)) return false;
        const point = ed25519.Point.fromBytes(bytes, false);
        return !point.isSmallOrder() && point.isTorsionFree();
    } catch { return false; }
}

export async function parseGoogleIntent(value: unknown, creator: string): Promise<GoogleStudioIntent | null> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !hex64(creator)) return null;
    const { action, creator_id, creator_public_key, expires_at_ms, epoch, new_public_key, recovery_public_key } =
        value as Record<string, unknown>;
    if (creator_id !== creator || !validKey(creator_public_key) || typeof expires_at_ms !== 'string'
        || !/^[1-9][0-9]{12}$/.test(expires_at_ms)) return null;
    const remaining = Number(expires_at_ms) - Date.now();
    if (remaining <= 30_000 || remaining > 300_000) return null;
    const fields = Object.keys(value).sort().join(',');
    if (action === 'enroll_google_studio' && fields === 'action,creator_id,creator_public_key,expires_at_ms'
        && await studioCreator(creator_public_key) === creator) {
        return { action, creator_id, creator_public_key, expires_at_ms };
    }
    if (action !== 'recover_studio' || fields !== 'action,creator_id,creator_public_key,epoch,expires_at_ms,new_public_key,recovery_public_key'
        || typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0 || epoch >= 32
        || !validKey(new_public_key) || !validKey(recovery_public_key)
        || new Set([creator_public_key, new_public_key, recovery_public_key]).size !== 3) return null;
    return { action, creator_id, creator_public_key, expires_at_ms, epoch, new_public_key, recovery_public_key };
}

// Pin both the challenge and its response to the same independently backed-up root.
export async function studioRoot(env: RecoveryEnv) {
    const raw = env.GOOGLE_STUDIO_RECOVERY_KEY_V1;
    const pin = env.GOOGLE_STUDIO_RECOVERY_FINGERPRINT;
    if (env.GOOGLE_STUDIO_RECOVERY_ENABLED !== 'true' || env.DIRECT_LOGIN_ENABLED !== 'true' || env.NEAR_NETWORK !== 'testnet'
        || !hex64(raw) || !hex64(pin) || /^(..)\1{31}$/.test(raw) || raw === pin || raw === env.PRIVATE_TICKET_FINGERPRINT
        || pin === env.PRIVATE_TICKET_FINGERPRINT || raw === env.PRIVATE_TICKET_KEY_V1 || raw === env.PRIVATE_TICKET_KEY_V2) return null;
    const secret = Uint8Array.from(raw.match(/../g)!, byte => parseInt(byte, 16));
    try {
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', secret));
        if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== pin) return null;
        return await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    } finally { secret.fill(0); }
}

// Called only with the intent consumed by DirectIdentity, after exact issuer/subject verification.
export async function approveGoogleStudio(root: CryptoKey, market: string, accountId: string, intent: GoogleStudioIntent) {
    const { action, creator_id, creator_public_key, expires_at_ms } = intent;
    const scope = JSON.stringify(['youtick.google.studio.v1', 'testnet', market, accountId, creator_id]);
    const seed = new Uint8Array(await crypto.subtle.sign('HMAC', root, utf8(scope)));
    try {
        const recovery_public_key = 'ed25519:' + base58.encode(ed25519.getPublicKey(seed));
        if (creator_public_key === recovery_public_key || (action === 'recover_studio'
            && intent.recovery_public_key !== recovery_public_key)) return null;
        const args = action === 'enroll_google_studio' ? [creator_public_key, recovery_public_key]
            : [String(intent.epoch), creator_public_key, intent.new_public_key];
        const message = [STUDIO_DOMAIN, 'testnet', market, action, creator_id, ...args, expires_at_ms].join('\n');
        const signature = btoa(String.fromCharCode(...ed25519.sign(utf8(message), seed)));
        return { studio_google_verified: true, accountId, creator_id, recovery_public_key, signature };
    } finally { seed.fill(0); }
}
