import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { checkoutTickets, findOwnedTickets } from '../../../apps/web/lib/v2/tickets';
import { deriveRootKey, ticketKey } from '../../../apps/web/lib/ticket-keys/keys';
import { buildCardPurchaseDevice, signatureExpiry } from '../../../apps/web/lib/ticket-keys/messages';
import { STREAM_PROFILE } from '../../../protocol/paid-media-v1/stream';
import { createCardOrder, signCardOrder } from '../../payment-service/src/card-orders';
import { applyCardEvent } from '../../payment-service/src/card-events';
import { cleengProvider, CLEENG_HOSTS } from '../../payment-service/src/cleeng';
import { sqliteD1 } from '../../payment-service/src/test-support/sqlite-d1.mjs';
import { CONTRACT_ID } from '../src/stream-test-harness';
import { STREAM_TEST_VALUES as V } from '../src/stream-test-fixtures';
import { emit, wave } from './measure.mjs';

export const publication = { ...STREAM_PROFILE, publication_id: V.JOB_ID, creator_id: 'creator.testnet',
    availability: 'ACTIVE', price_usdc: '5000000', playback_id: V.UID };

export async function scan(viewers, tickets, stage) {
    let reads = 0, candidates = 0;
    const view = async (contract, method, args) => {
        assert.equal(contract, CONTRACT_ID);
        reads++;
        if (method === 'get_tickets') {
            assert.ok(Array.isArray(args.ticket_ids) && args.ticket_ids.length >= 1 && args.ticket_ids.length <= 20);
            candidates += args.ticket_ids.length;
            return args.ticket_ids.map(id => tickets.get(id) ?? null);
        }
        assert.equal(method, 'get_ticket');
        candidates++;
        return tickets.get(args.ticket_id) ?? null;
    };
    await wave(stage, viewers, async viewer => {
        const keys = [{ gateAccountId: 'private:v1', ckdKey: viewer.key }];
        if (!tickets.size) {
            const result = await checkoutTickets(view, CONTRACT_ID, keys, V.JOB_ID);
            assert.ok(!result.owned && result.nextIndex === 0);
        } else {
            const found = await findOwnedTickets(view, CONTRACT_ID, keys);
            assert.ok(found.tickets.length === 1 && found.tickets[0].ticket.ticket_id === viewer.ticketId);
            delete viewer.key;
        }
    });
    emit({ stage, ticketReads: reads, candidateIds: candidates });
    return reads;
}

export async function purchases(viewers, nowMs) {
    const db = sqliteD1();
    const secret = randomBytes(32).toString('hex');
    const { core, mediastore } = CLEENG_HOSTS.sandbox;
    const customers = new Map();
    let requests = 0, offers = 0, views = 0;
    const provider = cleengProvider({
        environment: 'sandbox', publisherId: '1', publisherToken: 'synthetic-only', webhookSecret: secret,
    }, { now: () => nowMs, fetcher: async (url, init) => {
        requests++;
        if (url === core + '/offers') {
            const id = 'R' + (100000 + ++offers);
            return Response.json({ id, longId: id + '_US', price: { amount: 5, currency: 'USD', taxIncluded: false } });
        }
        if (url === core + '/customers') {
            const { externalId } = JSON.parse(init.body);
            const id = customers.size + 1;
            customers.set(externalId, id);
            return Response.json({ data: { id, externalId } });
        }
        if (url === mediastore + '/sso/auths') return Response.json({ responseData: { jwt: 'mock', refreshToken: 'mock' } });
        throw new Error('unexpected_provider_call');
    } });
    const context = {
        db, provider, contractId: CONTRACT_ID, network: 'testnet', referenceSecret: randomBytes(32).toString('hex'),
        nowMs, country: 'US', view: async (_contract, method) => {
            views++;
            if (method === 'get_publication') return publication;
            if (method === 'get_ticket') return null;
            throw new Error('unexpected_view');
        },
    };
    await wave('card-order', viewers, async viewer => {
        viewer.ticket = ticketKey(deriveRootKey(viewer.key), 0);
        viewer.ticketId = viewer.ticket.ticketId;
        const { order } = await createCardOrder(context, {
            ticket_public_key: viewer.ticket.publicKey, publication_id: V.JOB_ID, consent_version: 'local-load-v1',
        });
        assert.ok(order.ticket_id === viewer.ticketId);
        viewer.order = order;
    });
    emit({ providerRequests: requests, orderViews: views });
    await wave('card-device', viewers, async viewer => {
        const order = viewer.order;
        const device = buildCardPurchaseDevice({
            binding: { network: 'testnet', contractId: CONTRACT_ID }, ticket: viewer.ticket,
            publicationId: V.JOB_ID, paymentReferenceHmac: order.payment_reference_hmac,
            device: { sessionPublicKey: viewer.session, certificateSha256: 'b'.repeat(64) },
            grossMinor: String(order.gross_minor), currency: order.currency, expiresAtMs: signatureExpiry(nowMs),
        });
        delete viewer.ticket;
        const signed = await signCardOrder(context, order.order_id, device);
        assert.equal(signed.status, 'awaiting_payment');
    });
    await wave('verified-sale', viewers, async viewer => {
        const { order, id } = viewer;
        const body = JSON.stringify({ topic: 'transactionCreated', broadcasterId: '1', data: {
            offerId: order.provider_order_id, customerId: customers.get(order.order_id), customerExternalId: order.order_id,
            paymentId: id, offerPrice: 5, offerCurrency: 'USD', transactionCurrency: 'USD', applicableTax: 0,
            transactionPriceInclTax: 5, transactionPriceExclTax: 5, transactionDate: nowMs / 1000,
            merchantOfRecord: 'cleeng', paymentGateway: 'adyen',
        } });
        const [event] = await provider.parseWebhook(new Request('https://payment.invalid/webhooks/card', {
            method: 'POST', body, headers: { 'x-webhook-delivery-id': 'delivery-' + id,
                'x-webhook-signature': createHmac('sha256', secret).update(body).digest('base64') },
        }));
        assert.equal(await applyCardEvent(db, 'cleeng', event, nowMs), 'applied');
        viewer.event = event;
    });
    await wave('redelivery', viewers, async viewer => {
        assert.equal(await applyCardEvent(db, 'cleeng', viewer.event, nowMs), 'duplicate');
        delete viewer.event;
    });
    const ledger = await db.prepare("SELECT COUNT(*) sales, COUNT(DISTINCT order_id) orders, SUM(amount_minor) total FROM card_ledger WHERE kind='sale'").first();
    assert.equal(ledger.orders, viewers.length);
    assert.equal(ledger.sales, viewers.length);
    assert.equal(ledger.total, viewers.length * 500);
    emit({ ledgerSales: ledger.sales, distinctOrders: ledger.orders, rejectedDuplicates: viewers.length });
    await wave('order-status', viewers, async viewer => {
        const row = await db.prepare('SELECT * FROM card_orders WHERE order_id=?').bind(viewer.order.order_id).first();
        assert.ok(row.status === 'paid' && row.ticket_id === viewer.ticketId);
        delete viewer.order;
    });
    return db;
}
