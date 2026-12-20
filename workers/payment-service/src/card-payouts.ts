import { cardCurrencies } from '../../../protocol/youtick-market-v2/card-earnings';
import { ticketAccruals } from './card-earnings';

const reference = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);

function payment(body: Record<string, unknown>, timestamp: unknown, now: number) {
    const { creator, currency, amount_minor: amount } = body;
    if (typeof creator !== 'string' || !/^[a-f0-9]{64}$/.test(creator)
        || typeof currency !== 'string' || !cardCurrencies.includes(currency)
        || typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0
        || typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > now) {
        throw new Error('invalid_request');
    }
    return { creator, currency, amount, timestamp };
}

// A provider settlement line confirms funds received by YouTick, before the YouTick commission.
export async function recordSettlement(db: D1Database, provider: string, body: Record<string, unknown>, now: number) {
    const { creator, currency, amount, timestamp } = payment(body, body.received_at_ms, now);
    const { settlement_ref: ref, provider_order_id: offer, provider_payment_id: id } = body;
    if (Object.keys(body).length !== 7 || !reference(ref) || !reference(offer) || !reference(id)) throw new Error('invalid_request');
    const saved = await db.prepare(`${ticketAccruals}
        INSERT OR IGNORE INTO card_settlements
            (order_id, provider, settlement_ref, provider_payment_id, amount_minor, currency, received_at_ms, recorded_at_ms)
        SELECT order_id, ?, ?, provider_payment_id, credit, charged_currency, ?, ? FROM tickets
        WHERE state IN ('pending','held') AND status='issued' AND reversals=0 AND cost_report_id IS NOT NULL
            AND credit>=cut AND provider_order_id=? AND provider_payment_id=?
            AND charged_currency=? AND credit=? AND paid_at_ms<=?`)
        .bind(provider, creator, provider, provider, ref, timestamp, now, offer, id, currency, amount, timestamp).run();
    if (saved.meta.changes) return 'applied';
    if (await db.prepare(`SELECT 1 FROM card_settlements s JOIN card_orders o USING (order_id)
        WHERE s.provider=? AND s.settlement_ref=? AND s.provider_payment_id=? AND o.provider_order_id=?
        AND o.creator_id=? AND s.currency=? AND s.amount_minor=? AND s.received_at_ms=?`)
        .bind(provider, ref, id, offer, creator, currency, amount, timestamp).first()) return 'duplicate';
    throw new Error('settlement_mismatch');
}

// Record an already confirmed transfer. Never initiate a payment. The balance guard and insert
// are one SQL statement so concurrent receipts cannot spend the same available share twice.
export async function recordPayout(db: D1Database, provider: string, body: Record<string, unknown>, now: number) {
    const { creator, currency, amount, timestamp } = payment(body, body.paid_at_ms, now);
    const ref = body.receipt_ref;
    if (Object.keys(body).length !== 6 || !reference(ref) || body.confirmed !== true) throw new Error('invalid_request');
    // Inserting a late receipt must leave enough credit for every later receipt as well.
    const saved = await db.prepare(`${ticketAccruals}, movements AS (
            SELECT received_at_ms AS at_ms, share AS delta FROM tickets WHERE state='payable' AND charged_currency=?
            UNION ALL SELECT paid_at_ms, -amount_minor FROM creator_card_payments WHERE provider=? AND creator_id=? AND currency=?
            UNION ALL SELECT ?, 0
        ), balances AS (
            SELECT at_ms, SUM(delta) OVER (ORDER BY at_ms) AS available FROM movements
        )
        INSERT OR IGNORE INTO creator_card_payments
            (receipt_ref, provider, creator_id, currency, amount_minor, paid_at_ms, recorded_at_ms)
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM tickets)<=10000 AND ? <= (SELECT MIN(available) FROM balances WHERE at_ms>=?)`)
        .bind(provider, creator, provider, currency, provider, creator, currency, timestamp,
            ref, provider, creator, currency, amount, timestamp, now, amount, timestamp).run();
    if (saved.meta.changes) return 'applied';
    if (await db.prepare(`SELECT 1 FROM creator_card_payments WHERE receipt_ref=? AND provider=? AND creator_id=?
        AND currency=? AND amount_minor=? AND paid_at_ms=?`).bind(ref, provider, creator, currency, amount, timestamp).first()) return 'duplicate';
    throw new Error('payout_mismatch');
}
