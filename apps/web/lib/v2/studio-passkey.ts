import { ed25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { baseDecode, baseEncode } from 'near-api-js';
import { STUDIO_DOMAIN, studioCreator } from '../../../../protocol/youtick-market-v2/direct-studio';
import { base64Encode } from '../crypto/codec';
import type { V2Config } from './config';
import { withRecoveryPasskey } from './direct-login';

type Action =
    | { kind: 'enroll'; current: string; expires: string }
    | { kind: 'recover'; current: string; next: string; epoch: number; expectedRecoveryKey: string; expires: string };

const bytes = (text: string) => new TextEncoder().encode(text);

function checkKey(key: string) {
    if (typeof key !== 'string' || !/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(key)) throw new Error('studio_scope_mismatch');
    const raw = baseDecode(key.slice(8));
    if (baseEncode(raw) !== key.slice(8) || !ed25519.utils.isValidPublicKey(raw, false)) throw new Error('studio_scope_mismatch');
}

function checkExpiry(expires: string) {
    const ttl = Number(expires) - Date.now();
    if (typeof expires !== 'string' || !/^[1-9][0-9]{12}$/.test(expires) || ttl <= 0 || ttl > 300_000) {
        throw new Error('signature_expired');
    }
}

// A passkey unlocks a recovery-only signer. The current browser key and ticket keys never enter the KDF.
export async function signStudioRecovery(config: V2Config, userId: string, creatorId: string, action: Action, signal: AbortSignal) {
    signal.throwIfAborted();
    const intent = { ...action };
    const { network } = config.auth;
    const market = config.marketContractId;
    const origin = location.origin;
    if (!config.direct || network !== 'testnet' || !/^(?=.{2,64}$)[a-z0-9]+(?:[._-][a-z0-9]+)*\.testnet$/.test(market)
        || ![userId, creatorId].every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id))) throw new Error('studio_scope_mismatch');
    checkExpiry(intent.expires);
    checkKey(intent.current);
    if (intent.kind === 'enroll') {
        if (await studioCreator(intent.current) !== creatorId) throw new Error('studio_scope_mismatch');
    } else {
        if (intent.kind !== 'recover' || !Number.isSafeInteger(intent.epoch) || intent.epoch < 0 || intent.epoch >= 0xffffffff
            || intent.next === intent.current) throw new Error('studio_scope_mismatch');
        checkKey(intent.next);
        checkKey(intent.expectedRecoveryKey);
    }
    const salt = sha256(bytes(JSON.stringify(['youtick.studio.prf.v1', origin, network, market, userId, creatorId])));
    return withRecoveryPasskey(config, userId, salt, signal, output => {
        checkExpiry(intent.expires);
        if (config.marketContractId !== market || location.origin !== origin) throw new Error('studio_scope_mismatch');
        const seed = hkdf(sha256, output, salt, bytes('youtick.studio.recovery.ed25519.v1'), 32);
        try {
            const publicKey = 'ed25519:' + baseEncode(ed25519.getPublicKey(seed));
            if (publicKey === intent.current || (intent.kind === 'recover'
                && (publicKey !== intent.expectedRecoveryKey || publicKey === intent.next))) throw new Error('recovery_key_mismatch');
            const fields = intent.kind === 'enroll'
                ? ['enroll_studio_recovery', creatorId, intent.current, publicKey, intent.expires]
                : ['recover_studio', creatorId, String(intent.epoch), intent.current, intent.next, intent.expires];
            const message = [STUDIO_DOMAIN, network, market, ...fields].join('\n');
            return { publicKey, signature: base64Encode(ed25519.sign(bytes(message), seed)), message };
        } finally { seed.fill(0); }
    });
}
