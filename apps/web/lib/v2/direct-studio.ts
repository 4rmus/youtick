// A local Studio authority is separate from ticket recovery, playback and wallet keys.
import { baseEncode } from 'near-api-js';
import { STUDIO_DOMAIN as domain, studioCreator } from '../../../../protocol/youtick-market-v2/direct-studio';
import { base64Encode, hexEncode } from '../crypto/codec';
import type { V2Config } from './config';
import type { DeviceKeyBackend } from './device-key';

export interface StudioKey {
    creatorId: string;
    publicKey: string;
    sign(message: string): Promise<string>;
}

const encode = (value: string) => new TextEncoder().encode(value);
const sha256 = async (value: string) => hexEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', encode(value))));

function studioStore(): DeviceKeyBackend {
    async function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open('youtick-v2-studio', 1);
            open.onupgradeneeded = () => open.result.createObjectStore('keys');
            open.onerror = () => reject(new Error('studio_key_unavailable'));
            open.onsuccess = () => resolve(open.result);
        });
        try {
            return await new Promise<T>((resolve, reject) => {
                const tx = db.transaction('keys', mode);
                const request = action(tx.objectStore('keys'));
                tx.oncomplete = () => resolve(request.result);
                tx.onabort = () => reject(tx.error ?? new Error('studio_key_unavailable'));
            });
        } finally { db.close(); }
    }
    return {
        get: name => run('readonly', store => store.get(name)),
        put: async (name, pair) => { await run('readwrite', store => store.add(pair, name)); },
    };
}

export async function loadStudioKey(config: V2Config, userId: string, store = studioStore()): Promise<StudioKey> {
    const key = await studioKeyAt(config, userId, undefined, 0, true, store);
    if (!key) throw new Error('studio_key_unavailable');
    return key;
}

// A replacement stays in its own slot until final Market state names it. Never
// overwrite the original key or trust a browser pointer as the active epoch.
export async function studioKeyAt(config: V2Config, userId: string, creator: string | undefined, epoch: number,
    create: boolean, store: DeviceKeyBackend = studioStore()): Promise<StudioKey | null> {
    const network = config.auth.network;
    const market = config.marketContractId;
    if (!config.direct || network !== 'testnet' || !market.endsWith('.testnet') || !/^[a-f0-9]{64}$/.test(userId)
        || !Number.isSafeInteger(epoch) || epoch < 0 || epoch > 32
        || (epoch > 0 && (!creator || !/^[a-f0-9]{64}$/.test(creator)))) throw new Error('studio_key_unavailable');
    const scope = [domain, network, market, window.location.origin, userId];
    const name = await sha256(JSON.stringify(epoch ? [...scope, creator, epoch] : scope));
    let pair = await store.get(name);
    if (!pair && !create) return null;
    if (!pair) {
        const created = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']) as CryptoKeyPair;
        try {
            await store.put(name, created);
        } catch (error) {
            // If another tab won, use its original key. Never overwrite an enrolled identity.
            if (!(error instanceof DOMException) || error.name !== 'ConstraintError') throw error;
        }
        pair = await store.get(name);
    }
    if (!pair || pair.privateKey.extractable || pair.privateKey.algorithm.name !== 'Ed25519') throw new Error('studio_key_unavailable');
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const publicKey = 'ed25519:' + baseEncode(raw);
    const creatorId = epoch ? creator! : await studioCreator(publicKey);
    if (creator && creatorId !== creator) return null;
    const privateKey = pair.privateKey;
    return {
        publicKey, creatorId,
        async sign(message) {
            const [scope, chain, contract, action, signer] = message.split('\n');
            if (scope !== domain || chain !== network || contract !== market || signer !== creatorId
                || !['register', 'screening', 'report', 'playback', 'create_studio_job', 'activate_card_upload', 'bind_creator_wallet',
                    'enroll_studio_recovery', 'enroll_google_studio', 'recover_studio', 'card_payout'].includes(action)) {
                throw new Error('studio_scope_mismatch');
            }
            return base64Encode(await crypto.subtle.sign('Ed25519', privateKey, encode(message)));
        },
    };
}
