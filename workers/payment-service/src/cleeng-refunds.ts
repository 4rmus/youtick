import type { CardEvent, EventOutcome } from './card-events';

// Reuse the same evidence at booking and before a void. Only the original signed
// sale can supply the currency. The ledger sale itself records the USD offer.
export const verifiedCleengRefund = `
    SELECT r.provider_event_id, r.order_id, r.amount_minor, o.charged_currency, r.occurred_at_ms,
           o.publication_id, o.creator_id
    FROM card_orders o
    JOIN card_ledger l ON l.order_id=o.order_id AND l.kind='sale' AND l.provider=o.provider
    JOIN card_events p ON p.provider=l.provider AND p.provider_event_id=l.provider_event_id AND p.order_id=o.order_id
    JOIN card_events r ON r.order_id=o.order_id AND r.provider=o.provider
    WHERE o.provider='cleeng' AND o.upload_request IS NULL
      AND l.creator_id=o.creator_id AND l.publication_id=o.publication_id
      AND l.amount_minor=o.gross_minor AND l.currency=o.currency
      AND (SELECT COUNT(*) FROM card_ledger WHERE order_id=o.order_id AND kind='sale')=1
      AND p.kind='purchase' AND p.outcome='applied' AND p.amount_minor=l.amount_minor AND p.currency=l.currency
      AND p.provider_payment_id=o.provider_payment_id AND p.provider_customer_id=o.provider_customer_id
      AND p.charged_minor=o.charged_minor AND p.charged_currency=o.charged_currency
      AND p.occurred_at_ms=o.paid_at_ms AND p.occurred_at_ms<=r.occurred_at_ms
      AND r.kind='refund' AND r.payment_gateway=p.payment_gateway AND p.payment_gateway IN ('adyen','paypal')
      AND r.provider_payment_id=o.provider_payment_id AND r.provider_customer_id=o.provider_customer_id
      AND r.amount_minor=o.charged_minor AND r.currency IN ('XXX',o.charged_currency)
      AND NOT EXISTS (SELECT 1 FROM card_events e WHERE e.order_id=o.order_id AND (
          (e.kind='purchase' AND (e.outcome IN ('review_required','amount_mismatch')
              OR e.payment_gateway IS NOT p.payment_gateway OR e.occurred_at_ms IS NOT p.occurred_at_ms))
          OR (e.kind IN ('refund','chargeback_lost') AND e.provider_event_id LIKE 'report:%'
              AND e.outcome IN ('processing','review_required'))
          OR (e.kind='refund' AND e.provider_payment_id=o.provider_payment_id AND
              (e.amount_minor<>o.charged_minor OR e.currency NOT IN ('XXX',o.charged_currency)
                OR e.payment_gateway IS NOT p.payment_gateway))))`;

// Store the second half of the pair, the debit and the queue transition in one
// transaction. An early refund never binds a payment or makes a ticket issuable.
export async function recordCleengTicket(db: D1Database, orderId: string, event: CardEvent, now: number): Promise<EventOutcome> {
    const { providerEventId: id, charge } = event;
    const statements = [
        db.prepare(`INSERT OR IGNORE INTO card_events (provider, provider_event_id, kind, order_id, outcome, received_at_ms,
            amount_minor, currency, occurred_at_ms, provider_payment_id, provider_customer_id, payment_gateway, charged_minor, charged_currency)
            SELECT 'cleeng', ?, ?, order_id, CASE
                WHEN ?='refund' THEN 'review_required'
                WHEN charged_minor IS NOT NULL AND (charged_minor IS NOT ? OR charged_currency IS NOT ?
                    OR (vat_minor IS NOT NULL AND vat_minor IS NOT COALESCE(?,vat_minor))) THEN 'review_required'
                WHEN status IN ('created','awaiting_payment') THEN 'applied' ELSE 'duplicate' END,
                ?, ?, ?, ?, ?, ?, ?, ?, ?
            FROM card_orders WHERE order_id=?`)
            .bind(id, event.kind, event.kind, charge?.gross ?? null, charge?.currency ?? null, charge?.vat ?? null,
                now, event.amountMinor, event.currency, event.occurredAtMs, event.providerPaymentId ?? null,
                event.providerCustomerId ?? null, event.paymentGateway ?? null, charge?.gross ?? null, charge?.currency ?? null, orderId),
    ];
    if (event.kind === 'purchase') {
        statements.push(
            db.prepare(`INSERT INTO card_ledger (provider, provider_event_id, order_id, kind, amount_minor, currency, publication_id, creator_id, occurred_at_ms)
                SELECT o.provider, p.provider_event_id, o.order_id, 'sale', o.gross_minor, o.currency, o.publication_id, o.creator_id, p.occurred_at_ms
                FROM card_orders o JOIN card_events p USING (provider,order_id)
                WHERE o.order_id=? AND p.provider_event_id=? AND p.kind='purchase' AND p.outcome='applied'
                    AND o.provider_payment_id=p.provider_payment_id
                    AND NOT EXISTS (SELECT 1 FROM card_ledger WHERE order_id=o.order_id AND kind='sale')`).bind(orderId, id),
            db.prepare(`UPDATE card_orders SET status='paid', paid_at_ms=?, updated_at_ms=?, charged_minor=?, charged_currency=?, vat_minor=?
                WHERE order_id=? AND status IN ('created','awaiting_payment') AND provider_payment_id=?
                AND EXISTS (SELECT 1 FROM card_ledger WHERE order_id=? AND kind='sale' AND provider_event_id=?)`)
                .bind(event.occurredAtMs, now, charge?.gross ?? null, charge?.currency ?? null, charge?.vat ?? null,
                    orderId, event.providerPaymentId ?? null, orderId, id),
        );
        // A later signed delivery can complete the charge for manual reconciliation.
        // It never replaces the original event used for automatic verification.
        if (charge) statements.push(db.prepare(`UPDATE card_orders SET charged_minor=?, charged_currency=?, vat_minor=COALESCE(vat_minor,?)
            WHERE order_id=? AND status IN ('paid','issued') AND provider_payment_id=?
                AND EXISTS (SELECT 1 FROM card_events WHERE order_id=? AND provider='cleeng' AND provider_event_id=?
                    AND kind='purchase' AND outcome='duplicate')
                AND (charged_minor IS NULL OR (charged_minor=? AND charged_currency=? AND vat_minor IS NULL))`)
            .bind(charge.gross, charge.currency, charge.vat, orderId, event.providerPaymentId ?? null, orderId, id,
                charge.gross, charge.currency));
    }
    statements.push(
        db.prepare(`INSERT INTO card_ledger (provider, provider_event_id, order_id, kind, amount_minor, currency, publication_id, creator_id, occurred_at_ms)
            SELECT 'cleeng', provider_event_id, order_id, 'refund', -amount_minor, charged_currency, publication_id, creator_id, occurred_at_ms
            FROM (${verifiedCleengRefund} AND o.order_id=? AND o.status IN ('paid','issued') AND r.outcome='review_required'
                AND NOT EXISTS (SELECT 1 FROM card_ledger WHERE order_id=o.order_id AND kind<>'sale')
                ORDER BY r.received_at_ms,r.provider_event_id LIMIT 1)`).bind(orderId),
        db.prepare(`UPDATE card_orders SET void_reason='refund', attempts=0, last_error=NULL, updated_at_ms=?,
            status=CASE WHEN status='paid' AND pending_tx_hash IS NULL THEN 'cancelled' ELSE 'void_pending' END
            WHERE order_id=? AND status IN ('paid','issued') AND EXISTS (
                SELECT 1 FROM card_ledger l JOIN card_events e USING (provider,provider_event_id,order_id)
                WHERE l.order_id=card_orders.order_id AND l.kind='refund' AND e.outcome='review_required'
                    AND e.provider_payment_id=card_orders.provider_payment_id)`).bind(now, orderId),
        db.prepare(`UPDATE card_events SET outcome=CASE WHEN provider_event_id IN
                (SELECT provider_event_id FROM card_ledger WHERE order_id=? AND kind='refund') THEN 'applied' ELSE 'duplicate' END
            WHERE order_id=? AND kind='refund' AND provider='cleeng' AND outcome='review_required'
                AND EXISTS (SELECT 1 FROM card_ledger WHERE order_id=? AND kind='refund')
                AND provider_event_id IN (SELECT provider_event_id FROM (${verifiedCleengRefund} AND o.order_id=?))`)
            .bind(orderId, orderId, orderId, orderId),
        db.prepare(`SELECT outcome FROM card_events WHERE provider='cleeng' AND provider_event_id=?`).bind(id),
    );
    const result = await db.batch<{ outcome: EventOutcome }>(statements);
    if (!result[0].meta.changes) return 'duplicate';
    return result.at(-1)!.results[0].outcome;
}
