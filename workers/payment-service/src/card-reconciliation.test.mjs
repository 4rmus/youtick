import { expect, it } from 'vitest';
import { run } from '../scripts/card-orders.mjs';
import { handleCardInternal } from './card-routes';
import { sqliteD1 } from './test-support/sqlite-d1.mjs';

it('finds an unmatched payment past a page boundary even when all orders share a timestamp', async () => {
    const db = sqliteD1();
    for (let n = 1; n <= 101; n++) {
        const id = String(n).padStart(32, '0');
        await db.prepare(`INSERT INTO card_orders (order_id,provider,provider_order_id,payment_reference_hmac,
            publication_id,creator_id,ticket_id,ticket_public_key,gross_minor,currency,status,created_at_ms,updated_at_ms)
            VALUES (?,'cleeng',?,?,'film','artist.testnet',?,'synthetic',500,'USD','cancelled',123,123)`)
            .bind(id, id, id.repeat(2), id.repeat(2)).run();
    }
    const last = '101'.padStart(32, '0');
    await db.prepare(`INSERT INTO card_ledger (provider,provider_event_id,order_id,kind,amount_minor,currency,publication_id,creator_id,occurred_at_ms)
        VALUES ('cleeng','late',?,'sale',500,'USD','film','artist.testnet',123)`).bind(last).run();
    const output = [];
    const findings = await run(['reconcile'], {
        env: { REFUND_ADMIN_TOKEN: 't'.repeat(40), PAYMENT_SERVICE_URL: 'https://pay.example' },
        fetch: (url, init) => handleCardInternal(new Request(url, init), new URL(url), undefined, { db }),
        view: async () => null, out: text => output.push(text),
    });
    expect(output[0]).toBe('101 card order(s), 1 finding(s).');
    expect(findings).toEqual([{ order_id: last, code: 'paid_without_ticket' }]);
});
