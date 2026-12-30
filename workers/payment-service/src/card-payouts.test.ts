import { describe, it, expect } from 'vitest';
import { validCardBalances } from '../../../protocol/youtick-market-v2/card-earnings';
import { sqliteD1 } from './test-support/sqlite-d1.mjs';
import { readCardEarnings, recordCardCosts } from './card-earnings';
import { applyCardEvent } from './card-events';
import {
    approvePayout, approveRequestedPayout, cancelApproval, creatorPayouts, declinePayoutRequest, payoutOverview,
    recordSettlement, recordPayout, requestPayout,
} from './card-payouts';

const creator = 'a'.repeat(64);
const provider = 'cleeng';
const reviewer = 'd'.repeat(64);
const now = 1_791_000_000_000;
const payout = { creator, currency: 'USD', amount_minor: 450, receipt_ref: 'bank-1', paid_at_ms: now, confirmed: true };

function setup() {
    const db = sqliteD1();
    async function sale(n: number, currency = 'USD', fee = 25, account = creator, film = 'film-' + n) {
        const order = n.toString(16).padStart(32, '0');
        await db.prepare(`INSERT INTO card_orders (order_id,provider,provider_order_id,provider_payment_id,payment_reference_hmac,
            publication_id,creator_id,ticket_id,ticket_public_key,gross_minor,currency,status,created_at_ms,updated_at_ms)
            VALUES (?,?,?,?,?,?,?,?,?,500,'USD','created',?,?)`)
            .bind(order, provider, 'offer-' + n, String(n), order.repeat(2), film, account,
                order.repeat(2), 'synthetic', now - 100, now - 100).run();
        await applyCardEvent(db, provider, { providerOrderId: 'offer-' + n, providerPaymentId: String(n),
            providerEventId: 'sale-' + n, kind: 'purchase', amountMinor: 500, currency: 'USD',
            charge: { gross: 600, vat: 100, currency }, occurredAtMs: now - 50 }, now);
        await db.prepare("UPDATE card_orders SET status='issued' WHERE order_id=?").bind(order).run();
        const ids = { provider_order_id: 'offer-' + n, provider_payment_id: String(n), currency };
        await recordCardCosts(db, provider, { ...ids, report_id: 'cost-' + n, gross_minor: 600, vat_minor: 100, fee_minor: fee });
        return { ...ids, creator: account, settlement_ref: 'settlement-line-' + n, received_at_ms: now - 10, amount_minor: 500 - fee };
    }
    const balances = async () => (await readCardEarnings(db, provider, creator)).balances;
    const settle = (line: Record<string, unknown>) => recordSettlement(db, provider, line, now);
    const pay = async (changes: Record<string, unknown> = {}) => {
        const entry = { ...payout, ...changes };
        const approval_id = entry.receipt_ref.padEnd(32, '0');
        await approvePayout(db, provider, { creator, currency: 'USD', amount_minor: entry.amount_minor, approval_id, confirmed: true },
            entry.paid_at_ms, reviewer);
        return recordPayout(db, provider, { ...entry, approval_id }, now, reviewer);
    };
    return { db, sale, balances, settle, pay };
}

async function exceedReportLimit(db: D1Database, artist: string) {
    await db.prepare(`WITH RECURSIVE numbers(n) AS (VALUES(3) UNION ALL SELECT n+1 FROM numbers WHERE n<=10002)
        INSERT INTO card_orders (order_id,provider,provider_order_id,payment_reference_hmac,publication_id,
            creator_id,ticket_id,ticket_public_key,gross_minor,currency,status,created_at_ms,updated_at_ms)
        SELECT printf('%032x',n), 'cleeng', 'offer-'||n, printf('%064x',n), 'film', ?, printf('%064x',n),
            'synthetic', 500, 'USD', 'issued', 1, 1 FROM numbers`).bind(artist).run();
}

describe('artist payout requests', () => {
    const beneficiary = '5'.repeat(32);
    const request_id = '8'.repeat(32);
    const request = { creator, currency: 'USD', amount_minor: 450, request_id };
    const approval = { creator, currency: 'USD', amount_minor: 450, approval_id: request_id, confirmed: true };
    const approve = { ...approval, beneficiary_ref: beneficiary };
    const decline = { request_id, not_sent: true };
    const receipt = { ...payout, approval_id: request_id };

    it('only accepts the full verified balance of the matching account and currency once', async () => {
        const { db, sale, settle } = setup();
        const submit = (changes = {}, ref = beneficiary) => requestPayout(db, provider, { ...request, ...changes }, now, ref);
        const credit = await sale(1);
        await expect(submit()).rejects.toThrow('approval_mismatch');
        await settle(credit);
        for (const fields of [{ amount_minor: 0 }, { amount_minor: 449 }, { amount_minor: 451 }, { amount_minor: 1.1 },
            { amount_minor: 2 ** 54 }, { creator: 'b'.repeat(64) }, { currency: 'EUR' }, { currency: 'XXX' },
            { request_id: 'invalid' }, { beneficiary_ref: beneficiary }, { recipient: 'unexpected' }]) {
            await expect(submit(fields)).rejects.toThrow();
        }
        await expect(submit({}, '')).rejects.toThrow('invalid_request');
        const competing = await Promise.allSettled([submit(), submit({ request_id: '9'.repeat(32) })]);
        expect(competing.filter(item => item.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: 'applied' }]);
        const [row] = await creatorPayouts(db, provider, creator, null);
        const winner = row.request!.request_id!;
        expect(await submit({ request_id: winner })).toBe('duplicate');
        await expect(submit({ request_id: winner }, '6'.repeat(32))).rejects.toThrow('approval_mismatch');
        expect(row).toMatchObject({ payable: 450, paid: 0 });
        expect(row.request).toEqual({ request_id: winner, amount_minor: 450, requested_at_ms: now, status: 'requested' });
        expect(await creatorPayouts(db, provider, 'b'.repeat(64), beneficiary)).toEqual([]);
        await settle(await sale(2, 'EUR'));
        await expect(submit({ request_id: winner, currency: 'EUR' })).rejects.toThrow('approval_mismatch');
        expect(await submit({ request_id: 'a'.repeat(32), currency: 'EUR' })).toBe('applied');
    });

    it('pins the exact request to the verified beneficiary and preserves private receipt history', async () => {
        const { db, sale, settle } = setup();
        await settle(await sale(1));
        const review = (changes = {}, ref = beneficiary) => approveRequestedPayout(db, provider, { ...approve, ...changes }, now, reviewer, ref);
        await expect(review()).rejects.toThrow('approval_mismatch');
        expect(await requestPayout(db, provider, request, now, beneficiary)).toBe('applied');
        const other = 'c'.repeat(32);
        await expect(review({}, other)).rejects.toThrow();
        await expect(review({ beneficiary_ref: other }, other)).rejects.toThrow();
        for (const fields of [{ approval_id: other }, { amount_minor: 1 }, { confirmed: false }, { beneficiary_ref: other },
            { creator: 'b'.repeat(64) }, { currency: 'EUR' }, { extra: true }]) {
            await expect(review(fields)).rejects.toThrow();
        }
        await expect(approvePayout(db, provider, approval, now, reviewer)).rejects.toThrow('approval_mismatch');
        await expect(approvePayout(db, provider, { ...approval, approval_id: other }, now, reviewer)).rejects.toThrow('approval_mismatch');
        expect((await payoutOverview(db, provider, '')).accounts[0].request).toEqual({
            request_id, requested_at_ms: now, amount_minor: 450, beneficiary_ref: beneficiary,
        });
        expect(await Promise.all([review(), review()])).toEqual(['applied', 'duplicate']);
        await expect(review({ beneficiary_ref: other }, other)).rejects.toThrow('approval_mismatch');
        await expect(declinePayoutRequest(db, provider, decline, now, reviewer)).rejects.toThrow('approval_mismatch');
        const snapshot = async () => (await creatorPayouts(db, provider, creator, beneficiary))[0];
        expect(await snapshot()).toMatchObject({ payable: 450, paid: 0, request: { status: 'approved' } });
        expect((await payoutOverview(db, provider, '')).accounts).toMatchObject([
            { approval: { approval_id: request_id }, request: { request_id, beneficiary_ref: beneficiary } },
        ]);
        expect(await recordPayout(db, provider, receipt, now, reviewer)).toBe('applied');
        expect(await recordPayout(db, provider, receipt, now, reviewer)).toBe('duplicate');
        await expect(recordPayout(db, provider, { ...receipt, receipt_ref: 'different' }, now, reviewer)).rejects.toThrow();
        const paid = await snapshot();
        expect(paid).toMatchObject({ payable: 0, paid: 450 });
        expect(paid.request).toEqual({ request_id, amount_minor: 450, requested_at_ms: now, status: 'paid' });
        expect((await payoutOverview(db, provider, '')).accounts[0].request).toBeUndefined();
        await settle(await sale(2));
        expect(await requestPayout(db, provider, request, now, beneficiary)).toBe('duplicate');
        expect((await snapshot()).request?.status).toBe('paid');
        expect(await requestPayout(db, provider, { ...request, request_id: other }, now, beneficiary)).toBe('applied');
        expect((await snapshot()).request).toMatchObject({ request_id: other, status: 'requested' });
    });

    it('blocks requests during a legacy approval and permits a fresh request after cancellation or decline', async () => {
        const { db, sale, settle } = setup();
        await settle(await sale(1));
        await approvePayout(db, provider, { ...approval, approval_id: 'legacy-ref' }, now, reviewer);
        const snapshot = async () => (await creatorPayouts(db, provider, creator, null))[0].request;
        expect(await snapshot()).toEqual({ amount_minor: 450, requested_at_ms: now, status: 'approved' });
        await expect(requestPayout(db, provider, request, now, beneficiary)).rejects.toThrow('approval_mismatch');
        await cancelApproval(db, provider, { approval_id: 'legacy-ref', not_sent: true }, now, reviewer);
        await requestPayout(db, provider, request, now, beneficiary);
        await expect(declinePayoutRequest(db, provider, { ...decline, not_sent: false }, now, reviewer)).rejects.toThrow();
        expect(await declinePayoutRequest(db, provider, decline, now, reviewer)).toBe('applied');
        expect(await declinePayoutRequest(db, provider, decline, now, reviewer)).toBe('duplicate');
        expect((await snapshot())?.status).toBe('declined');
        await expect(approveRequestedPayout(db, provider, approve, now, reviewer, beneficiary)).rejects.toThrow();
        const id = '1'.repeat(32);
        await requestPayout(db, provider, { ...request, request_id: id }, now, beneficiary);
        await approveRequestedPayout(db, provider, { ...approve, approval_id: id }, now, reviewer, beneficiary);
        await cancelApproval(db, provider, { approval_id: id, not_sent: true }, now, reviewer);
        expect(await snapshot()).toMatchObject({ request_id: id, status: 'cancelled' });
        await expect(recordPayout(db, provider, { ...receipt, approval_id: id }, now, reviewer)).rejects.toThrow();
        expect(await requestPayout(db, provider, { ...request, request_id: '2'.repeat(32) }, now, beneficiary)).toBe('applied');
    });

    it('serializes competing approvals and declines', async () => {
        const { db, sale, settle } = setup();
        await settle(await sale(1));
        await requestPayout(db, provider, request, now, beneficiary);
        const race = await Promise.allSettled([
            declinePayoutRequest(db, provider, decline, now, reviewer),
            approveRequestedPayout(db, provider, approve, now, reviewer, beneficiary),
        ]);
        expect(race.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    });

    it('does not issue or approve instructions once the account exceeds the reporting limit', async () => {
        const { db, sale, settle } = setup();
        await settle(await sale(1));
        await settle(await sale(2, 'EUR'));
        await requestPayout(db, provider, request, now, beneficiary);
        await exceedReportLimit(db, creator);
        await expect(creatorPayouts(db, provider, creator, beneficiary)).rejects.toThrow('report_unavailable');
        await expect(requestPayout(db, provider, { ...request, request_id: '1'.repeat(32), currency: 'EUR' }, now, beneficiary))
            .rejects.toThrow('approval_mismatch');
        await expect(approveRequestedPayout(db, provider, approve, now, reviewer, beneficiary)).rejects.toThrow('approval_mismatch');
    });

    it.each([true, false])('checks a reversal again at approval and receipt time (approved=%s)', async approved => {
        const { db, sale, settle } = setup();
        await settle(await sale(1));
        await requestPayout(db, provider, request, now, beneficiary);
        const review = () => approveRequestedPayout(db, provider, approve, now, reviewer, beneficiary);
        if (approved) await review();
        await applyCardEvent(db, provider, { providerOrderId: 'offer-1', providerPaymentId: '1', providerEventId: 'report:lost',
            kind: 'chargeback_lost', amountMinor: 600, currency: 'USD', occurredAtMs: now }, now);
        if (!approved) await expect(review()).rejects.toThrow('approval_mismatch');
        await expect(recordPayout(db, provider, receipt, now, reviewer)).rejects.toThrow('payout_mismatch');
        expect(await creatorPayouts(db, provider, creator, null)).toMatchObject([{ paid: 0, payable: 0, review: true }]);
    });
});

describe('creator card balances', () => {
    const approval = { creator, amount_minor: 300, currency: 'USD', approval_id: 'a'.repeat(32), confirmed: true };
    const receipt = { ...payout, ...approval };

    it('isolates an oversized account without hiding other balances or receipt history', async () => {
        const { db, sale, settle, pay } = setup();
        await settle(await sale(1));
        await pay({ amount_minor: 150 });
        const large = 'b'.repeat(64);
        await exceedReportLimit(db, large);
        expect(await payoutOverview(db, provider, '')).toMatchObject({
            accounts: [{ creator, payable: 300 }], unavailable: [large], history: [{ receipt_ref: 'bank-1' }],
        });
    });

    it('can page past named accounts without enabling payments for them', async () => {
        const { db, sale, settle } = setup();
        for (let i = 1; i <= 10; i++) await sale(i, 'USD', 25, 'artist-' + i + '.testnet');
        const next = 'f'.repeat(64);
        await settle(await sale(11, 'USD', 25, next));
        const first = await payoutOverview(db, provider, '');
        expect(first.next).toBe('artist-9.testnet');
        expect((await payoutOverview(db, provider, first.next!)).accounts).toMatchObject([{ creator: next, payable: 450 }]);
        expect(first.accounts).toHaveLength(0);
        await expect(approvePayout(db, provider, { ...approval, creator: first.next }, now, reviewer)).rejects.toThrow('invalid_request');
    });

    it('reserves a report ID for exactly one order, including concurrent imports and retries', async () => {
        const { db, sale, settle } = setup();
        await settle(await sale(1));
        await settle(await sale(2));
        const submit = (id: number) => applyCardEvent(db, provider, { providerOrderId: 'offer-' + id,
            providerPaymentId: String(id), kind: 'refund', providerEventId: 'report:batch',
            currency: 'USD', amountMinor: 600, occurredAtMs: now }, now);
        const results = await Promise.allSettled([submit(1), submit(2)]);
        expect(results.filter(r => r.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: 'applied' }]);
        const winner = results[0].status === 'fulfilled' ? 1 : 2;
        expect(await submit(winner)).toBe('duplicate');
        await expect(submit(3 - winner)).rejects.toThrow('report_conflict');
        expect((await db.prepare("SELECT provider_payment_id FROM card_orders WHERE status='void_pending'").all()).results)
            .toEqual([{ provider_payment_id: String(winner) }]);
    });

    it('holds an interrupted refund and lets only the original line finish it', async () => {
        const { db, sale, settle, balances } = setup();
        await settle(await sale(1));
        const event = { providerOrderId: 'offer-1', providerPaymentId: '1', kind: 'refund' as const,
            providerEventId: 'report:interrupted', currency: 'USD', amountMinor: 600, occurredAtMs: now };
        await db.prepare(`CREATE TRIGGER offline BEFORE INSERT ON card_ledger BEGIN SELECT RAISE(ABORT,'offline'); END`).run();
        await expect(applyCardEvent(db, provider, event, now)).rejects.toThrow('offline');
        await db.prepare('DROP TRIGGER offline').run();
        expect(await balances()).toMatchObject([{ payable: 0, pending: 450, review: true }]);
        await expect(applyCardEvent(db, provider, { ...event, occurredAtMs: now - 1 }, now)).rejects.toThrow('report_conflict');
        expect(await applyCardEvent(db, provider, event, now + 1)).toBe('applied');
        expect(await applyCardEvent(db, provider, event, now + 2)).toBe('duplicate');
        expect(await db.prepare("SELECT outcome FROM card_events WHERE kind='refund'").first()).toEqual({ outcome: 'applied' });
    });

    it('keeps verified balances when a screening also has an unpriced or disputed ticket', async () => {
        const { db, sale, settle, pay } = setup();
        await settle(await sale(1));
        await settle(await sale(2, 'EUR', 25, creator, 'film-1'));
        await pay({ amount_minor: 150 });
        const third = await sale(3, 'USD', 25, creator, 'film-1');
        await db.prepare("UPDATE card_orders SET cost_report_id=NULL, processing_fee_minor=NULL WHERE provider_payment_id='3'").run();
        const check = async (status: string, pending: number) => {
            const { items, balances } = await readCardEarnings(db, provider, creator);
            expect(items).toMatchObject([{ cards: 3, earnings: status }]);
            expect(balances).toEqual([
                { currency: 'EUR', payable: 450, paid: 0, pending: 0, offset: 0, review: false },
                { currency: 'USD', payable: 300, paid: 150, pending, offset: 0, review: true },
            ]);
            const works = items.map(item => ({ ...item, cardEarnings: item.earnings }));
            expect(validCardBalances(balances, works)).toBe(true);
            expect(validCardBalances([balances[0], { ...balances[1], payable: 301 }], works)).toBe(false);
        };
        await check('pending', 0);
        await recordCardCosts(db, provider, { report_id: 'cost-3', provider_order_id: 'offer-3', provider_payment_id: '3',
            currency: 'USD', gross_minor: 600, vat_minor: 100, fee_minor: 25 });
        await settle(third);
        await applyCardEvent(db, provider, { providerOrderId: 'offer-3', providerPaymentId: '3', providerEventId: 'report:open',
            kind: 'chargeback_opened', disputeId: 'case', amountMinor: 600, currency: 'USD', occurredAtMs: now }, now);
        await check('review', 450);
    });

    it('requires one matching, current approval before a receipt can consume it', async () => {
        const { db, sale, settle, balances } = setup();
        await settle(await sale(1));
        const approve = (changes = {}) => approvePayout(db, provider, { ...approval, ...changes }, now, reviewer);
        const record = (changes = {}) => recordPayout(db, provider, { ...receipt, ...changes }, now + 1, reviewer);
        await expect(record()).rejects.toThrow();
        await expect(approve({ amount_minor: 451 })).rejects.toThrow();
        await expect(approve({ confirmed: false })).rejects.toThrow();
        expect(await approve()).toBe('applied');
        expect(await approve()).toBe('duplicate');
        await expect(approve({ amount_minor: 100 })).rejects.toThrow();
        await expect(approve({ approval_id: 'b'.repeat(32), amount_minor: 100 })).rejects.toThrow();
        expect(await balances()).toMatchObject([{ payable: 450, paid: 0 }]);
        for (const change of [{ paid_at_ms: now - 1 }, { amount_minor: 301 }, { currency: 'EUR' }, { creator: 'f'.repeat(64) }]) {
            await expect(record(change)).rejects.toThrow();
        }
        await expect(recordPayout(db, provider, receipt, now, 'e'.repeat(64))).rejects.toThrow();
        expect(await record()).toBe('applied');
        expect(await record()).toBe('duplicate');
        await expect(record({ receipt_ref: 'another' })).rejects.toThrow();
        await expect(cancelApproval(db, provider, { approval_id: approval.approval_id, not_sent: true }, now, reviewer)).rejects.toThrow();
        expect(await balances()).toMatchObject([{ payable: 150, paid: 300 }]);
        const report = await payoutOverview(db, provider, '');
        expect(report.accounts).toMatchObject([{ creator, currency: 'USD', payable: 150, paid: 300 }]);
        expect(report.history).toMatchObject([{ receipt_ref: 'bank-1', amount_minor: 300, approved_at_ms: now }]);
    });

    it('holds an approval after a reversal and cancels only an explicitly unsent transfer', async () => {
        const { db, sale, settle } = setup();
        await settle(await sale(1));
        await approvePayout(db, provider, approval, now, reviewer);
        await applyCardEvent(db, provider, { providerOrderId: 'offer-1', providerPaymentId: '1', providerEventId: 'report:lost',
            kind: 'chargeback_lost', amountMinor: 600, currency: 'USD', occurredAtMs: now }, now);
        await expect(recordPayout(db, provider, receipt, now, reviewer)).rejects.toThrow();
        const cancel = (not_sent: boolean) => cancelApproval(db, provider, { approval_id: approval.approval_id, not_sent }, now, reviewer);
        await expect(cancel(false)).rejects.toThrow();
        expect(await cancel(true)).toBe('applied');
        expect(await cancel(true)).toBe('duplicate');
        await settle(await sale(2));
        await expect(recordPayout(db, provider, receipt, now, reviewer)).rejects.toThrow();
        expect((await payoutOverview(db, provider, '')).history).toMatchObject([{ cancelled_at_ms: now }]);
    });

    it('reconciles a transfer made before a confirmed reversal without permitting a transfer after it', async () => {
        const { db, sale, settle, balances } = setup();
        await settle(await sale(1));
        await approvePayout(db, provider, approval, now, reviewer);
        await applyCardEvent(db, provider, { providerOrderId: 'offer-1', providerPaymentId: '1', providerEventId: 'report:later',
            kind: 'refund', amountMinor: 600, currency: 'USD', occurredAtMs: now + 2000 }, now + 3000);
        await db.prepare("UPDATE card_orders SET status='voided'").run();
        await expect(recordPayout(db, provider, { ...receipt, paid_at_ms: now + 2500 }, now + 4000, reviewer)).rejects.toThrow();
        expect(await recordPayout(db, provider, { ...receipt, paid_at_ms: now + 1000 }, now + 4000, reviewer)).toBe('applied');
        expect(await balances()).toMatchObject([{ paid: 300, offset: 300, payable: 0 }]);
    });

    it('does not use a webhook receipt time as proof of a later reversal for a backdated transfer', async () => {
        const { db, sale, settle } = setup();
        await settle(await sale(1));
        await approvePayout(db, provider, approval, now, reviewer);
        await db.prepare("UPDATE card_orders SET provider_customer_id='77'").run();
        await db.prepare("UPDATE card_events SET provider_customer_id='77', payment_gateway='adyen'").run();
        expect(await applyCardEvent(db, provider, { providerOrderId: 'offer-1', providerPaymentId: '1',
            providerCustomerId: '77', paymentGateway: 'adyen', providerEventId: 'webhook', kind: 'refund',
            amountMinor: 600, currency: 'XXX', occurredAtMs: now + 2000 }, now + 2000)).toBe('applied');
        await db.prepare("UPDATE card_orders SET status='voided'").run();
        await expect(recordPayout(db, provider, { ...receipt, paid_at_ms: now + 1000 }, now + 4000, reviewer))
            .rejects.toThrow('payout_mismatch');
        const statement = { providerOrderId: 'offer-1', providerPaymentId: '1', providerEventId: 'report:provider-time',
            kind: 'refund' as const, amountMinor: 600, currency: 'USD', occurredAtMs: now + 1500 };
        expect(await applyCardEvent(db, provider, statement, now + 4000)).toBe('duplicate');
        await expect(recordPayout(db, provider, { ...receipt, paid_at_ms: now + 1600 }, now + 4000, reviewer))
            .rejects.toThrow('payout_mismatch');
        expect(await recordPayout(db, provider, { ...receipt, paid_at_ms: now + 1000 }, now + 4000, reviewer)).toBe('applied');
    });

    it.each([[900, 100], [100, 900]])('does not backdate a receipt using conflicting reversal times %i and %i', async (first, second) => {
        const { db, sale, settle } = setup();
        await settle(await sale(1));
        await approvePayout(db, provider, approval, now, reviewer);
        const reverse = (ms: number) => applyCardEvent(db, provider, { providerOrderId: 'offer-1', providerPaymentId: '1',
            providerEventId: 'report:' + ms, kind: 'refund', amountMinor: 600, currency: 'USD', occurredAtMs: now + ms }, now + 1000);
        expect(await reverse(first)).toBe('applied');
        await db.prepare("UPDATE card_orders SET status='voided'").run();
        expect(await reverse(second)).toBe('review_required');
        await expect(recordPayout(db, provider, { ...receipt, paid_at_ms: now + 500 }, now + 2000, reviewer)).rejects.toThrow('payout_mismatch');
        expect((await db.prepare("SELECT kind FROM card_ledger WHERE kind='refund'").all()).results).toHaveLength(1);
    });

    it('permits only one outcome when cancellation and receipt race', async () => {
        const { db, sale, settle } = setup();
        await settle(await sale(1));
        await approvePayout(db, provider, approval, now, reviewer);
        const results = await Promise.allSettled([
            cancelApproval(db, provider, { approval_id: approval.approval_id, not_sent: true }, now, reviewer),
            recordPayout(db, provider, receipt, now, reviewer),
        ]);
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect((await payoutOverview(db, provider, '')).history).toHaveLength(1);
    });

    it('keeps legacy receipts visible and replayable without permitting a new unapproved write', async () => {
        const { db, sale, settle, balances } = setup();
        await settle(await sale(1));
        await db.prepare(`INSERT INTO creator_card_payments
            (receipt_ref,provider,creator_id,currency,amount_minor,paid_at_ms,recorded_at_ms)
            VALUES (?,?,?,'USD',450,?,?)`).bind(payout.receipt_ref, provider, creator, now, now).run();
        expect(await recordPayout(db, provider, payout, now)).toBe('duplicate');
        await expect(recordPayout(db, provider, { ...payout, receipt_ref: 'other' }, now)).rejects.toThrow('payout_mismatch');
        expect((await payoutOverview(db, provider, '')).history).toMatchObject([{ receipt_ref: payout.receipt_ref, approval_id: null }]);
        expect(await balances()).toMatchObject([{ payable: 0, paid: 450 }]);
    });

    it('requires exact provider credit, no time unlock, and a verified, unique payment receipt', async () => {
        const { db, sale, balances, settle, pay } = setup();
        const line = await sale(1);
        expect(await balances()).toEqual([{ currency: 'USD', pending: 450, payable: 0, paid: 0, offset: 0, review: false }]);
        await expect(recordPayout(db, provider, { ...payout, paid_at_ms: now + 40 * 86400000 }, now + 40 * 86400000)).rejects.toThrow();
        for (const invalid of [{ currency: 'EUR' }, { amount_minor: 450 }, { provider_payment_id: '2' },
            { creator: 'b'.repeat(64) }, { received_at_ms: now + 1 }, { received_at_ms: now - 80 }]) {
            await expect(settle({ ...line, ...invalid })).rejects.toThrow();
        }
        expect(await settle(line)).toBe('applied');
        expect(await settle(line)).toBe('duplicate');
        await expect(settle({ ...line, settlement_ref: 'other' })).rejects.toThrow();
        expect(await balances()).toMatchObject([{ pending: 0, payable: 450, paid: 0 }]);
        for (const invalid of [{ confirmed: false }, { receipt_ref: '' }, { paid_at_ms: now - 20 }, { paid_at_ms: now + 1 },
            { amount_minor: 0 }, { amount_minor: 451 }, { amount_minor: 1.2 }, { currency: 'EUR' }, { creator: 'b'.repeat(64) }]) {
            await expect(pay(invalid)).rejects.toThrow();
        }
        expect(await pay()).toBe('applied');
        expect(await pay()).toBe('duplicate');
        await expect(pay({ amount_minor: 449 })).rejects.toThrow();
        expect(await balances()).toMatchObject([{ pending: 0, payable: 0, paid: 450 }]);
    });

    it('serializes partial payment records and scopes balances by creator and currency', async () => {
        const { sale, balances, settle, pay } = setup();
        await settle(await sale(1));
        await settle(await sale(2, 'EUR'));
        await settle(await sale(3, 'USD', 10, 'b'.repeat(64)));
        const raced = await Promise.allSettled(['one', 'two'].map(receipt_ref => pay({ receipt_ref, amount_minor: 300 })));
        expect(raced.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect(await pay({ amount_minor: 150 })).toBe('applied');
        await expect(pay({ currency: 'EUR', amount_minor: 150 })).rejects.toThrow();
        expect(await balances()).toEqual([
            { currency: 'EUR', pending: 0, payable: 450, paid: 0, offset: 0, review: false },
            { currency: 'USD', pending: 0, payable: 0, paid: 450, offset: 0, review: false },
        ]);
    });

    it('accepts late receipts only if every intervening payment was covered', async () => {
        const { sale, settle, pay } = setup();
        await settle({ ...await sale(1), received_at_ms: now - 40 });
        await settle({ ...await sale(2), received_at_ms: now - 8 });
        await pay({ paid_at_ms: now - 25 });
        await expect(pay({ receipt_ref: 'too-early', paid_at_ms: now - 30 })).rejects.toThrow();
        await pay({ receipt_ref: 'later', amount_minor: 250 });
        await settle({ ...await sale(3), received_at_ms: now - 20 });
        expect(await pay({ receipt_ref: 'earlier', paid_at_ms: now - 15, amount_minor: 450 })).toBe('applied');
    });

    it('keeps a paid ticket under review rather than claiming a refund from conflicting data', async () => {
        const { db, sale, settle, pay, balances } = setup();
        await settle(await sale(1));
        await pay();
        await db.prepare("UPDATE card_ledger SET amount_minor=501").run();
        expect(await balances()).toMatchObject([{ payable: 0, paid: 450, offset: 0, review: true }]);
    });

    it.each(['refund', 'chargeback_lost'] as const)('offsets a post-payment %s once across screenings', async kind => {
        const { db, sale, balances, settle, pay } = setup();
        await settle(await sale(1));
        await pay();
        const reversal = { providerOrderId: 'offer-1', providerPaymentId: '1', providerEventId: 'report:1', kind,
            amountMinor: 600, currency: 'USD', occurredAtMs: now };
        expect(await applyCardEvent(db, provider, reversal, now)).toBe('applied');
        expect(await balances()).toMatchObject([{ paid: 450, payable: 0, offset: 0, review: true }]);
        await db.prepare("UPDATE card_orders SET status='voided' WHERE provider_payment_id='1'").run();
        expect(await applyCardEvent(db, provider, { ...reversal, providerEventId: 'report:again' }, now)).toBe('duplicate');
        expect(await pay()).toBe('duplicate');
        expect(await balances()).toMatchObject([{ paid: 450, payable: 0, offset: 450, review: true }]);
        const second = await sale(2, 'USD', 75);
        await db.prepare("UPDATE card_orders SET processing_fee_minor=NULL WHERE provider_payment_id='2'").run();
        expect(await balances()).toMatchObject([{ pending: 0, offset: 450, review: true }]);
        await db.prepare("UPDATE card_orders SET processing_fee_minor=75 WHERE provider_payment_id='2'").run();
        expect(await balances()).toMatchObject([{ pending: 400, offset: 450 }]);
        await settle(second);
        expect(await balances()).toMatchObject([{ paid: 450, payable: 0, offset: 50 }]);
        await settle(await sale(3));
        expect(await balances()).toMatchObject([{ paid: 450, payable: 400, offset: 0, review: false }]);
        await expect(pay({ receipt_ref: 'new', amount_minor: 401 })).rejects.toThrow();
    });

    it('holds disputed proceeds without creating a final deduction or authorizing payment', async () => {
        const { db, sale, balances, settle, pay } = setup();
        const line = await sale(1);
        const dispute = { providerOrderId: 'offer-1', providerPaymentId: '1', disputeId: 'case-1',
            amountMinor: 600, currency: 'USD', occurredAtMs: now };
        await applyCardEvent(db, provider, { ...dispute, kind: 'chargeback_opened', providerEventId: 'report:open' }, now);
        await settle(line);
        expect(await balances()).toMatchObject([{ pending: 450, payable: 0, offset: 0, review: true }]);
        await expect(pay()).rejects.toThrow();
        const win = { ...dispute, kind: 'chargeback_won' as const, occurredAtMs: now + 1 };
        await applyCardEvent(db, provider, { ...win, disputeId: 'other', providerEventId: 'report:other' }, now + 1);
        expect(await balances()).toMatchObject([{ payable: 0, review: true }]);
        await applyCardEvent(db, provider, { ...win, providerEventId: 'report:won' }, now + 1);
        expect(await balances()).toMatchObject([{ payable: 450, pending: 0, review: false }]);
    });
});
