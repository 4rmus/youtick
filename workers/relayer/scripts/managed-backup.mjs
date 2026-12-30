// Offline only. Pass decoded 32-byte Buffers and a separately trusted deployment
// record. Callers own their input buffers and must clear any returned root.
import { createHash, randomBytes, subtle } from 'node:crypto';

const fingerprint = value => createHash('sha256').update(value).digest('hex');
const validKey = key => Buffer.isBuffer(key) && key.length === 32 && !key.every(byte => byte === key[0]);
const hex = (text, length) => typeof text === 'string' && text.length === length && /^[a-f0-9]+$/.test(text);
function check(ok) {
    if (!ok) throw new Error('managed_backup_invalid');
}

function parameters(wrappingKey, scope, iv, operation) {
    const { network, market, issuer, clientId, fingerprint: pin, purpose } = scope;
    check((network === 'testnet' || network === 'mainnet') && hex(pin, 64)
        && typeof market === 'string' && /^(?=.{2,64}$)[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(market)
        && typeof issuer === 'string' && typeof clientId === 'string');
    // Preserve the original authenticated scope for existing broker backups.
    let domain = 'youtick.private.backup.v1';
    if (purpose === 'google-studio' || purpose === 'direct-card-v1' || purpose === 'direct-card-v2') {
        check(network === 'testnet' && market.endsWith('.testnet') && issuer === 'https://accounts.google.com'
            && /^[0-9]+-[A-Za-z0-9_-]{1,128}\.apps\.googleusercontent\.com$/.test(clientId));
        domain = purpose === 'google-studio' ? 'youtick.google.studio.backup.v1' : 'youtick.' + purpose + '.backup.v1';
    } else {
        check(purpose === undefined && /^https:\/\/[a-z0-9.-]+\/$/.test(issuer) && /^[A-Za-z0-9_-]{1,128}$/.test(clientId));
    }
    check(validKey(wrappingKey) && fingerprint(wrappingKey) !== pin && !wrappingKey.equals(Buffer.from(pin, 'hex')));
    const additionalData = Buffer.from(JSON.stringify([domain, network, market, issuer, clientId, pin]));
    const key = subtle.importKey('raw', wrappingKey, 'AES-GCM', false, [operation]);
    return { key, algorithm: { name: 'AES-GCM', iv, additionalData, tagLength: 128 } };
}

export async function sealRoot(root, wrappingKey, scope) {
    check(validKey(root) && fingerprint(root) === scope.fingerprint);
    const iv = randomBytes(12);
    const { key, algorithm } = parameters(wrappingKey, scope, iv, 'encrypt');
    const copy = Buffer.from(root);
    try {
        const sealed = await subtle.encrypt(algorithm, await key, copy);
        return { version: 1, iv: iv.toString('hex'), body: Buffer.from(sealed).toString('hex') };
    } finally {
        copy.fill(0);
    }
}

export async function restoreRoot(envelope, wrappingKey, scope) {
    check(envelope && Object.keys(envelope).sort().join() === 'body,iv,version'
        && envelope.version === 1 && hex(envelope.iv, 24) && hex(envelope.body, 96));
    const pin = scope.fingerprint;
    const { key, algorithm } = parameters(wrappingKey, scope, Buffer.from(envelope.iv, 'hex'), 'decrypt');
    const body = Buffer.from(envelope.body, 'hex');
    const root = Buffer.from(await subtle.decrypt(algorithm, await key, body));
    if (!validKey(root) || fingerprint(root) !== pin) {
        root.fill(0);
        throw new Error('managed_backup_invalid');
    }
    return root;
}

// Keep the previous envelope until a separate restore drill succeeds.
export async function rewrapRoot(envelope, previous, next, scope) {
    check(validKey(next) && validKey(previous) && !previous.equals(next));
    const record = { ...scope };
    const replacement = Buffer.from(next);
    let root;
    try {
        root = await restoreRoot(envelope, previous, record);
        return await sealRoot(root, replacement, record);
    } finally {
        root?.fill(0);
        replacement.fill(0);
    }
}
