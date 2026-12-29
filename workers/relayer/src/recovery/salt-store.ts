// Adapted from yt-bls-testnet-lab's one-viewer vault. A coordinator serializes
// each account. The archive only receives authenticated ciphertext.
export interface Envelope { iv: string; body: string }
export interface Archive {
    read(id: string): Promise<Envelope | null>;
    create(id: string, envelope: Envelope): Promise<Envelope>;
}

export interface SaltKeys {
    SALT_PRIMARY_KEY: string;
    SALT_BACKUP_KEY: string;
    SALT_INDEX_KEY: string;
    SALT_INDEX_PIN: string;
}

export const utf8 = (value: string) => new TextEncoder().encode(value);
export const hex = (data: Uint8Array) => Array.from(data, b => b.toString(16).padStart(2, '0')).join('');
export const digest = async (value: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', value as BufferSource));
export const valid = (value: unknown, length: number): value is string =>
    typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);

export function bytes(value: string, length: number) {
    if (!valid(value, length * 2)) throw new Error('salt_unavailable');
    return Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16));
}

export function isEnvelope(value: Envelope) {
    return value && Object.keys(value).sort().join() === 'body,iv' && valid(value.iv, 24) && valid(value.body, 96);
}

export async function accountId(keys: SaltKeys, scope: string, subject: string) {
    const raw = bytes(keys.SALT_INDEX_KEY, 32);
    if (hex(await digest(raw)) !== keys.SALT_INDEX_PIN
        || new Set([keys.SALT_INDEX_KEY, keys.SALT_PRIMARY_KEY, keys.SALT_BACKUP_KEY]).size !== 3
        || !valid(keys.SALT_PRIMARY_KEY, 64) || !valid(keys.SALT_BACKUP_KEY, 64)) throw new Error('salt_unavailable');
    const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8(JSON.stringify([scope, subject])))));
}

async function cipher(keys: SaltKeys, id: string, role: 'primary' | 'backup') {
    const raw = bytes(role === 'primary' ? keys.SALT_PRIMARY_KEY : keys.SALT_BACKUP_KEY, 32);
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const additionalData = utf8(JSON.stringify(['youtick.viewer-salt.v1', id, role]));
    return {
        async seal(salt: Uint8Array) {
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, salt as BufferSource);
            return { iv: hex(iv), body: hex(new Uint8Array(encrypted)) };
        },
        async open(record: Envelope) {
            if (!isEnvelope(record)) throw new Error('salt_unavailable');
            const params = { name: 'AES-GCM', iv: bytes(record.iv, 12), additionalData };
            return new Uint8Array(await crypto.subtle.decrypt(params, key, bytes(record.body, 48)));
        },
    };
}

export type Primary = Pick<DurableObjectStorage, 'get' | 'put'>;

// Called under the account's concurrency gate. Persist the primary before
// publishing the backup. A retry after either write always reuses the winner.
export async function openSalt(db: Primary, archive: Archive, keys: SaltKeys, id: string, action: 'enroll' | 'recover') {
    if (!valid(id, 64)) throw new Error('salt_unavailable');
    const primary = await cipher(keys, id, 'primary');
    const backup = await cipher(keys, id, 'backup');
    const local = await db.get<Envelope>('primary');
    const remote = await archive.read(id);
    let salt: Uint8Array | undefined;
    try {
        if (local !== undefined) salt = await primary.open(local);
        if (remote !== null) {
            const copy = await backup.open(remote);
            if (salt) {
                const matches = crypto.subtle.timingSafeEqual(salt as BufferSource, copy);
                copy.fill(0);
                if (!matches) throw new Error('salt_conflict');
            } else salt = copy;
        }
        if (!salt) {
            if (action !== 'enroll' || await db.get('registered') !== undefined) throw new Error('salt_missing');
            salt = crypto.getRandomValues(new Uint8Array(32));
        }
        if (local === undefined) await db.put({ primary: await primary.seal(salt), registered: true });
        if (remote === null) {
            const saved = await archive.create(id, await backup.seal(salt));
            const copy = await backup.open(saved);
            const matches = crypto.subtle.timingSafeEqual(salt as BufferSource, copy);
            copy.fill(0);
            if (!matches) throw new Error('salt_conflict');
        }
        return salt;
    } catch (error) {
        salt?.fill(0);
        throw error;
    }
}
