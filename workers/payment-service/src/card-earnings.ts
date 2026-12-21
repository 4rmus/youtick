import { cardCurrencies, combineCardEarnings, type CardBalance, type CardEarnings, type CardScreening } from '../../../protocol/youtick-market-v2/card-earnings';

// Half a cent rounds up per ticket, not per batch. The processor fee never reduces the fee base.
const commission = (net: number) => Number((BigInt(net) + 10n) / 20n);

/** A normalized, operator-verified provider report line. It cannot create an order or issue a ticket. */
export async function recordCardCosts(db: D1Database, provider: string, body: Record<string, unknown>) {
    const { report_id: id, provider_order_id: offer, provider_payment_id: payment, gross_minor: gross,
        vat_minor: vat, fee_minor: fee, currency } = body;
    if (Object.keys(body).length !== 7 || typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)
        || typeof offer !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(offer)
        || typeof payment !== 'string' || !/^[1-9][0-9]{0,19}$/.test(payment)
        || typeof currency !== 'string' || !cardCurrencies.includes(currency)
        || typeof gross !== 'number' || typeof vat !== 'number' || typeof fee !== 'number'
        || ![gross, vat, fee].every(n => Number.isSafeInteger(n) && n >= 0)
        || gross <= vat || fee > gross - vat - commission(gross - vat)) throw new Error('invalid_request');
    const match = `provider=? AND provider_order_id=? AND provider_payment_id=? AND upload_request IS NULL
        AND status IN ('paid','issued','void_pending','voided','cancelled')
        AND charged_minor=? AND charged_currency=? AND (vat_minor IS NULL OR vat_minor=?)
        AND (currency<>charged_currency OR gross_minor=charged_minor-?)
        AND (SELECT COUNT(*) FROM card_ledger WHERE order_id=card_orders.order_id AND kind='sale')=1`;
    const args = [provider, offer, payment, gross, currency, vat, vat];
    const saved = await db.prepare(`UPDATE OR IGNORE card_orders SET processing_fee_minor=?, cost_report_id=?, vat_minor=?
        WHERE ${match} AND cost_report_id IS NULL`).bind(fee, id, vat, ...args).run();
    if (saved.meta.changes) return 'applied';
    if (await db.prepare(`SELECT 1 FROM card_orders WHERE ${match} AND cost_report_id=? AND processing_fee_minor=?`)
        .bind(...args, id, fee).first()) return 'duplicate';
    throw new Error('cost_report_mismatch');
}

// Use the same verified ticket rows for the Studio snapshot and the conditional payment write.
// SQLite performs integer division here, matching the per-ticket rounding in commission().
export const ticketAccruals = `WITH facts AS (
    SELECT o.order_id, o.publication_id, o.status, o.gross_minor, o.currency, o.provider_order_id,
        o.provider_payment_id, o.paid_at_ms, o.cost_report_id, o.charged_currency, o.charged_minor, o.vat_minor,
        o.processing_fee_minor, o.charged_minor-o.vat_minor-o.processing_fee_minor AS credit,
        (o.charged_minor-o.vat_minor+10)/20 AS cut,
        MAX(CASE WHEN l.kind<>'sale' THEN l.occurred_at_ms END) AS reversed_at_ms,
        COUNT(CASE WHEN l.kind='sale' THEN 1 END) AS sales, COUNT(CASE WHEN l.kind<>'sale' THEN 1 END) AS reversals,
        COUNT(CASE WHEN l.provider=o.provider AND l.creator_id=o.creator_id AND l.publication_id=o.publication_id AND (
            (l.kind='sale' AND l.amount_minor=o.gross_minor AND l.currency=o.currency) OR
            (l.kind=o.void_reason AND l.amount_minor=-o.charged_minor AND l.currency=o.charged_currency)
        ) THEN 1 END) AS matched,
        EXISTS (SELECT 1 FROM card_events e WHERE e.order_id=o.order_id AND (
            (e.outcome IN ('review_required','processing') AND (e.kind='purchase' OR o.status<>'voided'))
            OR (e.kind='chargeback_opened' AND o.status<>'voided' AND NOT EXISTS (
                SELECT 1 FROM card_events w WHERE w.order_id=e.order_id AND w.provider=e.provider AND w.kind='chargeback_won'
                AND w.dispute_id=e.dispute_id AND w.currency=e.currency AND w.amount_minor=e.amount_minor
                AND w.occurred_at_ms>e.occurred_at_ms AND w.outcome='recorded'
            ))
        )) AS disputed
    FROM card_orders o LEFT JOIN card_ledger l ON l.order_id=o.order_id
    WHERE o.provider=? AND o.creator_id=? AND o.upload_request IS NULL AND o.status IN ('issued','void_pending','voided')
    GROUP BY o.order_id
), tickets AS (
    SELECT f.*, s.received_at_ms, credit-cut AS share,
        CASE
            WHEN f.provider_payment_id IS NULL OR sales<>1 OR matched<>sales+reversals
                OR f.charged_minor IS NULL OR f.charged_currency IS NULL OR reversals>1 THEN 'review'
            WHEN f.status='voided' THEN CASE WHEN reversals=1 AND NOT disputed THEN 'voided' ELSE 'review' END
            WHEN f.status='void_pending' OR reversals<>0 THEN 'held'
            WHEN f.cost_report_id IS NULL OR credit IS NULL THEN CASE WHEN disputed THEN 'held' ELSE 'unpriced' END
            WHEN credit<cut OR (f.currency=f.charged_currency AND f.charged_minor-f.vat_minor<>f.gross_minor) THEN 'review'
            WHEN disputed THEN 'held'
            WHEN s.order_id IS NULL THEN 'pending'
            WHEN s.currency=f.charged_currency AND s.provider_payment_id=f.provider_payment_id
                AND s.amount_minor=credit AND s.received_at_ms>=f.paid_at_ms THEN 'payable'
            ELSE 'review'
        END AS state
    FROM facts f LEFT JOIN card_settlements s ON s.order_id=f.order_id AND s.provider=?
)`;

type Ticket = {
    publication_id: string; status: string; charged_currency: string; charged_minor: number;
    vat_minor: number; processing_fee_minor: number; cut: number; share: number | null;
    state: 'review' | 'held' | 'unpriced' | 'pending' | 'payable' | 'voided';
    received_at_ms: number | null; paid: number;
};

function ticketEarnings(row: Ticket): CardEarnings {
    const { charged_currency: currency, charged_minor: gross, vat_minor: vat, processing_fee_minor: fee } = row;
    if (row.state === 'review' || row.state === 'held' || !cardCurrencies.includes(currency)) return 'review';
    if (row.state === 'voided') return [{ currency, gross, refunded: gross, vat: 0, fee: 0, commission: 0, share: 0 }];
    if (row.state === 'unpriced' || row.share === null) return 'pending';
    return [{ currency, gross, refunded: 0, vat, fee, commission: row.cut, share: row.share }];
}

/** One snapshot for the per-screening sales and the account's payments. */
export async function readCardEarnings(db: D1Database, provider: string, creator: string) {
    const { results } = await db.prepare(`${ticketAccruals}
        SELECT t.*, COALESCE(p.paid,0) AS paid FROM tickets t LEFT JOIN (
            SELECT currency, SUM(amount_minor) AS paid FROM creator_card_payments
            WHERE provider=? AND creator_id=? GROUP BY currency
        ) p ON p.currency=t.charged_currency
        ORDER BY t.charged_currency, t.publication_id, t.order_id LIMIT 10001`)
        .bind(provider, creator, provider, provider, creator).all<Ticket>();
    if (!results || results.length > 10000) throw new Error('report_unavailable');
    const items = new Map<string, CardScreening>();
    const incomplete = new Map<string, 'review' | 'pending'>();
    const accounts = new Map<string, CardBalance & { held: number; uncertain: boolean }>();
    for (const ticket of results) {
        const { publication_id: publication, charged_currency: currency, state, share, paid } = ticket;
        const item = items.get(publication) ?? { publication, cards: 0, cardVoids: 0, earnings: [] };
        item.cards++;
        if (ticket.status === 'voided') item.cardVoids++;
        const line = ticketEarnings(ticket);
        if (Array.isArray(line)) item.earnings = combineCardEarnings(item.earnings, line);
        else if (incomplete.get(publication) !== 'review') incomplete.set(publication, line);
        items.set(publication, item);
        if (!cardCurrencies.includes(currency)) continue;
        const account = accounts.get(currency) ?? { currency, pending: 0, payable: 0, paid, held: 0, offset: 0, review: false, uncertain: false };
        if (state === 'review' || state === 'held' || state === 'unpriced') account.review = true;
        if (ticket.received_at_ms !== null && (state === 'review' || state === 'unpriced')) account.uncertain = true;
        if (state === 'payable') account.payable += share!;
        if (state === 'pending') account.pending += share!;
        if (state === 'held' && share !== null && share > 0) {
            if (ticket.received_at_ms !== null) account.held += share;
            else account.pending += share;
        }
        accounts.set(currency, account);
    }
    // A missing cost or open dispute hides the screening total. Keep the verified subset
    // solely to reconcile the creator's balances across all screenings.
    for (const [publication, status] of incomplete) {
        const item = items.get(publication)!;
        if (!Array.isArray(item.earnings)) throw new Error('report_unavailable');
        if (item.earnings.length) item.verifiedCardEarnings = item.earnings;
        item.earnings = status;
    }
    const balances = Array.from(accounts.values(), ({ held, uncertain, ...account }) => {
        // Voided tickets already contribute zero. Subtract each receipt once across all screenings.
        const remaining = account.payable - account.paid;
        account.payable = Math.max(0, remaining);
        account.pending += Math.max(0, held + Math.min(0, remaining));
        account.offset = uncertain ? 0 : Math.max(0, -remaining - held);
        account.review ||= account.offset > 0;
        if (![account.paid, account.payable, account.pending, account.offset].every(Number.isSafeInteger)) throw new Error('report_unavailable');
        return account;
    });
    return { items: [...items.values()], balances };
}
