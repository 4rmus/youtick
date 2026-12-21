import assert from 'node:assert/strict';
import test from 'node:test';
import { ledgerByCreator, reconcileOrder, run, STUCK_AFTER_MS } from './card-orders.mjs';

const NOW = 1_792_005_000_000;
const HMAC = 'a'.repeat(64);

function order(overrides = {}) {
    return {
        order_id: '1'.repeat(32), ticket_id: 'b'.repeat(64), payment_reference_hmac: HMAC, gross_minor: 500, currency: 'USD',
        status: 'issued', last_error: null, created_at_ms: NOW - 1000, updated_at_ms: NOW - 1000, ...overrides,
    };
}
const ticket = (status, hmac = HMAC) => ({ ticket_id: 'b'.repeat(64), rail: 'card', status, card: { payment_reference_hmac: hmac } });
const sale = { kind: 'sale', amount_minor: 500 };
const refund = { kind: 'refund', amount_minor: -500 };

test('a matching issued or voided order has no findings', () => {
    assert.deepEqual(reconcileOrder(order(), ticket('purchased'), [sale], NOW), []);
    assert.deepEqual(reconcileOrder(order({ status: 'voided' }), ticket('voided'), [sale, refund], NOW), []);
    assert.deepEqual(reconcileOrder(order({ status: 'awaiting_payment' }), null, [], NOW), []);
});

test('book and chain disagreements are reported', () => {
    const codes = (...args) => reconcileOrder(...args).map((finding) => finding.code);
    assert.deepEqual(codes(order(), null, [sale], NOW), ['issued_but_chain_missing']);
    assert.deepEqual(codes(order({ status: 'voided' }), ticket('purchased'), [sale, refund], NOW), ['voided_but_chain_purchased']);
    assert.deepEqual(codes(order({ status: 'cancelled' }), ticket('purchased'), [sale, refund], NOW), ['cancelled_but_ticket_on_chain']);
    assert.deepEqual(codes(order({ status: 'awaiting_payment' }), ticket('purchased', 'c'.repeat(64)), [], NOW), ['ticket_id_taken_by_other']);
    assert.deepEqual(codes(order(), ticket('purchased'), [], NOW), ['sales_0', 'ledger_net_not_gross']);
    assert.deepEqual(codes(order({ status: 'paid', last_error: 'device_signature_expired', updated_at_ms: NOW - STUCK_AFTER_MS - 1 }), null, [sale], NOW),
        ['stuck_paid_device_signature_expired']);
    // A sale on an order that has no ticket and no matching refund (an offer paid after a cancel).
    assert.deepEqual(codes(order({ status: 'cancelled' }), null, [sale], NOW), ['paid_without_ticket']);
    assert.deepEqual(codes(order({ status: 'cancelled' }), null, [sale, refund], NOW), []);
});

test('the ledger sums one UTC month per creator and currency without a split', () => {
    const at = (iso) => Date.parse(iso);
    const rows = ledgerByCreator([
        { creator_id: 'b.testnet', currency: 'USD', kind: 'sale', amount_minor: 500, occurred_at_ms: at('2026-11-01T00:00:00Z') },
        { creator_id: 'b.testnet', currency: 'USD', kind: 'refund', amount_minor: -500, occurred_at_ms: at('2026-11-30T23:59:59Z') },
        { creator_id: 'a.testnet', currency: 'USD', kind: 'sale', amount_minor: 900, occurred_at_ms: at('2026-11-15T12:00:00Z') },
        { creator_id: 'a.testnet', currency: 'USD', kind: 'sale', amount_minor: 900, occurred_at_ms: at('2026-12-01T00:00:00Z') },
    ], '2026-11');
    assert.deepEqual(rows, [
        { creator_id: 'a.testnet', currency: 'USD', sales_minor: 900, returns_minor: 0, sales: 1 },
        { creator_id: 'b.testnet', currency: 'USD', sales_minor: 500, returns_minor: -500, sales: 1 },
    ]);
    assert.throws(() => ledgerByCreator([], '2026-13'), /month_invalid/);
});

test('the monthly ledger uses charged amounts, rejects duplicate history and flags unresolved ticket refunds', () => {
    const item = { ...sale, order_id: 'sale', currency: 'USD', charged_minor: 600, charged_currency: 'USD', occurred_at_ms: NOW };
    const month = new Date(NOW).toISOString().slice(0, 7);
    assert.equal(ledgerByCreator([item], month)[0].sales_minor, 600);
    assert.throws(() => ledgerByCreator([{ ...item, charged_minor: null, charged_currency: null }], month), /unverified/);
    assert.throws(() => ledgerByCreator([item, item], month), /duplicate/);
    const debit = { ...item, kind: 'refund', amount_minor: -600 };
    assert.equal(ledgerByCreator([item, debit], month)[0].returns_minor, -600);
    assert.throws(() => ledgerByCreator([item, debit, { ...debit, kind: 'chargeback' }], month), /duplicate/);
    const result = reconcileOrder(order({ finance_review: 1 }), ticket('purchased'), [sale], NOW);
    assert.deepEqual(result.map(row => row.code), ['ticket_finance_review']);
});

test('reconcile pages through every status and reads each ticket', async () => {
    const out = [];
    const paths = [];
    const fetcher = async (url, init) => {
        assert.equal(init.headers.Authorization, `Bearer ${'t'.repeat(40)}`);
        paths.push(new URL(url).pathname + new URL(url).search);
        if (String(url).includes('/internal/card-ledger')) return Response.json({ entries: [{ order_id: '1'.repeat(32), ...sale }] });
        return Response.json({ orders: String(url).includes('status=issued') ? [order()] : [] });
    };
    const findings = await run(['reconcile'], {
        env: { REFUND_ADMIN_TOKEN: 't'.repeat(40) }, fetch: fetcher, now: () => NOW, out: (text) => out.push(text),
        view: async (_contract, method) => (method === 'get_ticket' ? ticket('watched') : null),
    });
    assert.deepEqual(findings, []);
    assert.equal(paths.filter((path) => path.startsWith('/internal/card-orders')).length, 7);
    assert.equal(out[0], '1 card order(s), 0 finding(s).');
});

test('upload fees reconcile with jobs and stay out of creator sales', () => {
    const row = order({ is_upload: 1, publication_id: 'lp-job', creator_id: 'owner.testnet' });
    const job = { status: 'Published', fee_asset: 'CARD_USD', fee_quote_hash: HMAC, fee_amount: '500', creator_id: row.creator_id, job_id: 'lp-job' };
    assert.deepEqual(reconcileOrder(row, job, [sale], NOW), []);
    const entries = [0, 1].map(is_upload => ({ ...sale, is_upload, creator_id: row.creator_id, currency: 'USD', occurred_at_ms: Date.parse('2026-11-01T00:00:00Z') }));
    assert.deepEqual(ledgerByCreator(entries, '2026-11').map(r => r.sales_minor), [500, 500]);
});

test('unresolved upload payment age and missing refund currency require review', () => {
    const waiting = order({ status: 'paid', is_upload: 1, paid_at_ms: NOW - STUCK_AFTER_MS - 1, updated_at_ms: NOW });
    assert.deepEqual(reconcileOrder(waiting, null, [sale], NOW).map(row => row.code), ['stuck_paid']);
    const closed = order({ status: 'cancelled', is_upload: 1 });
    assert.deepEqual(reconcileOrder(closed, null, [sale, { ...refund, currency: 'XXX' }], NOW).map(row => row.code), ['currency_review_required']);
});
