import { PublicKey, baseDecode, baseEncode } from 'near-api-js';
import { STUDIO_DOMAIN, studioCreator, studioSignature } from '../../../../protocol/youtick-market-v2/direct-studio';
import type { V2Config } from './config';
import type { DeviceKeyBackend } from './device-key';
import { loadStudioKey, studioKeyAt, type StudioKey } from './direct-studio';
import { beginStudioGoogle, finishStudioGoogle, type GoogleStudioIntent } from './direct-login';
import { signStudioRecovery } from './studio-passkey';
import type { ViewContract } from './tickets';

export interface StudioAuthority {
    creator_public_key: string;
    recovery_public_key: string;
    epoch: number;
    google?: boolean;
}

export type RecoveryIntent = { creatorId: string; authority: StudioAuthority };
type Operation = { kind: 'enroll'; studio: StudioKey } | ({ kind: 'recover' } & RecoveryIntent);
type Access = {
    config: V2Config; userId: string; deviceSession: string; view: ViewContract; signal: AbortSignal;
    store?: DeviceKeyBackend; fetcher?: typeof fetch; sleep?: (ms: number) => Promise<void>;
};

const digest = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const key = (s: unknown): s is string => {
    if (typeof s !== 'string' || !/^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
    try { return PublicKey.fromString(s).toString() === s; } catch { return false; }
};
function check(input: Access) {
    input.signal.throwIfAborted();
    if (!input.config.direct?.recoveryEnabled || input.config.auth.network !== 'testnet'
        || !input.config.marketContractId.endsWith('.testnet') || !digest(input.deviceSession) || !digest(input.userId)) {
        throw new Error('studio_unavailable');
    }
}

export async function readStudioAuthority(config: V2Config, creatorId: string, view: ViewContract) {
    if (!digest(creatorId) || !config.direct || config.auth.network !== 'testnet') throw new Error('studio_unavailable');
    const record = await view<StudioAuthority | null>(config.marketContractId, 'get_studio_authority', { creator_id: creatorId });
    if (record === null) return null;
    if (!record || !key(record.creator_public_key) || !key(record.recovery_public_key)
        || record.creator_public_key === record.recovery_public_key || !Number.isInteger(record.epoch)
        || record.epoch < 0 || record.epoch > 32 || (record.epoch === 0 && await studioCreator(record.creator_public_key) !== creatorId)) {
        throw new Error('studio_unavailable');
    }
    // The policy is stored separately to preserve previously enrolled passkey-only accounts.
    // Pausing Google approvals must not reinterpret a managed enrollment as a passkey.
    const google = await view(config.marketContractId, 'is_google_studio_recovery', { creator_id: creatorId });
    if (typeof google !== 'boolean') throw new Error('studio_unavailable');
    return { creator_public_key: record.creator_public_key, recovery_public_key: record.recovery_public_key,
        epoch: record.epoch, ...(google ? { google: true } : {}) };
}

function post(input: Access, route: string, fields: object) {
    check(input);
    return (input.fetcher ?? fetch)(input.config.relayerUrl + '/v1/studio/' + route, {
        method: 'POST', cache: 'no-store', redirect: 'error', credentials: 'omit',
        headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.any([input.signal, AbortSignal.timeout(25_000)]),
        body: JSON.stringify({ ...fields, device_session: input.deviceSession }),
    });
}

async function owner(input: Access) {
    const response = await post(input, 'status', {});
    if (response.status === 401) throw new Error('studio_login_expired');
    if (response.status !== 200) throw new Error('studio_unavailable');
    const { creator_id: id } = await response.json();
    if (id !== null && !digest(id)) throw new Error('studio_unavailable');
    return id as string | null;
}

export async function openStudio(input: Access, mode: 'studio' | 'playback' = 'studio'): Promise<{ studio?: StudioKey; recovery?: RecoveryIntent }> {
    const { config, userId, view, store } = input;
    const creatorId = await owner(input);
    input.signal.throwIfAborted();
    if (!creatorId) return mode === 'playback' ? {} : { studio: await loadStudioKey(config, userId, store) };
    const authority = await readStudioAuthority(config, creatorId, view);
    const studio = await studioKeyAt(config, userId, creatorId, authority?.epoch ?? 0, false, store);
    if (studio && (!authority || studio.publicKey === authority.creator_public_key)) return { studio };
    if (!authority) throw new Error('studio_key_mismatch');
    return { recovery: { creatorId, authority } };
}

const same = (a: StudioAuthority | null, b: StudioAuthority) => a?.epoch === b.epoch
    && !!a.google === !!b.google && a.creator_public_key === b.creator_public_key && a.recovery_public_key === b.recovery_public_key;

async function prepare(input: Access, intent: Operation, google: boolean) {
    const { config, userId, view } = input;
    check(input);
    if ((google && !config.direct?.googleRecoveryEnabled) || (intent.kind === 'recover' && !!intent.authority.google !== google)) {
        throw new Error('studio_authority_changed');
    }
    const creatorId = intent.kind === 'enroll' ? intent.studio.creatorId : intent.creatorId;
    const market = config.marketContractId;
    if (await owner(input) !== creatorId) throw new Error('account_changed');
    const current = await readStudioAuthority(config, creatorId, view);
    const epoch = current?.epoch ?? 0;
    if (intent.kind === 'enroll') {
        if (current || await view(market, 'can_enroll_studio_recovery', { creator_id: creatorId }) !== true
            || await studioCreator(intent.studio.publicKey) !== creatorId) throw new Error('studio_ineligible');
    } else if (!same(current, intent.authority) || epoch >= 32) throw new Error('studio_authority_changed');

    // Suppress duplicate approval across reloads. The marker carries no secret or signature.
    const marker = ['youtick.studio.recovery.pending.v1', market, creatorId, intent.kind, epoch].join(':');
    if (Number(localStorage.getItem(marker)) > Date.now()) throw new Error('studio_pending');
    const next = intent.kind === 'enroll' ? intent.studio : await studioKeyAt(config, userId, creatorId, epoch + 1, true, input.store);
    if (!next) throw new Error('studio_key_unavailable');
    const expires = String(Date.now() + 270_000);
    return { next, expires, creatorId, epoch, marker, intent, google };
}

export async function changeStudioKey(input: Access, intent: Operation): Promise<StudioAuthority> {
    const prepared = await prepare(input, intent, false);
    const { creatorId, next, epoch, expires } = prepared;
    const proof = await signStudioRecovery(input.config, input.userId, creatorId, intent.kind === 'enroll'
        ? { kind: 'enroll', current: next.publicKey, expires }
        : { kind: 'recover', current: intent.authority.creator_public_key, next: next.publicKey,
            epoch, expectedRecoveryKey: intent.authority.recovery_public_key, expires }, input.signal);
    return submit(input, prepared, proof);
}

// The server approval covers the exact browser key chosen before opening Google.
// The credential itself goes only to the verification endpoint, never to Studio or Market.
export async function prepareGoogleStudioChange(input: Access, operation: Operation) {
    const prepared = await prepare(input, operation, true);
    const { config, userId, deviceSession, view } = input;
    const { creatorId, next, epoch, expires } = prepared;
    const intent: GoogleStudioIntent = operation.kind === 'enroll'
        ? { action: 'enroll_google_studio', creator_id: creatorId, creator_public_key: next.publicKey, expires_at_ms: expires }
        : { action: 'recover_studio', creator_id: creatorId, creator_public_key: operation.authority.creator_public_key,
            epoch, new_public_key: next.publicKey, recovery_public_key: operation.authority.recovery_public_key, expires_at_ms: expires };
    const step = await beginStudioGoogle(config, deviceSession, intent, input.signal);
    let used = false;
    return {
        step,
        async finish(token: string, signal: AbortSignal) {
            signal.throwIfAborted();
            input.signal.throwIfAborted();
            if (used || Date.now() + 30_000 >= Number(expires)) throw new Error('signature_expired');
            used = true;
            const request = { ...input, signal: AbortSignal.any([input.signal, signal]) };
            const { publicKey, signature } = await finishStudioGoogle(config, userId, deviceSession, creatorId, step, token, request.signal);
            if (!key(publicKey) || publicKey === next.publicKey || publicKey === intent.creator_public_key
                || (intent.action === 'recover_studio' && publicKey !== intent.recovery_public_key)) throw new Error('recovery_key_mismatch');
            const fields = intent.action === 'enroll_google_studio'
                ? [intent.creator_public_key, publicKey, expires] : [String(epoch), intent.creator_public_key, next.publicKey, expires];
            const message = [STUDIO_DOMAIN, config.auth.network, config.marketContractId, intent.action, creatorId, ...fields].join('\n');
            if (!await studioSignature({ publicKey, signature, message, decode: baseDecode, encode: baseEncode })) {
                throw new Error('google_not_verified');
            }
            // A popup could outlive the owner's session or race a rotation on another device.
            if (await owner(request) !== creatorId) throw new Error('account_changed');
            const latest = await readStudioAuthority(config, creatorId, view);
            if (operation.kind === 'enroll' ? latest !== null : !same(latest, operation.authority)) {
                throw new Error('studio_authority_changed');
            }
            return submit(request, prepared, { publicKey, signature, message });
        },
    };
}

async function submit(input: Access, prepared: Awaited<ReturnType<typeof prepare>>,
    proof: { publicKey: string; signature: string; message: string }): Promise<StudioAuthority> {
    const { config, signal, view } = input;
    const { next, intent, expires, creatorId, epoch, marker, google } = prepared;
    signal.throwIfAborted();
    const signature = await next.sign(proof.message);
    if (Date.now() + 30_000 >= Number(expires)) throw new Error('signature_expired');
    const fields = intent.kind === 'enroll'
        ? { creator_public_key: next.publicKey, recovery_public_key: proof.publicKey, expires_at_ms: expires,
            signature, recovery_signature: proof.signature }
        : { creator_id: creatorId, epoch, new_public_key: next.publicKey, expires_at_ms: expires,
            signature: proof.signature, new_signature: signature };
    const expected = { creator_public_key: next.publicKey, recovery_public_key: proof.publicKey,
        epoch: intent.kind === 'enroll' ? 0 : epoch + 1, google };
    signal.throwIfAborted();
    if (Number(localStorage.getItem(marker)) > Date.now()) throw new Error('studio_pending');
    localStorage.setItem(marker, expires);
    if (localStorage.getItem(marker) !== expires) throw new Error('studio_pending');
    const response = await post(input, google && intent.kind === 'enroll' ? 'enroll-google' : intent.kind, fields).catch(() => null);
    if (response && [400, 401, 403, 409, 429].includes(response.status)) {
        if (localStorage.getItem(marker) === expires) localStorage.removeItem(marker);
        throw new Error(response.status === 401 ? 'studio_login_expired' : 'studio_refused');
    }
    const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    for (const delay of [0, 1000, 2000, 4000, 8000]) {
        if (delay) await sleep(delay);
        signal.throwIfAborted();
        const record = await readStudioAuthority(config, creatorId, view).catch(() => null);
        if (!same(record, expected)) continue;
        signal.throwIfAborted();
        if (localStorage.getItem(marker) === expires) localStorage.removeItem(marker);
        return expected;
    }
    throw new Error('studio_pending');
}
