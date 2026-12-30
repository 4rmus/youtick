import { cardCurrencies } from '../../../protocol/youtick-market-v2/card-earnings';
import type { CreatorPayoutRow, PayoutAccount, PayoutHistory, PayoutOverview } from '../../../protocol/youtick-market-v2/payout-review';
import { readCardEarnings, ticketAccruals } from './card-earnings';
import { ACCOUNT_ID } from './env';

const reference = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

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

// Check payment coverage on the requested date and every later movement, including late receipts.
// A webhook arrival time cannot prove that the reversal happened after a transfer.
const availableBalance = `${ticketAccruals}, movements AS (
    SELECT received_at_ms AS at_ms, share AS delta FROM tickets WHERE charged_currency=?
        AND (state='payable' OR (state='voided' AND received_at_ms IS NOT NULL AND EXISTS (
            SELECT 1 FROM card_events e WHERE e.order_id=tickets.order_id AND e.provider_event_id LIKE 'report:%'
                AND e.kind IN ('refund','chargeback_lost') AND e.outcome IN ('applied','duplicate')
                AND e.amount_minor=tickets.charged_minor AND e.currency=tickets.charged_currency
                AND e.occurred_at_ms<=tickets.reversed_at_ms AND e.occurred_at_ms>?
                AND NOT EXISTS (SELECT 1 FROM card_events other WHERE other.order_id=e.order_id
                    AND other.kind IN ('refund','chargeback_lost') AND other.provider_event_id LIKE 'report:%'
                    AND other.amount_minor=e.amount_minor AND other.currency=e.currency
                    AND other.occurred_at_ms<>e.occurred_at_ms))))
    UNION ALL SELECT paid_at_ms, -amount_minor FROM creator_card_payments WHERE provider=? AND creator_id=? AND currency=?
    UNION ALL SELECT ?, 0
), balances AS (
    SELECT at_ms, SUM(delta) OVER (ORDER BY at_ms) AS available FROM movements
)`;

const openApproval = `a.cancelled_at_ms IS NULL AND NOT EXISTS (
    SELECT 1 FROM creator_card_payments p WHERE p.approval_id=a.approval_id)`;

const noOpenApproval = `NOT EXISTS (SELECT 1 FROM creator_payout_approvals a WHERE a.provider=? AND a.creator_id=?
    AND a.currency=? AND ${openApproval})`;
const noPendingRequest = `NOT EXISTS (SELECT 1 FROM creator_payout_requests r
    WHERE r.provider=? AND r.creator_id=? AND r.currency=? AND r.declined_at_ms IS NULL
    AND NOT EXISTS (SELECT 1 FROM creator_payout_approvals a WHERE a.approval_id=r.request_id))`;

// A request never changes a balance. Check the full settled amount and both queues in the same write.
export async function requestPayout(db: D1Database, provider: string, body: Record<string, unknown>, now: number, beneficiary: string) {
    const { creator, currency, amount } = payment(body, now, now);
    const id = body.request_id;
    if (!opaque(id) || !opaque(beneficiary) || Object.keys(body).length !== 4) throw new Error('invalid_request');
    const result = await db.prepare(`${availableBalance}
        INSERT OR IGNORE INTO creator_payout_requests
            (request_id, provider, creator_id, currency, amount_minor, beneficiary_ref, requested_at_ms)
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM creator_payout_approvals WHERE approval_id=?)
        AND ${noPendingRequest} AND ${noOpenApproval}
        AND (SELECT COUNT(*) FROM tickets)<=10000 AND ? = (SELECT MIN(available) FROM balances WHERE at_ms>=?)`)
        .bind(provider, creator, provider, currency, null, provider, creator, currency, now,
            id, provider, creator, currency, amount, beneficiary, now, id,
            provider, creator, currency, provider, creator, currency, amount, now).run();
    if (result.meta.changes) return 'applied';
    if (await db.prepare(`SELECT 1 FROM creator_payout_requests WHERE request_id=? AND provider=? AND creator_id=?
        AND currency=? AND amount_minor=? AND beneficiary_ref=?`).bind(id, provider, creator, currency, amount, beneficiary).first()) {
        return 'duplicate';
    }
    throw new Error('approval_mismatch');
}

export async function declinePayoutRequest(db: D1Database, provider: string, body: Record<string, unknown>, now: number, reviewer: string) {
    const id = body.request_id;
    if (!opaque(id) || body.not_sent !== true || Object.keys(body).length !== 2) throw new Error('invalid_request');
    const result = await db.prepare(`UPDATE creator_payout_requests SET declined_at_ms=?, declined_by=?
        WHERE request_id=? AND provider=? AND requested_at_ms<=? AND declined_at_ms IS NULL
            AND NOT EXISTS (SELECT 1 FROM creator_payout_approvals WHERE approval_id=?)`)
        .bind(now, reviewer, id, provider, now, id).run();
    if (result.meta.changes) return 'applied';
    if (await db.prepare(`SELECT 1 FROM creator_payout_requests WHERE request_id=? AND provider=? AND declined_by=?
        AND declined_at_ms IS NOT NULL`).bind(id, provider, reviewer).first()) return 'duplicate';
    throw new Error('approval_mismatch');
}

// Only this entry point accepts an artist request. The current beneficiary comes from the server.
export async function approveRequestedPayout(db: D1Database, provider: string, body: Record<string, unknown>,
    now: number, reviewer: string, beneficiary: string) {
    if (!opaque(beneficiary) || !opaque(body.approval_id) || !opaque(body.beneficiary_ref)) throw new Error('invalid_request');
    if (body.beneficiary_ref !== beneficiary) throw new Error('approval_mismatch');
    return insertApproval(db, provider, body, now, reviewer, beneficiary);
}

// Preserve the legacy ledger helper without allowing it to consume a new request.
export async function approvePayout(db: D1Database, provider: string, body: Record<string, unknown>, now: number, reviewer: string) {
    return insertApproval(db, provider, body, now, reviewer, null);
}

async function insertApproval(db: D1Database, provider: string, body: Record<string, unknown>, now: number,
    reviewer: string, beneficiary: string | null) {
    const { creator, currency, amount } = payment(body, now, now);
    const id = body.approval_id;
    if (!reference(id) || body.confirmed !== true || Object.keys(body).length !== (beneficiary ? 6 : 5)) throw new Error('invalid_request');
    const match = beneficiary
        ? `EXISTS (SELECT 1 FROM creator_payout_requests WHERE request_id=? AND provider=? AND creator_id=?
            AND currency=? AND amount_minor=? AND beneficiary_ref=? AND requested_at_ms<=? AND declined_at_ms IS NULL)`
        : 'NOT EXISTS (SELECT 1 FROM creator_payout_requests WHERE request_id=?)';
    const args = beneficiary ? [id, provider, creator, currency, amount, beneficiary, now] : [id];
    const result = await db.prepare(`${availableBalance}
        INSERT OR IGNORE INTO creator_payout_approvals
            (approval_id, provider, creator_id, currency, amount_minor, approved_by, approved_at_ms)
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE ${match} AND ${noOpenApproval} ${beneficiary ? '' : 'AND ' + noPendingRequest}
        AND (SELECT COUNT(*) FROM tickets)<=10000 AND ? <= (SELECT MIN(available) FROM balances WHERE at_ms>=?)`)
        .bind(provider, creator, provider, currency, null, provider, creator, currency, now,
            id, provider, creator, currency, amount, reviewer, now, ...args,
            provider, creator, currency, ...(beneficiary ? [] : [provider, creator, currency]), amount, now).run();
    if (result.meta.changes) return 'applied';
    if (await db.prepare(`SELECT 1 FROM creator_payout_approvals WHERE approval_id=? AND provider=? AND creator_id=?
        AND currency=? AND amount_minor=? AND approved_by=? AND ${match}`)
        .bind(id, provider, creator, currency, amount, reviewer, ...args).first()) return 'duplicate';
    throw new Error('approval_mismatch');
}

export async function cancelApproval(db: D1Database, provider: string, body: Record<string, unknown>, now: number, reviewer: string) {
    const id = body.approval_id;
    if (!reference(id) || body.not_sent !== true || Object.keys(body).length !== 2) throw new Error('invalid_request');
    const result = await db.prepare(`UPDATE creator_payout_approvals AS a SET cancelled_at_ms=?
        WHERE approval_id=? AND provider=? AND approved_by=? AND ${openApproval}`).bind(now, id, provider, reviewer).run();
    if (result.meta.changes) return 'applied';
    if (await db.prepare(`SELECT 1 FROM creator_payout_approvals WHERE approval_id=? AND provider=? AND approved_by=?
        AND cancelled_at_ms IS NOT NULL`).bind(id, provider, reviewer).first()) return 'duplicate';
    throw new Error('approval_mismatch');
}

// Record an already confirmed transfer. Recheck evidence in the same statement that consumes the approval.
export async function recordPayout(db: D1Database, provider: string, body: Record<string, unknown>, now: number, reviewer?: string) {
    const { creator, currency, amount, timestamp } = payment(body, body.paid_at_ms, now);
    const ref = body.receipt_ref;
    const id = body.approval_id;
    if (!reference(ref) || body.confirmed !== true) throw new Error('invalid_request');
    // A legacy server token can reconcile its original receipt but cannot bypass the reviewer.
    if (!reviewer) {
        if (Object.keys(body).length !== 6) throw new Error('invalid_request');
        if (await db.prepare(`SELECT 1 FROM creator_card_payments WHERE approval_id IS NULL AND receipt_ref=? AND provider=?
            AND creator_id=? AND currency=? AND amount_minor=? AND paid_at_ms=?`)
            .bind(ref, provider, creator, currency, amount, timestamp).first()) return 'duplicate';
        throw new Error('payout_mismatch');
    }
    if (Object.keys(body).length !== 7 || !reference(id)) throw new Error('invalid_request');
    // Inserting a late receipt must leave enough credit for every later receipt as well.
    const saved = await db.prepare(`${availableBalance}
        INSERT OR IGNORE INTO creator_card_payments
            (receipt_ref, provider, creator_id, currency, amount_minor, paid_at_ms, recorded_at_ms, approval_id)
        SELECT ?, provider, creator_id, currency, amount_minor, ?, ?, approval_id FROM creator_payout_approvals a
        WHERE approval_id=? AND provider=? AND creator_id=? AND currency=? AND amount_minor=? AND approved_by=?
            AND approved_at_ms<=? AND ${openApproval}
            AND (SELECT COUNT(*) FROM tickets)<=10000 AND amount_minor <= (SELECT MIN(available) FROM balances WHERE at_ms>=?)`)
        .bind(provider, creator, provider, currency, timestamp, provider, creator, currency, timestamp,
            ref, timestamp, now, id, provider, creator, currency, amount, reviewer, timestamp, timestamp).run();
    if (saved.meta.changes) return 'applied';
    if (await db.prepare(`SELECT 1 FROM creator_card_payments WHERE receipt_ref=? AND provider=? AND creator_id=?
        AND currency=? AND amount_minor=? AND paid_at_ms=? AND approval_id=?
        AND EXISTS (SELECT 1 FROM creator_payout_approvals WHERE approval_id=? AND approved_by=?)`)
        .bind(ref, provider, creator, currency, amount, timestamp, id, id, reviewer).first()) return 'duplicate';
    throw new Error('payout_mismatch');
}

type Instruction = Omit<NonNullable<CreatorPayoutRow['request']>, 'request_id'> & {
    currency: string; request_id: string | null; beneficiary_ref: string | null; approval_id: string | null; approved_at_ms: number | null;
};

// Read a request and its decision together, even if a receipt arrives mid-refresh.
// An older unclosed approval still blocks another transfer. It has no artist request ID.
async function instructions(db: D1Database, provider: string, creator: string) {
    return (await db.prepare(`SELECT a.currency, NULL AS request_id, a.amount_minor, a.approved_at_ms AS requested_at_ms,
            NULL AS beneficiary_ref, a.approval_id, a.approved_at_ms, 'approved' AS status
        FROM creator_payout_approvals a WHERE a.provider=? AND a.creator_id=? AND ${openApproval}
            AND NOT EXISTS (SELECT 1 FROM creator_payout_requests r WHERE r.request_id=a.approval_id)
        UNION ALL
        SELECT r.currency, r.request_id, r.amount_minor, r.requested_at_ms, r.beneficiary_ref, a.approval_id, a.approved_at_ms,
            CASE WHEN r.declined_at_ms IS NOT NULL THEN 'declined'
                 WHEN p.approval_id IS NOT NULL THEN 'paid'
                 WHEN a.cancelled_at_ms IS NOT NULL THEN 'cancelled'
                 WHEN a.approval_id IS NOT NULL THEN 'approved' ELSE 'requested' END AS status
        FROM creator_payout_requests r LEFT JOIN creator_payout_approvals a ON a.approval_id=r.request_id
            LEFT JOIN creator_card_payments p ON p.approval_id=a.approval_id
        WHERE r.sequence IN (SELECT MAX(sequence) FROM creator_payout_requests WHERE provider=? AND creator_id=? GROUP BY currency)
        ORDER BY request_id`).bind(provider, creator, provider, creator).all<Instruction>()).results;
}

export async function creatorPayouts(db: D1Database, provider: string, creator: string, beneficiary: string | null): Promise<CreatorPayoutRow[]> {
    if (typeof creator !== 'string' || !/^[a-f0-9]{64}$/.test(creator) || (beneficiary !== null && !opaque(beneficiary))) throw new Error('invalid_request');
    const { balances } = await readCardEarnings(db, provider, creator);
    const latest = await instructions(db, provider, creator);
    return balances.map(row => {
        const entry = latest.find(item => item.currency === row.currency);
        if (!entry) return row;
        const { request_id, amount_minor, requested_at_ms, status } = entry;
        return { ...row, request: { ...(request_id ? { request_id } : {}), amount_minor, requested_at_ms, status } };
    });
}

export async function payoutOverview(db: D1Database, provider: string, after: string, historyPage = 0): Promise<PayoutOverview> {
    if ((after && !ACCOUNT_ID.test(after)) || !Number.isSafeInteger(historyPage) || historyPage < 0 || historyPage > 1000000) {
        throw new Error('invalid_request');
    }
    const creators = (await db.prepare(`SELECT creator_id, COUNT(*) AS tickets FROM card_orders WHERE provider=? AND upload_request IS NULL
        AND status IN ('issued','void_pending','voided') AND creator_id>? GROUP BY creator_id ORDER BY creator_id LIMIT 11`)
        .bind(provider, after).all<{ creator_id: string; tickets: number }>()).results;
    const accounts: PayoutAccount[] = [];
    const unavailable: string[] = [];
    for (const { creator_id: creator, tickets } of creators.slice(0, 10)) {
        const balances = tickets <= 10000 && /^[a-f0-9]{64}$/.test(creator)
            ? (await readCardEarnings(db, provider, creator)).balances : [];
        if (!balances.length) {
            unavailable.push(creator);
            continue;
        }
        const current = await instructions(db, provider, creator);
        for (const row of balances) {
            const account: PayoutAccount = { creator, ...row };
            const entry = current.find(item => item.currency === row.currency);
            if (entry && (entry.status === 'requested' || entry.status === 'approved')) {
                const { request_id, amount_minor, requested_at_ms, beneficiary_ref, approval_id, approved_at_ms } = entry;
                if (request_id && beneficiary_ref) account.request = { request_id, amount_minor, requested_at_ms, beneficiary_ref };
                if (approval_id && approved_at_ms !== null) account.approval = { approval_id, amount_minor, approved_at_ms };
            }
            accounts.push(account);
        }
    }
    const history = (await db.prepare(`SELECT p.creator_id AS creator, p.currency, p.amount_minor, p.approval_id, a.approved_at_ms,
            NULL AS cancelled_at_ms, p.receipt_ref, p.paid_at_ms, p.recorded_at_ms AS recorded FROM creator_card_payments p
            LEFT JOIN creator_payout_approvals a ON a.approval_id=p.approval_id WHERE p.provider=?
        UNION ALL SELECT creator_id, currency, amount_minor, approval_id, approved_at_ms, cancelled_at_ms, NULL, NULL, cancelled_at_ms
            FROM creator_payout_approvals WHERE provider=? AND cancelled_at_ms IS NOT NULL
        ORDER BY recorded DESC, receipt_ref, approval_id LIMIT 21 OFFSET ?`).bind(provider, provider, historyPage * 20).all<PayoutHistory>()).results;
    return { accounts, unavailable, next: creators.length > 10 ? creators[9].creator_id : null, history: history.slice(0, 20), moreHistory: history.length > 20 };
}
