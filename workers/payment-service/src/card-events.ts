// Card path (roadmap E8): applies verified card provider events to the order book. Only an event a
// provider adapter has authenticated reaches this module; a browser redirect never does. Each
// transition is a conditional update, so a redelivered or reordered event cannot move an order
// backwards, and each event is stored once under the provider's own id.

import { recordCleengTicket } from './cleeng-refunds';

export type CardEventKind = 'purchase' | 'refund' | 'chargeback_opened' | 'chargeback_lost' | 'chargeback_won';

/** A provider event after authentication, in youtick's terms (src/card-provider.ts). */
export interface CardEvent {
    providerEventId: string;
    kind: CardEventKind;
    providerOrderId: string;
    /** Another exact spelling of the same offer from the authenticated provider adapter. */
    alternateProviderOrderId?: string;
    /** Provider's per-order customer reference, when present. */
    customerOrderId?: string;
    providerCustomerId?: string;
    providerPaymentId?: string;
    /** Set only for web payments eligible for automatic full refund matching. */
    paymentGateway?: string;
    disputeId?: string;
    /** The signed offer or the reported reversal, in minor units. */
    amountMinor: number;
    currency: string;
    charge?: { gross: number; vat: number | null; currency: string };
    occurredAtMs: number;
}

export type EventOutcome = 'applied' | 'recorded' | 'duplicate' | 'unknown_order' | 'amount_mismatch' | 'order_not_open' | 'already_closed' | 'review_required';

interface OrderRow {
    order_id: string;
    is_upload: number;
    publication_id: string;
    creator_id: string;
    gross_minor: number;
    currency: string;
    status: string;
    pending_tx_hash: string | null;
    provider_customer_id: string | null;
    provider_payment_id: string | null;
    paid_at_ms: number | null;
    charged_minor: number | null;
    charged_currency: string | null;
}

const EVENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function validCardEvent(event: CardEvent): boolean {
    return typeof event.providerEventId === 'string' && typeof event.providerOrderId === 'string'
        && EVENT_ID.test(event.providerEventId) && EVENT_ID.test(event.providerOrderId)
        && ['purchase', 'refund', 'chargeback_opened', 'chargeback_lost', 'chargeback_won'].includes(event.kind)
        && Number.isSafeInteger(event.amountMinor) && event.amountMinor > 0 && /^[A-Z]{3}$/.test(event.currency)
        && Number.isSafeInteger(event.occurredAtMs) && event.occurredAtMs > 0;
}

async function transition(db: D1Database, orderId: string, from: string[], fields: Record<string, string | number | null>, nowMs: number,
    also: 'pending_tx_hash IS NULL' | null = null): Promise<boolean> {
    const names = Object.keys(fields);
    const result = await db.prepare(`UPDATE card_orders SET ${names.map((name) => `${name} = ?`).join(', ')}, updated_at_ms = ?
        WHERE order_id = ? AND status IN (${from.map(() => '?').join(', ')})${also ? ` AND ${also}` : ''}`)
        .bind(...names.map((name) => fields[name]), nowMs, orderId, ...from).run();
    return Boolean(result.meta?.changes);
}

async function ledger(db: D1Database, provider: string, event: CardEvent, order: OrderRow, kind: 'sale' | 'refund' | 'chargeback') {
    // One ticket payment and at most one full reversal, even across delivery IDs. Uploads
    // retain their separate multi-payment recovery rules. Never rewrite historical duplicates.
    const result = await db.prepare(`INSERT OR IGNORE INTO card_ledger (provider, provider_event_id, order_id, kind, amount_minor, currency, publication_id,
        creator_id, occurred_at_ms, upload_payment_id) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE ? OR NOT EXISTS (SELECT 1 FROM card_ledger WHERE order_id=? AND (kind='sale')=?)`)
        .bind(provider, event.providerEventId, order.order_id, kind, kind === 'sale' ? event.amountMinor : -event.amountMinor,
            event.currency, order.publication_id, order.creator_id, event.occurredAtMs, order.is_upload ? event.providerPaymentId ?? null : null,
            order.is_upload, order.order_id, Number(kind === 'sale')).run();
    if (result.meta.changes || order.is_upload) return 'inserted';
    const existing = await db.prepare(`SELECT provider_event_id, kind, amount_minor, currency, occurred_at_ms FROM card_ledger WHERE order_id=? AND (kind='sale')=? LIMIT 2`)
        .bind(order.order_id, Number(kind === 'sale')).all<{ provider_event_id: string; kind: string; amount_minor: number; currency: string; occurred_at_ms: number }>();
    const [row] = existing.results;
    // A statement may predate webhook receipt. Conflicting statement times still block payouts.
    return existing.results.length === 1 && row.kind === kind && row.currency === event.currency
        && (kind === 'sale' || !event.providerEventId.startsWith('report:') || row.occurred_at_ms === event.occurredAtMs
            || (provider === 'cleeng' && kind === 'refund' && !row.provider_event_id.startsWith('report:')
                && event.occurredAtMs < row.occurred_at_ms))
        && row.amount_minor === (kind === 'sale' ? event.amountMinor : -event.amountMinor) ? 'duplicate' : 'review_required';
}

/** Refund or lost chargeback: before any send the order is cancelled; after one the ticket must be voided. */
async function close(db: D1Database, order: OrderRow, reason: 'refund' | 'chargeback', nowMs: number): Promise<boolean> {
    if (order.status === 'created' || order.status === 'awaiting_payment' || (order.status === 'paid' && !order.pending_tx_hash)) {
        // `pending_tx_hash IS NULL` in the update itself: the operator may store a send between the
        // read above and this write, and then the order must be voided, not cancelled.
        if (await transition(db, order.order_id, [order.status], { status: 'cancelled', void_reason: reason }, nowMs, 'pending_tx_hash IS NULL')) return true;
    }
    // A send may be in flight or done: the operator voids whatever lands (src/card-operator.ts).
    return transition(db, order.order_id, ['paid', 'issued'], { status: 'void_pending', void_reason: reason, attempts: 0, last_error: null }, nowMs);
}

export async function applyCardEvent(db: D1Database, provider: string, event: CardEvent, nowMs: number): Promise<EventOutcome> {
    if (!validCardEvent(event)) throw new Error('invalid_event');
    const report = event.providerEventId.startsWith('report:');
    if (!report && await db.prepare(`SELECT 1 FROM card_events WHERE provider = ? AND provider_event_id = ?`)
        .bind(provider, event.providerEventId).first()) return 'duplicate';
    const matches = await db.prepare(`SELECT order_id, publication_id, creator_id, gross_minor, currency, status, pending_tx_hash,
        upload_request IS NOT NULL AS is_upload, provider_customer_id, provider_payment_id, paid_at_ms, charged_minor, charged_currency FROM card_orders
        WHERE provider = ? AND provider_order_id IN (?, ?)`)
        .bind(provider, event.providerOrderId, event.alternateProviderOrderId ?? null).all<OrderRow>();
    // Never choose between two orders, even when one ID is an exact match.
    let order = matches.results.length === 1 ? matches.results[0] : null;
    let extraUploadSale = false;
    if (order && report) {
        // A report confirms an existing payment, never establishes a new binding.
        if (event.providerPaymentId && order.provider_payment_id !== event.providerPaymentId) order = null;
        else if (!order.is_upload && !event.providerPaymentId && (provider === 'cleeng' || order.provider_payment_id)) order = null;
    } else if (order && event.providerPaymentId) {
        if ((order.provider_customer_id && order.provider_customer_id !== event.providerCustomerId)
            || (event.customerOrderId && event.customerOrderId !== order.order_id)) {
            order = null;
        } else if (order.provider_payment_id && order.provider_payment_id !== event.providerPaymentId) {
            // A second purchase of the same offer must be reported, never fulfilled again.
            extraUploadSale = Boolean(order.is_upload && event.kind === 'purchase' && order.provider_customer_id === event.providerCustomerId);
            if (!extraUploadSale) order = null;
        } else if (!order.provider_payment_id && (event.kind === 'purchase'
            ? event.amountMinor === order.gross_minor && event.currency === order.currency
            : provider !== 'cleeng' || order.is_upload)) {
            // An early Cleeng ticket refund must not bind the payment before the signed sale.
            const bound = await db.prepare(`UPDATE OR IGNORE card_orders SET provider_payment_id = ? WHERE order_id = ?
                AND (status IN ('created', 'awaiting_payment') OR (status = 'cancelled' AND upload_request IS NOT NULL AND ? = 'purchase'))
                AND (provider_payment_id IS NULL OR provider_payment_id = ?)`)
                .bind(event.providerPaymentId, order.order_id, event.kind, event.providerPaymentId).run();
            if (!bound.meta?.changes) {
                // A matching sale may already have advanced to paid or issued.
                const current = await db.prepare(`SELECT status, pending_tx_hash FROM card_orders
                    WHERE order_id = ? AND provider_payment_id = ?`)
                    .bind(order.order_id, event.providerPaymentId).first<Pick<OrderRow, 'status' | 'pending_tx_hash'>>();
                order = current ? { ...order, ...current } : null;
            }
        }
    }
    const save = (outcome: EventOutcome | 'processing') => db.prepare(`INSERT OR IGNORE INTO card_events
        (provider, provider_event_id, kind, order_id, outcome, received_at_ms, amount_minor, currency, dispute_id, occurred_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(provider, event.providerEventId, event.kind, order?.order_id ?? null, outcome, nowMs,
            event.amountMinor, event.currency, event.disputeId ?? null, event.occurredAtMs).run();
    if (report) {
        if (event.occurredAtMs > nowMs || event.occurredAtMs < (order?.paid_at_ms ?? 0)) throw new Error('invalid_event');
        // Claim the statement line before a ledger or ticket change. An interrupted import
        // can resume only with the same payment binding and evidence.
        const saved = await save(order ? 'processing' : 'unknown_order');
        if (!saved.meta.changes) {
            const prior = order && await db.prepare(`SELECT outcome FROM card_events
                WHERE provider=? AND provider_event_id=? AND order_id=? AND kind=? AND amount_minor=? AND currency=?
                    AND dispute_id IS ? AND occurred_at_ms=?`)
                .bind(provider, event.providerEventId, order.order_id, event.kind, event.amountMinor, event.currency,
                    event.disputeId ?? null, event.occurredAtMs).first<{ outcome: string }>();
            if (!prior) throw new Error('report_conflict');
            if (prior.outcome !== 'processing') return 'duplicate';
        }
        if (!order) return 'unknown_order';
    }
    let outcome: EventOutcome = 'recorded';
    if (!order) {
        outcome = 'unknown_order';
    } else if (event.kind === 'purchase') {
        if (event.amountMinor !== order.gross_minor || event.currency !== order.currency) {
            // Never issue a ticket for a different amount than the ticket key signed.
            outcome = 'amount_mismatch';
        } else if (provider === 'cleeng' && !order.is_upload) {
            return recordCleengTicket(db, order.order_id, event, nowMs);
        } else {
            const charge = event.charge;
            if (!order.is_upload && charge) {
                const saved = await db.prepare(`UPDATE card_orders SET charged_minor=?, charged_currency=?, vat_minor=COALESCE(vat_minor,?)
                    WHERE order_id=? AND (charged_minor IS NULL OR (charged_minor=? AND charged_currency=?
                        AND (vat_minor IS NULL OR vat_minor=COALESCE(?,vat_minor))))`)
                    .bind(charge.gross, charge.currency, charge.vat, order.order_id, charge.gross, charge.currency, charge.vat).run();
                if (!saved.meta.changes) outcome = 'review_required';
            }
            const entry = await ledger(db, provider, event, order, 'sale');
            if (entry === 'review_required') outcome = entry;
            if (outcome !== 'review_required') {
                const applied = !extraUploadSale && await transition(db, order.order_id, ['created', 'awaiting_payment'],
                    { status: 'paid', paid_at_ms: event.occurredAtMs }, nowMs);
                outcome = applied ? 'applied' : entry === 'duplicate' ? 'duplicate' : 'order_not_open';
            }
        }
    } else if (!report && provider === 'cleeng' && !order.is_upload && event.kind === 'refund') {
        return recordCleengTicket(db, order.order_id, event, nowMs);
    } else if (event.kind === 'refund' || event.kind === 'chargeback_lost') {
        const kind = event.kind === 'refund' ? 'refund' : 'chargeback';
        const full = event.currency !== 'XXX' && event.currency === (order.charged_currency ?? order.currency)
            && event.amountMinor === (order.charged_minor ?? order.gross_minor) && (provider !== 'cleeng' || order.charged_minor !== null);
        const confirmed = full && !await db.prepare(`SELECT 1 FROM card_events WHERE order_id=? AND kind='purchase'
            AND outcome='review_required' LIMIT 1`).bind(order.order_id).first();
        const entry = order.is_upload || confirmed ? await ledger(db, provider, event, order, kind) : 'review_required';
        if (entry === 'review_required') outcome = entry;
        else if (await close(db, order, kind, nowMs)) outcome = 'applied';
        else outcome = entry === 'duplicate' ? 'duplicate' : 'already_closed';
    } else {
        // An opened or won chargeback changes no ticket; it is kept for reconciliation.
        outcome = 'recorded';
    }
    if (report) {
        await db.prepare(`UPDATE card_events SET outcome=? WHERE provider=? AND provider_event_id=? AND outcome='processing'`)
            .bind(outcome, provider, event.providerEventId).run();
    } else await save(outcome);
    return outcome;
}
