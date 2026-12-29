// Run inside the independent viewer client only. Bind these inputs at
// construction from a reviewed build, never from a message, RPC or login.
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base64Encode, hexEncode } from '../crypto/codec';
import { decodeG1, decodeG2, deriveAppId, encodeG1, encodeG2, generateEphemeralKeyPV, verifyCkdSecret } from '../ticket-keys/ckd';
import { deriveRootKey, ticketKey } from '../ticket-keys/keys';
import { buildCardPurchaseDevice, signatureExpiry } from '../ticket-keys/messages';
import { findOwnedTickets, playableStatus, type ViewContract } from './tickets';
import { prepareViewerRecovery } from './viewer-recovery';
import { deviceCertificate, type DeviceKey } from './device-key';
import type { CardOrder } from './card-checkout';

const GATE = 'yt-viewer-v3.testnet';
const utf8 = (text: string) => new TextEncoder().encode(text);
const url64 = (bytes: Uint8Array) => base64Encode(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
function need(value: unknown): asserts value {
    if (!value) throw new Error('viewer_recovery_denied');
}

export interface ViewerRequest {
    action: 'enroll' | 'recover';
    nonce: string;
    pk1: string;
    pk2: string;
}

export interface EncryptedViewerKey {
    gate: string;
    p: string;
    big_y: string;
    big_c: string;
}

export interface CardIntent {
    contractId: string;
    publicationId: string;
    price: string;
    consentVersion: string;
    sessionPublicKey: string;
    certificateSha256: string;
}

export interface ViewerOrderKey {
    index: number;
    publicKey: string;
    ticketId: string;
    authorize(order: CardOrder): Promise<ReturnType<typeof buildCardPurchaseDevice>>;
}
export type ViewerCheckout = (intent: Readonly<CardIntent>) => Promise<{
    nextIndex: number;
    candidate(index: number): Promise<ViewerOrderKey>;
}>;

export function createViewerClient(input: {
    contractId: string; viewerOrigin: string; mpcPublicKey: string; view: ViewContract;
    exchange(request: Readonly<ViewerRequest>, signal: AbortSignal): Promise<EncryptedViewerKey>;
    confirmPurchase(intent: Readonly<CardIntent>): Promise<boolean>;
}) {
    const { contractId, viewerOrigin, mpcPublicKey, view, exchange, confirmPurchase } = input;
    need(/^(?=.{2,64}$)[a-z0-9._-]+\.testnet$/.test(contractId)
        && viewerOrigin.startsWith('https://') && new URL(viewerOrigin).origin === viewerOrigin);
    const root = decodeG2(mpcPublicKey);
    need(!root.is0() && encodeG2(root) === mpcPublicKey);
    const binding = { contractId, network: 'testnet' as const };

    async function open(action: ViewerRequest['action'], signal: AbortSignal) {
        signal.throwIfAborted();
        const key = generateEphemeralKeyPV();
        const { pk1, pk2 } = key;
        const nonce = url64(sha256(utf8(JSON.stringify(['youtick.auth.v3', 'testnet', 'isolated-lab',
            GATE, 'ckd-2', 'yt-auth', pk1, pk2]))));
        const result = await exchange(Object.freeze({ action, nonce, pk1, pk2 }), signal);
        signal.throwIfAborted();
        need(result.gate === GATE && /^[0-9a-f]{64}$/.test(result.p));
        const y = decodeG1(result.big_y), c = decodeG1(result.big_c);
        need(!y.is0() && !c.is0() && encodeG1(y) === result.big_y && encodeG1(c) === result.big_c);
        const secret = c.subtract(y.multiply(key.scalar));
        need(verifyCkdSecret(root, deriveAppId(GATE, 'yt/auth/v3/' + result.p), secret));
        return hkdf(sha256, secret.toBytes(true), utf8('near-mpc-ckd-hkdf-v1'), utf8('near-mpc-ckd-strong-key-v1'), 32);
    }

    async function scan(ckdKey: Uint8Array) {
        const found = await findOwnedTickets(view, contractId, [{ gateAccountId: GATE, ckdKey }]);
        need(found.tickets.every(row => row.ticket.rail === 'card'));
        return found;
    }

    // Only card_purchase for the approved device, publication and exact order
    // is exposed. No ticket key or unrestricted signing method crosses origins.
    function checkout(signal: AbortSignal): ViewerCheckout {
        return async request => {
            const intent = Object.freeze({ ...request });
            const { publicationId, sessionPublicKey, certificateSha256, price } = intent;
            const certificate = deviceCertificate({ ...binding, origin: viewerOrigin, sessionPublicKey });
            need(intent.contractId === contractId && /^[A-Za-z0-9._:-]{1,128}$/.test(publicationId)
                && /^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(sessionPublicKey)
                && hexEncode(sha256(utf8(certificate))) === certificateSha256
                && /^\$[0-9]+\.[0-9]{2}$/.test(price) && intent.consentVersion && await confirmPurchase(intent));
            const ckd = await open('enroll', signal);
            try {
                const { tickets, nextIndex } = await scan(ckd);
                signal.throwIfAborted();
                if (tickets.some(row => row.ticket.publication_id === publicationId && playableStatus(row.ticket.status))) {
                    throw new Error('ticket_exists');
                }
                const rootKey = deriveRootKey(ckd);
                let selected: string | undefined;
                let offered = false;
                const deadline = Date.now() + 30 * 60_000;
                return { nextIndex, async candidate(index) {
                    signal.throwIfAborted();
                    need(!offered && index === nextIndex && index <= 10_000 && Date.now() < deadline);
                    offered = true;
                    const key = ticketKey(rootKey, index);
                    return { ticketId: key.ticketId, publicKey: key.publicKey, index, async authorize(order) {
                        signal.throwIfAborted();
                        const id = order.orderId + ':' + order.paymentReferenceHmac;
                        need(Date.now() < deadline && (!selected || selected === id)
                            && /^[0-9a-f]{32}$/.test(order.orderId) && /^[0-9a-f]{64}$/.test(order.paymentReferenceHmac)
                            && order.ticketId === key.ticketId && order.publicationId === publicationId && order.currency === 'USD'
                            && order.grossMinor === BigInt(price.slice(1).replace('.', '')).toString()
                            && ['created','awaiting_payment','paid'].includes(order.status));
                        selected = id;
                        rootKey.fill(0);
                        return buildCardPurchaseDevice({ binding, ticket: key, publicationId, device: { sessionPublicKey, certificateSha256 },
                            paymentReferenceHmac: order.paymentReferenceHmac, grossMinor: order.grossMinor,
                            currency: order.currency, expiresAtMs: signatureExpiry(Date.now()) });
                    } };
                } };
            } finally { ckd.fill(0); }
        };
    }

    async function recover(device: DeviceKey, signal: AbortSignal) {
        const sessionPublicKey = device.sessionPublicKey;
        const until = Date.now() + 300_000;
        const ckd = await open('recover', signal);
        try {
            const { tickets } = await scan(ckd);
            signal.throwIfAborted();
            return tickets.filter(row => playableStatus(row.ticket.status)).map(({ ticket, key }) => {
                const { ticket_id: ticketId, publication_id: publicationId, device_epoch: epoch } = ticket;
                let used = false;
                return {
                    ticketId, publicationId,
                    async link(confirm: Parameters<typeof prepareViewerRecovery>[0]['confirm']) {
                        need(!used && Date.now() < until && sessionPublicKey === device.sessionPublicKey);
                        used = true;
                        return prepareViewerRecovery({
                            contractId, origin: viewerOrigin, publicationId, ticketId, index: key.index, view, signal, device,
                            confirm: intent => intent.deviceEpoch === epoch
                                && intent.sessionPublicKey === sessionPublicKey ? confirm(intent) : Promise.resolve(false),
                            openTicket: async () => ({
                                id: key.ticketId, publicKey: key.publicKey.slice(8),
                                sign(text) {
                                    need(Date.now() < until);
                                    return key.sign(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
                                },
                            }),
                        });
                    },
                };
            });
        } finally { ckd.fill(0); }
    }
    return { checkout, recover };
}
