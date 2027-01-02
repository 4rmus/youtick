// V2 card checkout (roadmap E8.2) against the payment service's card path. The ticket key is
// derived in the browser exactly as for a crypto purchase; the payment service only sees its public
// key and the `card_purchase` signature over the provider reference and the price. The buyer pays
// in the card provider's hosted checkout (Cleeng, merchant of record). A redirect or a widget
// message is never proof: the ticket counts only when `get_ticket` shows it on chain.
import { baseDecode, PublicKey } from 'near-api-js';
import { base64Decode } from '../crypto/codec';
import { temporaryViewFailure } from '../near-view';
import type { ViewerCheckout, ViewerOrderKey } from './viewer-client';
import { ticketIdFromPublicKey, deriveRootKey, ticketKey, type TicketKey } from '../ticket-keys/keys';
import { buildCardPurchaseDevice, signatureExpiry } from '../ticket-keys/messages';
import type { V2Config } from './config';
import type { DeviceKey } from './device-key';
import { CheckoutError } from './purchase';
import { playableStatus, readTicket, type MarketTicket, type ViewContract } from './tickets';

/** The card rail's provider environment; off unless set. Production waits for its own gate (E8.3). */
export type CardRail = 'sandbox';

export function cardRailFromEnv(value: string | undefined = process.env.NEXT_PUBLIC_V2_CARD_RAIL): CardRail | null {
    return value?.trim() === 'sandbox' ? 'sandbox' : null;
}

/**
 * The card price in US dollars as the payment service charges it (one cent = 10,000 micro USDC), or
 * null when the USDC price is not a whole number of cents (the service refuses such an order).
 */
export function cardPriceLabel(priceUsdc: string): string | null {
    if (!/^[1-9][0-9]{0,30}$/.test(priceUsdc)) return null;
    const micro = BigInt(priceUsdc);
    if (micro % 10_000n !== 0n) return null;
    const cents = micro / 10_000n;
    return `$${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
}

export const CLEENG_WIDGET_SCRIPT: Record<CardRail, string> = {
    sandbox: 'https://widgets.sandbox.cleeng.com/cleeng.js',
};

/** What the payment service returns for a new order; the session is not stored anywhere. */
export interface CardCheckoutSession {
    provider: 'cleeng';
    environment: CardRail;
    publisherId: string;
    offerId: string;
    jwt: string;
    refreshToken: string;
}

export interface CardOrder {
    orderId: string;
    status: 'created' | 'awaiting_payment' | 'paid' | 'issued' | 'void_pending' | 'voided' | 'cancelled';
    ticketId: string;
    publicationId: string;
    paymentReferenceHmac: string;
    grossMinor: string;
    currency: string;
    needsSignature: boolean;
}

export interface CardCheckoutDeps {
    view: ViewContract;
    signal?: AbortSignal;
    releaseUnusedIndex?: (index: number) => void;
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
}

const STATUSES: CardOrder['status'][] = ['created', 'awaiting_payment', 'paid', 'issued', 'void_pending', 'voided', 'cancelled'];
/** Ticket keys tried when an earlier, unpaid order already holds the next one. */
export const MAX_KEY_ATTEMPTS = 5;
const POLL_MS = 4_000;

function fetcherOf(deps: CardCheckoutDeps): typeof fetch {
    return deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
}

export async function cardRequest(fetcher: typeof fetch, url: string, method: 'GET' | 'POST', body?: unknown, timeoutMs = 30_000): Promise<{ status: number; value: Record<string, unknown> }> {
    let response: Response;
    try {
        response = await fetcher(url, {
            method, cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(timeoutMs),
            ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        });
    } catch {
        throw new CheckoutError('checkout_unavailable');
    }
    const value = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { status: response.status, value };
}

function errorCode(value: Record<string, unknown>, fallback: string): string {
    return typeof value.error === 'string' && /^[a-z_]{1,64}$/.test(value.error) ? value.error : fallback;
}

export function parseCardOrder(value: Record<string, unknown>): CardOrder {
    const order = {
        orderId: value.order_id, status: value.status, ticketId: value.ticket_id, publicationId: value.publication_id,
        paymentReferenceHmac: value.payment_reference_hmac, grossMinor: value.gross_minor, currency: value.currency,
        needsSignature: value.needs_signature,
    };
    if (typeof order.orderId !== 'string' || !/^[0-9a-f]{32}$/.test(order.orderId)
        || !STATUSES.includes(order.status as CardOrder['status'])
        || typeof order.ticketId !== 'string' || !/^[0-9a-f]{64}$/.test(order.ticketId)
        || typeof order.publicationId !== 'string' || typeof order.paymentReferenceHmac !== 'string' || !/^[0-9a-f]{64}$/.test(order.paymentReferenceHmac)
        || typeof order.grossMinor !== 'string' || !/^[1-9][0-9]{0,15}$/.test(order.grossMinor)
        || typeof order.currency !== 'string' || !/^[A-Z]{3}$/.test(order.currency) || typeof order.needsSignature !== 'boolean') {
        throw new CheckoutError('checkout_unavailable');
    }
    return order as CardOrder;
}

export function parseCheckoutSession(value: unknown, rail: CardRail): CardCheckoutSession {
    const session = value as Record<string, unknown> | null;
    if (!session || session.provider !== 'cleeng' || session.environment !== rail
        || typeof session.publisher_id !== 'string' || !/^[0-9]{1,20}$/.test(session.publisher_id)
        || typeof session.offer_id !== 'string' || !/^[A-Z][0-9]{6,12}(_[A-Z]{2})?$/.test(session.offer_id)
        || typeof session.jwt !== 'string' || typeof session.refresh_token !== 'string') {
        throw new CheckoutError('checkout_unavailable');
    }
    return {
        provider: 'cleeng', environment: rail, publisherId: session.publisher_id, offerId: session.offer_id,
        jwt: session.jwt, refreshToken: session.refresh_token,
    };
}

function sameOrder(value: Record<string, unknown>, expected: CardOrder) {
    const next = parseCardOrder(value);
    if (next.orderId !== expected.orderId || next.ticketId !== expected.ticketId || next.publicationId !== expected.publicationId
        || next.paymentReferenceHmac !== expected.paymentReferenceHmac || next.currency !== expected.currency
        || next.grossMinor !== expected.grossMinor) throw new CheckoutError('checkout_unavailable');
    return next;
}

/** Signs `card_purchase` with the ticket key for this order and stores it with the payment service. */
export async function signCardOrder(input: {
    config: V2Config; paymentServiceUrl: string; order: CardOrder; ticket: TicketKey | ViewerOrderKey; device: DeviceKey; deps: CardCheckoutDeps;
}): Promise<CardOrder> {
    const { order, ticket } = input;
    if (ticket.ticketId !== order.ticketId) throw new CheckoutError('checkout_unavailable');
    // Rebuild and verify the exact card message locally even if the
    // independent viewer service returned a different device or amount.
    const signedDevice = 'authorize' in ticket ? await ticket.authorize(Object.freeze({ ...order })) : null;
    const now = (input.deps.now ?? Date.now)();
    if ('authorize' in ticket && (!signedDevice || signedDevice.session_public_key !== input.device.sessionPublicKey
        || signedDevice.certificate_sha256 !== input.device.certificateSha256
        || !/^[1-9][0-9]{12}$/.test(signedDevice.expires_at_ms)
        || Number(signedDevice.expires_at_ms) <= now || Number(signedDevice.expires_at_ms) > now + 600_000)) {
        throw new CheckoutError('checkout_unavailable');
    }
    const signer: TicketKey = 'authorize' in ticket ? {
        ...ticket, sign(text) {
            const signature = signedDevice!.signature;
            if (!PublicKey.from(ticket.publicKey).verify(new TextEncoder().encode(text), base64Decode(signature))) {
                throw new CheckoutError('checkout_unavailable');
            }
            return signature;
        },
    } : ticket;
    const device = buildCardPurchaseDevice({
        binding: { network: input.config.auth.network, contractId: input.config.marketContractId }, ticket: signer, publicationId: order.publicationId,
        device: { sessionPublicKey: input.device.sessionPublicKey, certificateSha256: input.device.certificateSha256 },
        paymentReferenceHmac: order.paymentReferenceHmac, grossMinor: order.grossMinor, currency: order.currency,
        expiresAtMs: signedDevice?.expires_at_ms ?? signatureExpiry(now),
    });
    input.deps.signal?.throwIfAborted();
    const signed = await cardRequest(fetcherOf(input.deps), `${input.paymentServiceUrl}/v1/card-orders/${order.orderId}/device`, 'POST', device);
    if (signed.status !== 200) throw new CheckoutError(errorCode(signed.value, 'checkout_unavailable'));
    return sameOrder(signed.value, order);
}

/**
 * Opens a card order with the first unused ticket key from `startIndex` and signs it. `startIndex`
 * comes from the recovery scan; an index held by an earlier unpaid order is skipped.
 */
export async function openCardOrder(input: {
    config: V2Config; paymentServiceUrl: string; rail: CardRail;
    publicationId: string; expectedPrice: string; device: DeviceKey; deps: CardCheckoutDeps;
    /** The instant-access consent version the buyer ticked; stored with the order. */
    consentVersion: string;
} & ({ viewer: ViewerCheckout; ckdKey?: never; startIndex?: never }
    | { viewer?: never; ckdKey: Uint8Array; startIndex: number })): Promise<{ order: CardOrder; ticket: TicketKey | ViewerOrderKey; ticketIndex: number; checkout: CardCheckoutSession }> {
    if ('viewer' in input && (typeof input.viewer !== 'function' || 'ckdKey' in input || 'startIndex' in input
        || input.config.auth.network !== 'testnet' || input.paymentServiceUrl !== input.config.paymentServiceUrl
        || input.rail !== 'sandbox')) throw new CheckoutError('checkout_unavailable');
    const viewer = input.viewer ? await input.viewer(Object.freeze({
        contractId: input.config.marketContractId, publicationId: input.publicationId, price: input.expectedPrice,
        consentVersion: input.consentVersion, sessionPublicKey: input.device.sessionPublicKey,
        certificateSha256: input.device.certificateSha256,
    })) : null;
    if (input.viewer && !viewer) throw new CheckoutError('checkout_unavailable');
    const start = viewer ? viewer.nextIndex : input.startIndex!;
    const root = viewer ? null : deriveRootKey(input.ckdKey!);
    const fetcher = fetcherOf(input.deps);
    for (let attempt = 0; attempt < MAX_KEY_ATTEMPTS; attempt += 1) {
        const ticketIndex = start + attempt;
        const ticket = viewer ? await viewer.candidate(ticketIndex) : ticketKey(root!, ticketIndex);
        if (viewer && (!Number.isSafeInteger(ticketIndex) || ticketIndex < 0 || ticketIndex > 10_000
            || ticket.index !== ticketIndex || !('authorize' in ticket) || typeof ticket.authorize !== 'function'
            || !/^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(ticket.publicKey)
            || baseDecode(ticket.publicKey.slice(8)).length !== 32
            || ticketIdFromPublicKey(baseDecode(ticket.publicKey.slice(8))) !== ticket.ticketId)) {
            throw new CheckoutError('checkout_unavailable');
        }
        // Allow for two Market reads with two shared retries, then three Cleeng calls. Never replay a lost POST.
        input.deps.signal?.throwIfAborted();
        const created = await cardRequest(fetcher, `${input.paymentServiceUrl}/v1/card-orders`, 'POST', {
            publication_id: input.publicationId, ticket_public_key: ticket.publicKey, consent_version: input.consentVersion,
        }, 60_000);
        if (created.status === 409 && created.value?.error === 'ticket_key_used') {
            // Never skip past an unresolved order in the independent key space.
            if (viewer) throw new CheckoutError('card_payment_timeout');
            continue;
        }
        if (created.status === 503 && created.value?.error === 'rpc_unavailable' && Object.keys(created.value).length === 1) {
            // The service stopped before creating an order. Earlier conflicts still hold their keys.
            for (let index = ticketIndex; !viewer && index < start + MAX_KEY_ATTEMPTS; index++) {
                input.deps.releaseUnusedIndex?.(index);
            }
            throw new CheckoutError('card_check_unavailable');
        }
        if (created.status !== 201) throw new CheckoutError(errorCode(created.value, 'checkout_unavailable'));
        const checkout = parseCheckoutSession(created.value.checkout, input.rail);
        const draft = parseCardOrder(created.value);
        if (draft.publicationId !== input.publicationId || draft.currency !== 'USD'
            || cardPriceLabel(String(BigInt(draft.grossMinor) * 10_000n)) !== input.expectedPrice) throw new CheckoutError('price_mismatch');
        const order = await signCardOrder({ ...input, order: draft, ticket });
        return { order, ticket, ticketIndex, checkout };
    }
    throw new CheckoutError('ticket_exists');
}

/** A new provider session for an order that is still open (the provider's expires after minutes). */
export async function refreshCardCheckout(input: { paymentServiceUrl: string; rail: CardRail; order: CardOrder; deps: CardCheckoutDeps }): Promise<CardCheckoutSession> {
    const refreshed = await cardRequest(fetcherOf(input.deps), `${input.paymentServiceUrl}/v1/card-orders/${input.order.orderId}/checkout`, 'POST', {});
    if (refreshed.status !== 200) throw new CheckoutError(errorCode(refreshed.value, 'checkout_unavailable'));
    sameOrder(refreshed.value, input.order);
    return parseCheckoutSession(refreshed.value.checkout, input.rail);
}

/**
 * Follows an order until its ticket is on chain. A payment that lands after the ticket key's
 * signature expired is signed again; a refunded or cancelled order ends the wait. `signal` stops it
 * (the buyer left the page); the order then continues on the service and the ticket still appears
 * in My tickets once issued.
 */
export async function waitForCardTicket(input: {
    config: V2Config; paymentServiceUrl: string; order: CardOrder; ticket: TicketKey | ViewerOrderKey; device: DeviceKey; deps: CardCheckoutDeps;
    signal?: AbortSignal; timeoutMs?: number; onStatus?: (status: CardOrder['status']) => void;
}): Promise<MarketTicket> {
    const sleep = input.deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    const now = input.deps.now ?? Date.now;
    const deadline = now() + (input.timeoutMs ?? 30 * 60 * 1000);
    const fetcher = fetcherOf(input.deps);
    let order = input.order;
    while (now() < deadline) {
        if (input.signal?.aborted) throw new CheckoutError('checkout_left');
        let delay = POLL_MS;
        if (order.status === 'issued') {
            const onChain = await readTicket(input.deps.view, input.config.marketContractId, order.ticketId).catch(error => {
                if (error instanceof Error && error.message === 'near_view_http_429') delay = 60_000;
                else if (!temporaryViewFailure(error)) throw error;
                return null;
            });
            if (input.signal?.aborted) throw new CheckoutError('checkout_left');
            if (onChain && onChain.rail === 'card' && playableStatus(onChain.status) && onChain.ticket_public_key === input.ticket.publicKey
                && onChain.publication_id === order.publicationId && onChain.card?.gross_minor === order.grossMinor
                && onChain.card.currency === order.currency && onChain.card.payment_reference_hmac === order.paymentReferenceHmac) return onChain;
        } else if (order.status === 'void_pending') {
            throw new CheckoutError('card_void_pending');
        } else if (order.status === 'cancelled' || order.status === 'voided') {
            throw new CheckoutError('card_payment_cancelled');
        } else if (order.needsSignature) {
            order = await signCardOrder({ ...input, order });
            input.onStatus?.(order.status);
            continue;
        }
        await sleep(delay);
        if (input.signal?.aborted) throw new CheckoutError('checkout_left');
        if (now() >= deadline) break;
        // A lost status read cannot invalidate the order. Only poll the same ID, never replay a POST.
        const read = await cardRequest(fetcher, `${input.paymentServiceUrl}/v1/card-orders/${order.orderId}`, 'GET')
            .catch(() => null);
        if (input.signal?.aborted) throw new CheckoutError('checkout_left');
        if (read?.status === 200) {
            order = sameOrder(read.value, input.order);
            input.onStatus?.(order.status);
        }
    }
    throw new CheckoutError('card_payment_timeout');
}
