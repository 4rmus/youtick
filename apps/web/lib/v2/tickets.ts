// Reads V2 tickets from the Market contract (final state) and runs the recovery scan.
import { retryView } from '../near-view';
import { scanTickets } from '../ticket-keys/recovery';
import type { TicketKey } from '../ticket-keys/keys';

// `watched_in_escrow`: a crypto ticket watched while its money is still in escrow (refundable
// through youtick for 30 days). `watched`: a card ticket, or a testnet crypto ticket the earlier
// contract settled on watch.
export type TicketStatus = 'purchased' | 'watched' | 'watched_in_escrow' | 'refunded' | 'released' | 'voided';

export interface TicketDevice {
    session_public_key: string;
    certificate_sha256: string;
    authorized_at_ms: string;
    expires_at_ms: string;
}

export interface MarketTicket {
    ticket_id: string;
    ticket_public_key: string;
    publication_id: string;
    creator_id: string;
    rail: 'crypto' | 'card';
    status: TicketStatus;
    gross_usdc_micro: string;
    card?: { gross_minor: string; currency: string; payment_reference_hmac?: string } | null;
    purchased_at_ms: string;
    device_epoch: number;
    devices: TicketDevice[];
}

export type ViewContract = <T>(contractId: string, method: string, args: Record<string, unknown>) => Promise<T>;

const STATUSES: TicketStatus[] = ['purchased', 'watched', 'watched_in_escrow', 'refunded', 'released', 'voided'];
const DECIMAL = /^(0|[1-9][0-9]{0,38})$/;

// Keep the scan cursor on the failed window. The read proxy returns Retry-After: 60.
export function ticketScanView(view: ViewContract, signal: AbortSignal, waiting: (limited: boolean) => void): ViewContract {
    return (contract, method, args) => retryView(() => {
        signal.throwIfAborted();
        return view(contract, method, args);
    }, async () => {
        signal.throwIfAborted();
        waiting(true);
        try {
            await new Promise<void>(resolve => {
                const timer = setTimeout(done, 60_000);
                function done() {
                    clearTimeout(timer);
                    signal.removeEventListener('abort', done);
                    resolve();
                }
                signal.addEventListener('abort', done, { once: true });
            });
        } finally {
            waiting(false);
        }
    });
}

/** Accepts only the fields this page uses, in the shapes the contract returns. */
export function parseTicket(value: unknown, ticketId: string): MarketTicket | null {
    if (value === null) return null;
    const ticket = value as Partial<MarketTicket> | undefined;
    if (!ticket || typeof ticket !== 'object' || ticket.ticket_id !== ticketId
        || typeof ticket.publication_id !== 'string' || typeof ticket.creator_id !== 'string'
        || typeof ticket.ticket_public_key !== 'string' || (ticket.rail !== 'crypto' && ticket.rail !== 'card')
        || !STATUSES.includes(ticket.status as TicketStatus)
        || typeof ticket.gross_usdc_micro !== 'string' || !DECIMAL.test(ticket.gross_usdc_micro)
        || typeof ticket.purchased_at_ms !== 'string' || !DECIMAL.test(ticket.purchased_at_ms)
        || !Number.isSafeInteger(ticket.device_epoch) || !Array.isArray(ticket.devices)
        || !ticket.devices.every((device) => device && typeof device.session_public_key === 'string'
            && typeof device.expires_at_ms === 'string' && DECIMAL.test(device.expires_at_ms)
            && typeof device.authorized_at_ms === 'string' && DECIMAL.test(device.authorized_at_ms))) {
        throw new Error('invalid_ticket');
    }
    if (ticket.rail === 'card' && ticket.card != null) {
        const { gross_minor, currency, payment_reference_hmac } = ticket.card;
        if (typeof gross_minor !== 'string' || !/^[1-9]\d{0,19}$/.test(gross_minor)
            || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw new Error('invalid_ticket');
        if (payment_reference_hmac !== undefined && (typeof payment_reference_hmac !== 'string' || !/^[a-f0-9]{64}$/.test(payment_reference_hmac))) {
            throw new Error('invalid_ticket');
        }
        return { ...ticket, card: { gross_minor, currency, payment_reference_hmac } } as MarketTicket;
    }
    return ticket as MarketTicket;
}

export function readTicket(view: ViewContract, contractId: string, ticketId: string): Promise<MarketTicket | null> {
    return view<unknown>(contractId, 'get_ticket', { ticket_id: ticketId }).then((value) => parseTicket(value, ticketId));
}

export interface OwnedTicket {
    key: TicketKey;
    ticket: MarketTicket;
    /** The gate whose CKD secret derives this ticket's key. */
    gateAccountId: string;
}

/** The in-memory input to the ticket KDF, scoped to its private or CKD source. */
export interface GateKey {
    gateAccountId: string;
    ckdKey: Uint8Array;
}

/**
 * Runs the recovery scan with every CKD key of the session (current gate first). Different gates
 * give different secrets, so their tickets never overlap. `nextIndex` is the current gate's only:
 * new purchases always use the current gate.
 */
export async function findOwnedTickets(view: ViewContract, contractId: string, keys: readonly GateKey[]) {
    if (keys.length === 0) throw new Error('no_ckd_key');
    const tickets: OwnedTicket[] = [];
    let legacy = false;
    async function lookup(ids: string[]): Promise<(MarketTicket | null)[]> {
        if (!legacy && ids.length > 1) {
            try {
                const rows = await view<unknown>(contractId, 'get_tickets', { ticket_ids: ids });
                if (!Array.isArray(rows) || rows.length !== ids.length) throw new Error('invalid_ticket_lookup');
                return rows.map((row, i) => parseTicket(row, ids[i]));
            } catch (error) {
                if (!(error instanceof Error) || error.message !== 'near_view_method_not_found') throw error;
                legacy = true;
            }
        }
        const rows = [];
        for (const id of ids) rows.push(await readTicket(view, contractId, id));
        return rows;
    }
    let nextIndex = 0;
    for (const [position, { gateAccountId, ckdKey }] of keys.entries()) {
        const result = await scanTickets(ckdKey, lookup);
        for (const { key, ticket } of result.tickets) {
            if (ticket.ticket_public_key !== key.publicKey || (gateAccountId.startsWith('private:') && ticket.rail !== 'card')
                || (gateAccountId.startsWith('wallet:') && ticket.rail !== 'crypto')) {
                throw new Error('invalid_ticket');
            }
            tickets.push({ key, ticket, gateAccountId });
        }
        if (position === 0) nextIndex = result.nextIndex;
    }
    return { tickets, nextIndex };
}

// Checkout needs no signing keys in its query result. Only the current gate supplies nextIndex.
export async function checkoutTickets(view: ViewContract, contractId: string, keys: readonly GateKey[], publicationId: string) {
    const { tickets, nextIndex } = await findOwnedTickets(view, contractId, keys);
    return { owned: tickets.some(({ ticket }) => ticket.publication_id === publicationId && playableStatus(ticket.status)), nextIndex };
}

export function deviceIsListed(ticket: MarketTicket, sessionPublicKey: string, nowMs: number): boolean {
    return ticket.devices.some((device) => device.session_public_key === sessionPublicKey && Number(device.expires_at_ms) > nowMs);
}

/** Statuses the Bridge plays: purchased (marked watched first), watched, watched_in_escrow and released. */
export function playableStatus(status: TicketStatus): boolean {
    return status === 'purchased' || status === 'watched' || status === 'watched_in_escrow' || status === 'released';
}

/** The contract's refund window: 30 days after purchase (takedowns are handled by youtick). */
export const REFUND_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** youtick's answer time. A request must leave it before the window closes and the escrow releases. */
export const REFUND_DECISION_MS = 72 * 60 * 60 * 1000;

/**
 * A crypto ticket whose money is still in escrow, requested early enough for a decision in the
 * window. After a takedown the contract keeps the refund open with no time limit, and youtick
 * refunds without review.
 */
export function refundRequestable(ticket: MarketTicket, nowMs: number, takenDown = false): boolean {
    if (ticket.rail !== 'crypto' || (ticket.status !== 'purchased' && ticket.status !== 'watched_in_escrow')) return false;
    return takenDown || refundDeadline(ticket) > nowMs;
}

export function refundDeadline(ticket: MarketTicket) {
    return Number(ticket.purchased_at_ms) + REFUND_WINDOW_MS - REFUND_DECISION_MS;
}

export interface TicketPublication {
    publication_id: string;
    title?: string;
    generation?: number;
    availability: string;
}

/** Reuse the takedown check to identify the work on every ticket. */
export async function ticketPublications(view: ViewContract, contractId: string, publicationIds: readonly string[]) {
    const publications = new Map<string, TicketPublication>();
    for (const publicationId of new Set(publicationIds)) {
        const item = await view<TicketPublication | null>(contractId, 'get_publication', { publication_id: publicationId });
        if (item?.publication_id === publicationId) publications.set(publicationId, item);
    }
    return publications;
}
