// Links or renews this browser's playback device on a V2 ticket (decision O12). The ticket key
// signs `add_device` in the browser and never leaves it; the relayer submits the call from its own
// account, so the viewer approves nothing and pays nothing. Every device record lasts 30 days from
// its link or renewal (Market V2), so a listed device is renewed on Watch in its last seven days.
// A link counts only once `get_ticket` lists the device; the relayer's answer is never proof.
import type { ViewerEntry } from './viewer-portal';
import { PublicKey, baseDecode } from 'near-api-js';
import { base64Decode } from '../crypto/codec';
import { ticketIdFromPublicKey } from '../ticket-keys/keys';
import type { TicketKey } from '../ticket-keys/keys';
import { buildAddDeviceArgs, buildRevokeDeviceArgs, signatureExpiry, ticketMessage } from '../ticket-keys/messages';
import type { V2Config } from './config';
import type { DeviceKey } from './device-key';
import { playableStatus, readTicket, type MarketTicket, type OwnedTicket, type ViewContract } from './tickets';

/** NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED, fixed at build time. Off unless `true`: the relayer route is off until configured. */
export function deviceLinkFromEnv(value: string | undefined = process.env.NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED): boolean {
    return value?.trim() === 'true';
}

export const DEVICE_LINK_ENABLED = deviceLinkFromEnv();

/** Market V2 `MAX_TICKET_DEVICES`: a fourth link requires a free slot. */
export const MAX_TICKET_DEVICES = 3;
/** Matches the relayer's `DEVICE_RENEW_WITHIN_MS`: a device that expires sooner is renewed. */
export const RENEW_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;
/** After the relayer answers, the chain is read at these delays until it lists the device (V1 does the same). */
export const CONFIRM_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000];
/** Like checkout: the status route is asked every 3 seconds, at most 20 times. */
const STATUS_RETRY_MS = 3_000;
const STATUS_RETRIES = 20;

/**
 * What this device can do with a ticket now:
 * - `watch`: listed for more than seven days;
 * - `renew`: listed, but it expires within seven days, so Watch renews it first;
 * - `link`: not listed; a full ticket requires a separate removal.
 */
export type DevicePlan =
    | { kind: 'watch'; expiresAtMs: number }
    | { kind: 'renew'; expiresAtMs: number }
    | { kind: 'link'; full: boolean };

export function devicePlan(ticket: MarketTicket, sessionPublicKey: string, nowMs: number): DevicePlan {
    const active = ticket.devices.filter((device) => Number(device.expires_at_ms) > nowMs);
    const own = active.find((device) => device.session_public_key === sessionPublicKey);
    if (own) {
        const expiresAtMs = Number(own.expires_at_ms);
        return { kind: expiresAtMs > nowMs + RENEW_WITHIN_MS ? 'watch' : 'renew', expiresAtMs };
    }
    return { kind: 'link', full: active.length >= MAX_TICKET_DEVICES };
}

export class DeviceLinkError extends Error {}

export interface DeviceLinkDeps {
    view: ViewContract;
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
}

async function postJson(fetcher: typeof fetch, url: string, body: unknown): Promise<{ status: number; value: Record<string, unknown> }> {
    let response: Response;
    try {
        response = await fetcher(url, {
            method: 'POST', cache: 'no-store', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(45_000),
        });
    } catch {
        throw new DeviceLinkError('relayer_unavailable');
    }
    const value = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { status: response.status, value };
}

function errorCode(value: Record<string, unknown>, fallback: string): string {
    return typeof value.error === 'string' && /^[a-z_]{1,64}$/.test(value.error) ? value.error : fallback;
}

async function relayDevice(url: string, path: '/v1/devices' | '/v1/devices/revoke', args: unknown,
    fetcher: typeof fetch, sleep: (ms: number) => Promise<void>, signal?: AbortSignal) {
    let relayed = await postJson(fetcher, `${url}${path}`, args);
    const requestId = relayed.value.deviceRequestId;
    // Only status reads may be retried. Never send the signed action again.
    let retryStatus = true;
    for (let poll = 0; relayed.status === 202; poll += 1) {
        if (typeof requestId !== 'string' || !/^[0-9a-f]{64}$/.test(requestId) || poll >= STATUS_RETRIES) {
            throw new DeviceLinkError('device_link_pending');
        }
        await sleep(STATUS_RETRY_MS);
        signal?.throwIfAborted();
        const status = await postJson(fetcher, `${url}/v1/devices/status`, { device_request_id: requestId });
        if (retryStatus && status.status === 503 && ['rpc_unavailable', 'dependency_unavailable'].includes(errorCode(status.value, ''))) {
            retryStatus = false;
            continue;
        }
        relayed = status;
    }
    return relayed;
}

/** Remove only the sessions the viewer confirmed. Never re-sign a stale or uncertain removal. */
export async function revokeDevice(input: {
    config: V2Config; deviceSession: string; sessionPublicKey: string; tickets: readonly OwnedTicket[]; deps: DeviceLinkDeps; signal?: AbortSignal;
    onConfirmed?: () => void;
}) {
    const { config, sessionPublicKey, deps, signal } = input;
    const sleep = deps.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
    const now = deps.now ?? Date.now;
    for (const { key, ticket } of input.tickets) {
        signal?.throwIfAborted();
        const original = ticket.devices.find(device => device.session_public_key === sessionPublicKey);
        if (!original) continue;
        const read = async () => {
            const current = await readTicket(deps.view, config.marketContractId, key.ticketId);
            if (!current || current.ticket_public_key !== key.publicKey || current.publication_id !== ticket.publication_id) {
                throw new DeviceLinkError('invalid_ticket');
            }
            return current;
        };
        const current = await read();
        const target = current.devices.find(device => device.session_public_key === sessionPublicKey);
        if (!target) continue;
        if (current.device_epoch !== ticket.device_epoch || target.authorized_at_ms !== original.authorized_at_ms) {
            throw new DeviceLinkError('device_epoch_stale');
        }
        signal?.throwIfAborted();
        const args = buildRevokeDeviceArgs({
            binding: { network: config.auth.network, contractId: config.marketContractId },
            ticket: key, sessionPublicKey, deviceEpoch: String(current.device_epoch), expiresAtMs: signatureExpiry(now()),
        });
        try {
            const response = await relayDevice(config.relayerUrl, '/v1/devices/revoke', { ...args, device_session: input.deviceSession }, deps.fetch ?? fetch, sleep, signal);
            if (response.status !== 200) throw new DeviceLinkError(errorCode(response.value, 'device_revoke_failed'));
        } catch (error) {
            if (!(error instanceof DeviceLinkError) || !['rpc_unavailable', 'relayer_unavailable', 'device_link_pending'].includes(error.message)) throw error;
            // A lost response is not a refusal. Only a newer ticket missing this exact device proves removal.
            const latest = await read();
            if (latest.device_epoch <= current.device_epoch || latest.devices.some(d => d.session_public_key === sessionPublicKey)) throw error;
            input.onConfirmed?.();
            continue;
        }
        let confirmed = false;
        for (const delay of CONFIRM_DELAYS_MS) {
            if (delay) await sleep(delay);
            signal?.throwIfAborted();
            const latest = await read();
            if (latest.device_epoch > current.device_epoch && !latest.devices.some(d => d.session_public_key === sessionPublicKey)) {
                confirmed = true;
                break;
            }
        }
        if (!confirmed) throw new DeviceLinkError('device_removal_unconfirmed');
        input.onConfirmed?.();
    }
}

/**
 * Links (or renews) `device` on the ticket of `ticketKey` and returns the ticket once the chain lists
 * the device for more than seven days. The device epoch is read from final state just before
 * signing. A removal invalidates pending requests, even if there is now room.
 * A full ticket must be managed across the library before a new device can be linked.
 */
export async function linkDevice(input: {
    config: V2Config; deviceSession: string; ticketKey: TicketKey | ViewerEntry; device: DeviceKey;
    deps: DeviceLinkDeps; renewOnly?: boolean; signal?: AbortSignal;
}): Promise<MarketTicket> {
    const { config, ticketKey, device, deps } = input;
    const fetcher = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    const now = deps.now ?? (() => Date.now());
    const read = async () => {
        input.signal?.throwIfAborted();
        const ticket = await readTicket(deps.view, config.marketContractId, ticketKey.ticketId);
        input.signal?.throwIfAborted();
        if (!ticket) throw new DeviceLinkError('ticket_not_found');
        if (!playableStatus(ticket.status)) throw new DeviceLinkError('ticket_not_playable');
        if ('link' in ticketKey) {
            if (config.auth.network !== 'testnet' || !input.deviceSession || ticket.rail !== 'card'
                || ticket.publication_id !== ticketKey.publicationId || !ticket.ticket_public_key.startsWith('ed25519:')
                || ticketIdFromPublicKey(baseDecode(ticket.ticket_public_key.slice(8))) !== ticketKey.ticketId) {
                throw new DeviceLinkError('ticket_not_playable');
            }
        } else if (ticket.ticket_public_key !== ticketKey.publicKey) throw new DeviceLinkError('ticket_not_playable');
        return ticket;
    };

    const current = await read();
    const plan = devicePlan(current, device.sessionPublicKey, now());
    if (plan.kind === 'watch') return current;
    if (plan.kind === 'link') {
        if (input.renewOnly) throw new DeviceLinkError('device_removed');
        if (plan.full) throw new DeviceLinkError('eviction_not_confirmed');
    }
    if ('link' in ticketKey && plan.kind !== 'link') return current;
    const args = 'link' in ticketKey ? await ticketKey.link() : buildAddDeviceArgs({
        binding: { network: config.auth.network, contractId: config.marketContractId },
        ticket: ticketKey,
        device: { sessionPublicKey: device.sessionPublicKey, certificateSha256: device.certificateSha256 },
        deviceEpoch: String(current.device_epoch),
        expiresAtMs: signatureExpiry(now()),
    });
    if ('link' in ticketKey) {
        const expires = Number(args.expires_at_ms);
        const latest = await read();
        if (Object.keys(args).sort().join() !== 'certificate_sha256,device_epoch,expires_at_ms,session_public_key,signature,ticket_id'
            || args.ticket_id !== current.ticket_id || args.certificate_sha256 !== device.certificateSha256
            || args.session_public_key !== device.sessionPublicKey || args.device_epoch !== String(latest.device_epoch)
            || current.device_epoch !== latest.device_epoch || !Number.isSafeInteger(expires)
            || expires <= now() || expires > now() + 300_000) throw new DeviceLinkError('device_epoch_stale');
        const message = ticketMessage({ network: 'testnet', contractId: config.marketContractId },
            'add_device', args.ticket_id, args.expires_at_ms, { session_public_key: args.session_public_key,
                certificate_sha256: args.certificate_sha256, device_epoch: args.device_epoch });
        if (!PublicKey.from(latest.ticket_public_key).verify(new TextEncoder().encode(message), base64Decode(args.signature))) {
            throw new DeviceLinkError('device_link_failed');
        }
    }
    input.signal?.throwIfAborted();
    const relayed = await relayDevice(config.relayerUrl, '/v1/devices', { ...args, device_session: input.deviceSession }, fetcher, sleep, input.signal);
    if (relayed.status !== 200) {
        const code = errorCode(relayed.value, 'device_link_failed');
        if (code === 'device_epoch_stale') {
            const latest = await read();
            const updated = devicePlan(latest, device.sessionPublicKey, now());
            if (updated.kind === 'watch') return latest;
            if (input.renewOnly && updated.kind === 'link') throw new DeviceLinkError('device_removed');
        }
        throw new DeviceLinkError(code);
    }

    for (const delay of CONFIRM_DELAYS_MS) {
        if (delay) await sleep(delay);
        const ticket = await read();
        const plan = devicePlan(ticket, device.sessionPublicKey, now());
        // "listed" was the relayer's own seven-day reading; a clock a few minutes apart must not turn it into an error.
        if (plan.kind === 'watch' || (relayed.value.state === 'listed' && plan.kind === 'renew')) return ticket;
    }
    throw new DeviceLinkError('device_link_not_confirmed');
}

/** Plain-language messages for the codes `linkDevice` throws. */
const DEVICE_LINK_ERRORS: Record<string, string> = {
    ticket_not_found: 'This ticket could not be found. Please reload the page.',
    ticket_not_playable: 'This ticket can no longer be played.',
    publication_unavailable: 'This video was removed and can no longer be watched.',
    storage_unavailable: 'Linking devices is not available right now. Please try again later.',
    devices_disabled: 'Linking devices is not available right now. Please try again later.',
    mutations_disabled: 'Linking devices is not available right now. Please try again later.',
    dependency_unavailable: 'Linking devices is not available right now. Please try again later.',
    relayer_unavailable: 'We could not reach youtick. Check your connection and try again.',
    ticket_limit_reached: 'This ticket has been linked to devices too many times today. Please try again tomorrow.',
    daily_limit_reached: 'Too many devices are being linked right now. Please try again later.',
    rate_limited: 'Too many attempts from your connection. Please wait a minute and try again.',
    signature_expired: 'The request took too long. Please try again.',
    device_epoch_stale: 'Another device was linked or removed at the same time. Please try again.',
    eviction_not_confirmed: 'The devices on this ticket changed. Please check them and try again.',
    device_link_pending: 'The link is still being confirmed. Please check again in a minute.',
    device_link_not_confirmed: 'The link is still being confirmed. Please check again in a minute.',
};

const DEVICE_LINK_ERRORS_TR: Record<string, string> = {
    ticket_not_found: 'Bilet bulunamadı. Sayfayı yenile.',
    ticket_not_playable: 'Bu biletle artık izleyemezsin.',
    publication_unavailable: 'Bu eser kaldırıldığı için artık izlenemiyor.',
    storage_unavailable: 'Şu anda cihaz bağlanamıyor. Daha sonra tekrar dene.',
    devices_disabled: 'Şu anda cihaz bağlanamıyor. Daha sonra tekrar dene.',
    mutations_disabled: 'Şu anda cihaz bağlanamıyor. Daha sonra tekrar dene.',
    dependency_unavailable: 'Şu anda cihaz bağlanamıyor. Daha sonra tekrar dene.',
    relayer_unavailable: 'youtick’e ulaşılamadı. Bağlantını kontrol edip tekrar dene.',
    ticket_limit_reached: 'Bu biletin günlük cihaz bağlama sınırına ulaştın. Yarın tekrar dene.',
    daily_limit_reached: 'Şu anda çok fazla cihaz bağlanıyor. Daha sonra tekrar dene.',
    rate_limited: 'Çok fazla deneme yapıldı. Bir dakika sonra tekrar dene.',
    signature_expired: 'İstek zaman aşımına uğradı. Tekrar dene.',
    device_epoch_stale: 'Bu sırada başka bir cihaz bağlandı veya kaldırıldı. Tekrar dene.',
    eviction_not_confirmed: 'Bilete bağlı cihazlar değişti. Listeyi kontrol edip tekrar dene.',
    device_link_pending: 'Cihaz bağlantısı doğrulanıyor. Bir dakika sonra tekrar kontrol et.',
    device_link_not_confirmed: 'Cihaz bağlantısı doğrulanıyor. Bir dakika sonra tekrar kontrol et.',
};

export function deviceLinkErrorMessage(code: string, tr = false): string {
    const messages = tr ? DEVICE_LINK_ERRORS_TR : DEVICE_LINK_ERRORS;
    if (Object.hasOwn(messages, code)) return messages[code];
    return tr ? 'Cihaz bağlanamadı. Tekrar dene.' : 'This device could not be linked. Please try again.';
}
