// Testnet recovery-client boundary. Never mount this in the ordinary sign-in
// provider: the recovery client owns the CKD recipient and the ticket signer.
import { baseDecode, PublicKey } from 'near-api-js';
import { base64Decode, base64Encode, hexEncode } from '../crypto/codec';
import { nearPublicKey, ticketIdFromPublicKey } from '../ticket-keys/keys';
import { buildAddDeviceArgs } from '../ticket-keys/messages';
import { deviceCertificate, type DeviceKey } from './device-key';
import { devicePlan } from './devices';
import { readTicket, type TicketPublication, type ViewContract } from './tickets';

/** Local handle returned by the independent client's verified CKD open. */
interface ViewerKey {
    id: string;
    publicKey: string; // Raw Base58 Ed25519, without the NEAR prefix.
    sign(message: string): string; // Unpadded base64url.
}

interface ViewerIntent {
    contractId: string;
    origin: string;
    publicationId: string;
    ticketId: string;
    index: number;
    sessionPublicKey: string;
    certificateSha256: string;
    deviceEpoch: number;
    expiresAtMs: number;
}

const utf8 = (value: string) => new TextEncoder().encode(value);
const denied = (): never => { throw new Error('viewer_recovery_denied'); };

/**
 * The entry point receives a trusted Market binding and a ticket locator, never
 * a caller-supplied owner, signing payload, salt, identity token or MPC root.
 * Only one short-lived add_device authorization can leave this operation.
 */
export async function prepareViewerRecovery(input: {
    contractId: string; origin: string; publicationId: string; ticketId: string; index: number;
    device: DeviceKey; view: ViewContract; signal: AbortSignal; now?: () => number;
    confirm(intent: Readonly<ViewerIntent>): Promise<boolean>;
    openTicket(intent: Readonly<ViewerIntent>, owner: string): Promise<ViewerKey>;
}) {
    const { contractId, origin, publicationId, ticketId, index, view, signal, device } = input;
    const { sessionPublicKey, certificateSha256 } = device;
    const now = input.now ?? Date.now;
    const expiresAtMs = now() + 300_000;
    signal.throwIfAborted();
    if (!/^(?=.{2,64}$)[a-z0-9]+(?:[._-][a-z0-9]+)*\.testnet$/.test(contractId)
        || !origin.startsWith('https://') || new URL(origin).origin !== origin
        || !/^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(sessionPublicKey)
        || !/^[0-9a-f]{64}$/.test(ticketId) || !Number.isInteger(index) || index < 0 || index > 10_000) denied();
    const certificate = deviceCertificate({ network: 'testnet', contractId, origin, sessionPublicKey });
    if (device.certificate !== certificate
        || hexEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(certificate)))) !== certificateSha256) denied();

    async function snapshot() {
        signal.throwIfAborted();
        const ticket = await readTicket(view, contractId, ticketId);
        if (!ticket || ticket.rail !== 'card' || !['purchased', 'watched'].includes(ticket.status)
            || ticket.publication_id !== publicationId) return denied();
        const plan = devicePlan(ticket, sessionPublicKey, now());
        if (plan.kind !== 'link' || plan.full) denied();
        const publication = await view<TicketPublication | null>(contractId, 'get_publication', { publication_id: publicationId });
        if (!publication || publication.publication_id !== publicationId
            || !['ACTIVE', 'SALES_SUSPENDED'].includes(publication.availability)) denied();
        signal.throwIfAborted();
        return ticket;
    }
    const ticket = await snapshot();
    const owner = ticket.ticket_public_key;
    const epoch = ticket.device_epoch;
    const intent = Object.freeze({ contractId, origin, publicationId, ticketId, index, sessionPublicKey,
        certificateSha256, deviceEpoch: epoch, expiresAtMs });
    if (!await input.confirm(intent)) denied();
    signal.throwIfAborted();
    const message = utf8(JSON.stringify(['youtick.viewer-recovery.v1', 'testnet', 'add_device', intent]));
    const deviceKey = await crypto.subtle.importKey('raw', Uint8Array.from(baseDecode(sessionPublicKey.slice(8))),
        'Ed25519', false, ['verify']);
    const proof = await device.sign(message.slice());
    if (!await crypto.subtle.verify('Ed25519', deviceKey, Uint8Array.from(base64Decode(proof)), message)) denied();
    signal.throwIfAborted();
    if (now() >= expiresAtMs - 60_000) denied();
    const recovered = await input.openTicket(intent, owner);
    signal.throwIfAborted();
    const raw = baseDecode(recovered.publicKey);
    if (raw.length !== 32 || recovered.id !== ticketId || ticketIdFromPublicKey(raw) !== ticketId
        || nearPublicKey(raw) !== owner) denied();
    const current = await snapshot();
    if (current.device_epoch !== epoch || current.ticket_public_key !== owner || now() >= expiresAtMs - 60_000) denied();
    signal.throwIfAborted();
    return buildAddDeviceArgs({
        binding: { network: 'testnet', contractId }, device: { sessionPublicKey, certificateSha256 },
        deviceEpoch: String(epoch), expiresAtMs: String(expiresAtMs),
        ticket: { index, ticketId, publicKey: owner, sign(text) {
            const encoded = recovered.sign(text);
            if (!/^[A-Za-z0-9_-]{86}$/.test(encoded)) return denied();
            const signature = base64Decode(encoded.replace(/-/g, '+').replace(/_/g, '/') + '==');
            if (!PublicKey.from(owner).verify(utf8(text), signature)) return denied();
            return base64Encode(signature);
        } },
    });
}
