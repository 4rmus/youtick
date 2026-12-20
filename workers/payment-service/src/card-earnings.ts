import { cardCurrencies, combineCardEarnings, type CardEarnings, type CardScreening } from '../../../protocol/youtick-market-v2/card-earnings';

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

type Ticket = {
    publication_id: string; status: string; gross_minor: number; currency: string;
    charged_currency: string | null; charged_minor: number | null; vat_minor: number | null; processing_fee_minor: number | null;
    sales: number; reversals: number; matched: number; review: number;
};

function ticketEarnings(row: Ticket): CardEarnings {
    const { charged_currency: currency, charged_minor: gross, vat_minor: vat, processing_fee_minor: fee } = row;
    const voided = row.status === 'voided';
    if (row.review || row.sales !== 1 || row.reversals !== Number(voided) || row.matched !== 1 + Number(voided)
        || row.status === 'void_pending' || !gross || !currency || !cardCurrencies.includes(currency)) return 'review';
    if (voided) return [{ currency, gross, refunded: gross, vat: 0, fee: 0, commission: 0, share: 0 }];
    if (vat === null || fee === null) return 'pending';
    const net = gross - vat;
    if (currency === row.currency && net !== row.gross_minor) return 'review';
    const cut = commission(net);
    return [{ currency, gross, refunded: 0, vat, fee, commission: cut, share: net - cut - fee }];
}

/** One row per ticket. Never sum raw deliveries or expose order/payment IDs to Studio. */
export async function readCardEarnings(db: D1Database, provider: string, creator: string) {
    const { results } = await db.prepare(`SELECT o.publication_id, o.status, o.gross_minor, o.currency,
        o.charged_currency, o.charged_minor, o.vat_minor, o.processing_fee_minor,
        COUNT(CASE WHEN l.kind='sale' THEN 1 END) AS sales, COUNT(CASE WHEN l.kind<>'sale' THEN 1 END) AS reversals,
        COUNT(CASE WHEN l.provider=o.provider AND l.creator_id=o.creator_id AND l.publication_id=o.publication_id AND (
            (l.kind='sale' AND l.amount_minor=o.gross_minor AND l.currency=o.currency) OR
            (l.kind=o.void_reason AND l.amount_minor=-o.charged_minor AND l.currency=o.charged_currency)
        ) THEN 1 END) AS matched,
        (o.provider_payment_id IS NULL OR EXISTS (SELECT 1 FROM card_events e WHERE e.order_id=o.order_id AND (
            (e.outcome='review_required' AND (e.kind='purchase' OR o.status<>'voided'))
            -- No case ID in the legacy report. A later win may concern a different dispute.
            OR (e.kind='chargeback_opened' AND o.status<>'voided')
        ))) AS review
        FROM card_orders o LEFT JOIN card_ledger l ON l.order_id=o.order_id
        WHERE o.provider=? AND o.creator_id=? AND o.upload_request IS NULL AND o.status IN ('issued','void_pending','voided')
        GROUP BY o.order_id ORDER BY o.publication_id, o.order_id LIMIT 10001`).bind(provider, creator).all<Ticket>();
    if (!results || results.length > 10000) throw new Error('report_unavailable');
    const items = new Map<string, CardScreening>();
    for (const ticket of results) {
        const publication = ticket.publication_id;
        const item = items.get(publication) ?? { publication, cards: 0, cardVoids: 0, earnings: [] };
        item.cards++;
        if (ticket.status === 'voided') item.cardVoids++;
        item.earnings = combineCardEarnings(item.earnings, ticketEarnings(ticket));
        items.set(publication, item);
    }
    return [...items.values()];
}
