import { STREAM_PROFILE } from '../../../protocol/paid-media-v1/stream';
import { KeyPair } from 'near-api-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../../protocol/youtick-market-v2/golden-vectors.json';
import { buyerEmail, cleengProvider, minorUnits, UNKNOWN_CURRENCY, type CleengConfig } from './cleeng';
import { runCardOperator, type SignCall } from './card-operator';
import { handle, type Env } from './index';
import type { View } from './market';
import { sqliteD1 } from './test-support/sqlite-d1.mjs';
import { creatorPayoutMessage, type CreatorPayoutAction, type PayoutAction } from '../../../protocol/youtick-market-v2/payout-review';
import { reviewerConfig, reviewerProof, jwks } from './test-support/payout-reviewer.mjs';

// Payload shapes follow Cleeng's documented examples (developers.cleeng.com, read 2026-10-15), with
// the missing commas of the published transactionCreated example restored. They are not captured
// sandbox deliveries.
const CONFIG: CleengConfig = { environment: 'sandbox', publisherId: '123456789', publisherToken: 'publisher-token-0123456789', webhookSecret: 'whsec_0123456789abcdef' };
const NOW = 1_792_005_000_000;
const ORDER_ID = '0123456789abcdef0123456789abcdef';
const OFFER = 'S229081230_US';

interface Sent { url: string; headers: Record<string, string>; body: Record<string, unknown> }

function cleengFetch(overrides: Partial<Record<'offers' | 'customers' | 'sso', Response>> = {}) {
    const sent: Sent[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        sent.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)) });
        if (url.endsWith('/3.1/offers')) return overrides.offers ?? Response.json({ id: OFFER, longId: OFFER, type: 'vod', price: { amount: 5, currency: 'USD', taxIncluded: false } });
        if (url.endsWith('/3.1/customers')) return overrides.customers ?? Response.json({ success: true, data: { id: 332442553, externalId: sent.at(-1)?.body.externalId } });
        if (url.endsWith('/sso/auths')) return overrides.sso ?? Response.json({ responseData: { jwt: 'jwt-value', refreshToken: 'refresh-value' }, errors: [] });
        return new Response('not found', { status: 404 });
    }) as typeof fetch;
    return { sent, fetcher };
}

async function signed(body: unknown, options: { secret?: string; deliveryId?: string } = {}): Promise<Request> {
    const raw = JSON.stringify(body);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(options.secret ?? CONFIG.webhookSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)))));
    return new Request('https://pay.example/webhooks/card', {
        method: 'POST', body: raw,
        headers: { 'Content-Type': 'application/json', 'X-Webhook-Signature': signature, 'X-Webhook-Delivery-Id': options.deliveryId ?? '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d' },
    });
}

function transactionCreated(data: Record<string, unknown> = {}) {
    return {
        broadcasterId: 123456789, topic: 'transactionCreated',
        data: {
            offerId: OFFER, transactionId: 'T111333222', transactionCountry: 'GB', taxRate: '0.2000', transactionCurrency: 'GBP',
            transactionDate: 1628085830, externalData: '862628085828720A', transactionPriceExclTax: '3.3300', transactionPriceInclTax: '4.0000',
            applicableTax: '0.6700', appliedExchangeRate: '0.8000', customerId: 332442553, paymentId: 1536331075, offerPrice: 5,
            offerCurrency: 'USD', discountRate: null, discountValue: '0', subscriptionPlanId: null, customerEmail: buyerEmail(ORDER_ID),
            customerExternalId: ORDER_ID, paymentGateway: 'adyen', merchantOfRecord: 'Cleeng', ...data,
        },
    };
}

function paymentRefunded(data: Record<string, unknown> = {}) {
    return {
        broadcasterId: 123456789, topic: 'paymentRefunded',
        data: { paymentId: 1536331075, paymentGateway: 'adyen', externalPaymentId: 'ABC123', customerId: 332442553, amount: 4, offerId: OFFER, ...data },
    };
}

describe('Cleeng amounts', () => {
    it('reads major units as whole cents only', () => {
        expect(minorUnits(5)).toBe(500);
        expect(minorUnits(5.25)).toBe(525);
        expect(minorUnits('10.0000')).toBe(1000);
        expect(minorUnits('5.01')).toBe(501);
        expect(minorUnits('5.015')).toBeNull();
        expect(minorUnits(5.00001)).toBeNull();
        expect(minorUnits(-1)).toBeNull();
        expect(minorUnits('1e3')).toBeNull();
        expect(minorUnits(null)).toBeNull();
    });
});

describe('Cleeng orders', () => {
    it('identifies an upload service without publishing the file or issuing a viewer ticket', async () => {
        const { sent, fetcher } = cleengFetch();
        await cleengProvider(CONFIG, { fetcher }).createOrder({ upload: true, orderId: ORDER_ID, publicationId: 'lp-job', grossMinor: 500, currency: 'USD', country: 'GB' });
        expect(sent[0].body).toMatchObject({ title: 'YouTick video upload and processing', price: { amount: 5, currency: 'USD' },
            externalProperties: { purpose: 'upload', job_id: 'lp-job', order_id: ORDER_ID } });
    });


    it('makes an offer, a per-order customer and a checkout session', async () => {
        const { sent, fetcher } = cleengFetch();
        const result = await cleengProvider(CONFIG, { fetcher }).createOrder({ orderId: ORDER_ID, publicationId: 'lp-job', grossMinor: 500, currency: 'USD', country: 'GB' });
        expect(result).toEqual({ providerOrderId: OFFER, providerCustomerId: '332442553', checkout: { provider: 'cleeng', environment: 'sandbox', publisher_id: CONFIG.publisherId, jwt: 'jwt-value', refresh_token: 'refresh-value', offer_id: OFFER } });
        expect(sent.map((request) => request.url)).toEqual([
            'https://api.sandbox.cleeng.com/3.1/offers', 'https://api.sandbox.cleeng.com/3.1/customers', 'https://mediastoreapi-sandbox.cleeng.com/sso/auths',
        ]);
        expect(sent.every((request) => request.headers['x-publisher-token'] === CONFIG.publisherToken)).toBe(true);
        expect(sent[0].body.countryCode).toBe('US');
        expect(sent[0].body).toMatchObject({ type: 'vod', price: { amount: 5, currency: 'USD' }, externalProperties: { order_id: ORDER_ID, publication_id: 'lp-job' } });
        expect(sent[1].body).toEqual({ email: `${ORDER_ID}@buyers.youtick.invalid`, externalId: ORDER_ID, locale: 'en_US', country: 'GB', currency: 'USD' });
        expect(sent[2].body).toEqual({ email: `${ORDER_ID}@buyers.youtick.invalid` });
    });

    it('binds a tax-exclusive USD offer to the full id without changing the customer country', async () => {
        const offer = { id: 'R123456789', longId: 'R123456789_US', price: { amount: 5, currency: 'USD', taxIncluded: false } };
        const { sent, fetcher } = cleengFetch({ offers: Response.json(offer) });
        const result = await cleengProvider(CONFIG, { fetcher }).createOrder({
            orderId: ORDER_ID, publicationId: 'lp-job', grossMinor: 500, currency: 'USD', country: 'TR',
        });
        expect(sent[0].body.countryCode).toBe('US');
        expect(sent[1].body.country).toBe('TR');
        expect(result.providerOrderId).toBe(offer.longId);
        expect(result.checkout?.offer_id).toBe(offer.longId);
        for (const invalid of [
            { longId: 'R987654321_US' }, { longId: 'R123456789_GB' },
            { price: { ...offer.price, amount: 4.1667 } }, { price: { ...offer.price, currency: 'EUR' } },
            { price: { ...offer.price, taxIncluded: true } }, { price: undefined },
        ]) {
            const stub = cleengFetch({ offers: Response.json({ ...offer, ...invalid }) });
            await expect(cleengProvider(CONFIG, { fetcher: stub.fetcher }).createOrder({
                orderId: ORDER_ID, publicationId: 'lp-job', grossMinor: 500, currency: 'USD', country: 'TR',
            })).rejects.toThrow('provider_unavailable');
            expect(stub.sent).toHaveLength(1);
        }
    });

    it('refuses an unknown buyer country before calling Cleeng', async () => {
        for (const country of [null, 'XX', 'T1', 'gb']) {
            const { sent, fetcher } = cleengFetch();
            await expect(cleengProvider(CONFIG, { fetcher }).createOrder({ orderId: ORDER_ID, publicationId: 'lp-job', grossMinor: 500, currency: 'USD', country }))
                .rejects.toThrow('buyer_country_unknown');
            expect(sent).toHaveLength(0);
        }
    });

    it('reports a failed or malformed Cleeng answer as provider_unavailable', async () => {
        const input = { orderId: ORDER_ID, publicationId: 'lp-job', grossMinor: 500, currency: 'USD', country: 'GB' };
        for (const overrides of [
            { offers: new Response('{}', { status: 500 }) }, { offers: Response.json({ id: 'not-an-offer' }) },
            { customers: Response.json({ data: { id: 332442553, externalId: 'another-order' } }) },
            { customers: Response.json({ success: false }) }, { sso: Response.json({ responseData: {} }) },
        ]) {
            const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
            await expect(cleengProvider(CONFIG, { fetcher: cleengFetch(overrides).fetcher }).createOrder(input)).rejects.toThrow('provider_unavailable');
            spy.mockRestore();
        }
    });
});

describe('Cleeng webhooks', () => {
    const provider = cleengProvider(CONFIG, { fetcher: cleengFetch().fetcher, now: () => NOW });

    it('maps transactionCreated to a purchase at the offer price', async () => {
        expect(await provider.parseWebhook(await signed(transactionCreated()))).toEqual([{
            providerEventId: '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d:0', kind: 'purchase', providerOrderId: OFFER,
            alternateProviderOrderId: 'S229081230', customerOrderId: ORDER_ID,
            providerCustomerId: '332442553', providerPaymentId: '1536331075', paymentGateway: 'adyen',
            charge: { gross: 400, vat: 67, currency: 'GBP' },
            amountMinor: 500, currency: 'USD', occurredAtMs: 1_628_085_830_000,
        }]);
    });

    it('retains the charged amount for refunds when the signed VAT breakdown is incomplete', async () => {
        const [event] = await provider.parseWebhook(await signed(transactionCreated({ applicableTax: null })));
        expect(event.charge).toEqual({ gross: 400, vat: null, currency: 'GBP' });
        const [yen] = await provider.parseWebhook(await signed(transactionCreated({ transactionCurrency: 'JPY' })));
        expect(yen.charge).toBeUndefined();
    });

    it('preserves the missing currency on paymentRefunded', async () => {
        expect(await provider.parseWebhook(await signed(paymentRefunded()))).toEqual([{
            providerEventId: '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d:0', kind: 'refund', providerOrderId: OFFER,
            alternateProviderOrderId: 'S229081230',
            providerCustomerId: '332442553', providerPaymentId: '1536331075', paymentGateway: 'adyen',
            amountMinor: 400, currency: UNKNOWN_CURRENCY, occurredAtMs: NOW,
        }]);
    });

    it('ignores topics the card path does not use', async () => {
        expect(await provider.parseWebhook(await signed({ broadcasterId: 123456789, topic: 'customerRegistered', data: { customerId: 1 } }))).toEqual([]);
        expect(await provider.parseWebhook(await signed({ ...paymentRefunded(), topic: 'refundPayment' }))).toEqual([]);
    });

    it('refuses a bad signature, another broadcaster, a missing delivery id or a malformed event', async () => {
        const cases = [
            await signed(transactionCreated(), { secret: 'whsec_another_secret_000' }),
            await signed({ ...transactionCreated(), broadcasterId: 987654321 }),
            await signed(transactionCreated(), { deliveryId: '' }),
            await signed(transactionCreated({ offerId: undefined })),
            await signed(transactionCreated({ offerPrice: 5.001 })),
            await signed(paymentRefunded({ amount: 0 })),
            await signed(paymentRefunded({ amount: '4.001' })),
            await signed(paymentRefunded({ paymentId: undefined })),
            await signed(paymentRefunded({ customerId: undefined })),
            await signed(paymentRefunded({ currency: 'XXX' })),
            await signed(paymentRefunded({ currency: 'GBP', paymentCurrency: 'USD' })),
        ];
        for (const request of cases) await expect(provider.parseWebhook(request)).rejects.toThrow('invalid_webhook');
    });
});

describe('Cleeng adapter in the service', () => {
    afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

    function service(cleeng: Partial<Env> = {}, creator = 'creator.testnet') {
        const db = sqliteD1();
        const view: View = async <T,>(_contract: string, method: string) => {
            if (method === 'get_card_upload_fee') return '500' as T;
            if (method === 'get_publication') return { ...STREAM_PROFILE, publication_id: 'lp-job', price_usdc: '5000000', availability: 'ACTIVE', creator_id: creator } as T;
            if (method === 'get_ticket') return null as T;
            throw new Error(`unexpected ${method}`);
        };
        const env: Env = {
            PAYMENT_SERVICE_ENABLED: 'true', NEAR_NETWORK: 'testnet', NEAR_RPC_URL: 'https://rpc.example', MARKET_V2_CONTRACT_ID: 'market.testnet',
            VAT_POLICY: 'fixed-testnet', VAT_RATE_BPS: '2000', VAT_KEY_VERSION: '1', VAT_SIGNER_PRIVATE_KEY: KeyPair.fromRandom('ed25519').toString(),
            ALLOWED_ORIGINS: 'http://localhost:3000', REFUNDS: db, REFUND_ADMIN_TOKEN: 'a'.repeat(40), CARD_PATH_ENABLED: 'true',
            PAYMENT_OPERATOR_ID: 'v2-payments.testnet', PAYMENT_OPERATOR_PRIVATE_KEY: KeyPair.fromRandom('ed25519').toString(),
            CARD_REFERENCE_SECRET: vectors.fixture.payment_reference_key_hex, CARD_OPERATOR: {} as DurableObjectNamespace,
            CLEENG_ENVIRONMENT: 'sandbox', CLEENG_PUBLISHER_ID: CONFIG.publisherId, CLEENG_PUBLISHER_TOKEN: CONFIG.publisherToken,
            CLEENG_WEBHOOK_SECRET: CONFIG.webhookSecret, ...cleeng,
        };
        let wakes = 0;
        const deps = { view, now: () => NOW, wakeCardOperator: async () => { wakes += 1; } };
        const open = (country: string | null = 'GB') => {
            const request = new Request('https://pay.example/v1/card-orders', {
                method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
                body: JSON.stringify({ publication_id: 'lp-job', ticket_public_key: KeyPair.fromRandom('ed25519').getPublicKey().toString(), consent_version: 'instant-access-en-2026-10-18' }),
            });
            if (country) Object.defineProperty(request, 'cf', { value: { country } });
            return handle(request, env, deps);
        };
        return { db, env, deps, open, wakes: () => wakes };
    }

    it('requires the restricted upload key before checkout and applies a signed Cleeng sale and refund', async () => {
        const { fetcher, sent } = cleengFetch();
        const s = service();
        const methods = ['issue_card_ticket', 'void_card_ticket'];
        vi.stubGlobal('fetch', async (url: RequestInfo | URL, init: RequestInit) => {
            if (!String(url).startsWith('https://rpc.example')) return fetcher(url, init);
            const { params } = JSON.parse(String(init.body));
            expect(params).toMatchObject({ request_type: 'view_access_key', finality: 'final', account_id: s.env.PAYMENT_OPERATOR_ID });
            return Response.json({ result: { nonce: 1, block_height: 2, permission: { FunctionCall: {
                method_names: methods, receiver_id: 'market.testnet', allowance: '50000000000000000000000',
            } } } });
        });
        const open = async () => {
            const req = new Request('https://pay.example/v1/card-uploads', { method: 'POST',
                headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
                body: JSON.stringify({ order_id: ORDER_ID, job_id: 'lp-card', creator_id: 'f'.repeat(64), title: 'İlk film',
                    expected_source_bytes: '10000000000', price_usdc: '7000000', profile_config_sha256: STREAM_PROFILE.profile_config_sha256 }) });
            Object.defineProperty(req, 'cf', { value: { country: 'GB' } });
            return handle(req, s.env, s.deps);
        };
        expect((await open()).status).toBe(503);
        expect(sent).toHaveLength(0);
        methods.push('issue_card_upload', 'void_card_upload');
        expect(await (await open()).json()).toMatchObject({ status: 'awaiting_payment', checkout: { offer_id: OFFER } });
        expect(await (await open()).json()).toMatchObject({ status: 'awaiting_payment', checkout: { offer_id: OFFER } });
        expect(sent.filter(call => call.url.endsWith('/offers'))).toHaveLength(1);
        const sale = () => signed(transactionCreated());
        expect((await handle(await sale(), s.env, s.deps)).status).toBe(200);
        expect((await handle(await sale(), s.env, s.deps)).status).toBe(200);
        expect(await (await open()).json()).toMatchObject({ status: 'paid' });
        const refund = await signed(paymentRefunded(), { deliveryId: 'refund-card-upload' });
        expect((await handle(refund, s.env, s.deps)).status).toBe(200);
        expect(await (await open()).json()).toMatchObject({ status: 'cancelled' });
        expect((await s.db.prepare('SELECT kind FROM card_ledger ORDER BY occurred_at_ms').all()).results).toEqual([{ kind: 'sale' }, { kind: 'refund' }]);
    });

    it('stays off without a sandbox configuration', async () => {
        for (const cleeng of [{ CLEENG_ENVIRONMENT: 'production' }, { CLEENG_ENVIRONMENT: undefined }, { CLEENG_WEBHOOK_SECRET: 'short' }]) {
            vi.stubGlobal('fetch', cleengFetch().fetcher);
            expect((await service(cleeng).open()).status).toBe(503);
        }
    });

    it('keeps the charged price apart from the offer and requires a report without a verified gateway', async () => {
        vi.stubGlobal('fetch', cleengFetch().fetcher);
        const s = service();
        const created = await s.open();
        expect(created.status).toBe(201);
        const order = await created.json() as Record<string, unknown>;
        expect(order).toMatchObject({ status: 'created', gross_minor: '500', checkout: { provider: 'cleeng', offer_id: OFFER, jwt: 'jwt-value' } });
        const stored = await s.db.prepare('SELECT * FROM card_orders WHERE order_id = ?').bind(order.order_id).first<Record<string, unknown>>();
        expect(stored).toMatchObject({ provider: 'cleeng', provider_order_id: OFFER });
        // Nothing of the provider session or the buyer's address is stored.
        expect(JSON.stringify(stored)).not.toMatch(/jwt-value|refresh-value|invalid/);

        const refreshed = await handle(new Request(`https://pay.example/v1/card-orders/${order.order_id}/checkout`, {
            method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: '{}',
        }), s.env, s.deps);
        expect(await refreshed.json()).toMatchObject({ order_id: order.order_id, checkout: { offer_id: OFFER, jwt: 'jwt-value' } });

        const paid = await handle(await signed(transactionCreated({ customerExternalId: order.order_id }), { deliveryId: 'a0000000-0000-4000-8000-000000000001' }), s.env, s.deps);
        expect(await paid.json()).toEqual({ received: 1 });
        expect(await s.db.prepare('SELECT status FROM card_orders WHERE order_id = ?').bind(order.order_id).first()).toEqual({ status: 'paid' });

        const refunded = await handle(await signed(paymentRefunded({ paymentGateway: undefined }), { deliveryId: 'a0000000-0000-4000-8000-000000000002' }), s.env, s.deps);
        expect(refunded.status).toBe(200);
        expect(await s.db.prepare('SELECT status, charged_minor, charged_currency, vat_minor FROM card_orders').first())
            .toEqual({ status: 'paid', charged_minor: 400, charged_currency: 'GBP', vat_minor: 67 });
        expect(await s.db.prepare("SELECT outcome, amount_minor, currency FROM card_events WHERE kind='refund'").first())
            .toEqual({ outcome: 'review_required', amount_minor: 400, currency: 'XXX' });
        const confirm = (amount: number, payment = '1536331075') => handle(new Request('https://pay.example/internal/card-events', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.env.REFUND_ADMIN_TOKEN },
            body: JSON.stringify({ provider_event_id: 'report:refund-' + payment + '-' + amount, kind: 'refund',
                provider_order_id: OFFER, provider_payment_id: payment, amount_minor: amount, currency: 'GBP', occurred_at_ms: NOW }),
        }), s.env, s.deps);
        expect(await (await confirm(400, '1')).json()).toEqual({ outcome: 'unknown_order' });
        expect(await (await confirm(399)).json()).toEqual({ outcome: 'review_required' });
        expect(await s.db.prepare('SELECT status FROM card_orders').first()).toEqual({ status: 'paid' });
        expect(await (await confirm(400)).json()).toEqual({ outcome: 'applied' });
        expect(await s.db.prepare('SELECT status, void_reason FROM card_orders WHERE order_id = ?').bind(order.order_id).first())
            .toEqual({ status: 'cancelled', void_reason: 'refund' });
        const ledger = await s.db.prepare('SELECT kind, amount_minor, currency FROM card_ledger ORDER BY occurred_at_ms').all();
        expect(ledger.results).toEqual([{ kind: 'sale', amount_minor: 500, currency: 'USD' }, { kind: 'refund', amount_minor: -400, currency: 'GBP' }]);

        const closed = await handle(new Request(`https://pay.example/v1/card-orders/${order.order_id}/checkout`, {
            method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: '{}',
        }), s.env, s.deps);
        expect(closed.status).toBe(409);
    });

    it('distinguishes authenticated price errors from bad signatures and never pays either', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            vi.stubGlobal('fetch', cleengFetch().fetcher);
            const s = service();
            await s.open();
            const body = transactionCreated({ offerPrice: '4.1667' });
            expect((await handle(await signed(body, { secret: 'another-test-secret' }), s.env, s.deps)).status).toBe(401);
            expect((await handle(await signed(body), s.env, s.deps)).status).toBe(422);
            expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'card_webhook_rejected', reason: 'offer_price' }));
            expect(JSON.stringify(warn.mock.calls)).not.toMatch(/4\.1667|invalid|@|whsec_|229081230/);
            expect(await s.db.prepare('SELECT status FROM card_orders').first()).toEqual({ status: 'created' });
            expect(s.wakes()).toBe(0);
        } finally {
            warn.mockRestore();
        }
    });

    it('matches a short purchase and localized refund to one order, without crossing countries', async () => {
        vi.stubGlobal('fetch', cleengFetch({ offers: Response.json({
            id: 'R123456789', longId: 'R123456789_US', price: { amount: 5, currency: 'USD', taxIncluded: false },
        }) }).fetcher);
        const s = service();
        const order = await (await s.open('TR')).json() as Record<string, string>;
        const post = async (body: unknown, deliveryId: string) => handle(await signed(body, { deliveryId }), s.env, s.deps);
        const check = async () => s.db.prepare('SELECT status FROM card_orders').first();
        await post(transactionCreated({ offerId: 'R123456789', customerExternalId: 'f'.repeat(32) }), 'other-customer');
        expect(await check()).toEqual({ status: 'created' });
        await post(transactionCreated({ offerId: 'R123456789', customerExternalId: order.order_id }), 'purchase-1');
        await post(transactionCreated({ offerId: 'R123456789', customerExternalId: order.order_id }), 'purchase-2');
        expect(await check()).toEqual({ status: 'paid' });
        await post(paymentRefunded({ offerId: 'R123456789_GB' }), 'other-country');
        await post(paymentRefunded({ offerId: 'R123456789_US', paymentId: 1000000001 }), 'other-payment');
        await post(paymentRefunded({ offerId: 'R123456789_US', customerId: 999999999 }), 'wrong-customer');
        expect(await check()).toEqual({ status: 'paid' });
        await s.db.prepare("UPDATE card_orders SET status='issued'").run();
        const refund = paymentRefunded({ offerId: 'R123456789_US', amount: '218.88' });
        await post(refund, 'refund-1');
        await post(refund, 'refund-1');
        expect(await check()).toEqual({ status: 'issued' });
        expect((await s.db.prepare('SELECT kind FROM card_ledger ORDER BY occurred_at_ms').all()).results)
            .toEqual([{ kind: 'sale' }]);
        expect(s.wakes()).toBe(1);
    });

    it('rechecks a racing sale before processing the refund for the same payment', async () => {
        vi.stubGlobal('fetch', cleengFetch().fetcher);
        const s = service();
        await s.open();
        // An incomplete sale commits between the refund lookup and the event insert.
        await s.db.prepare(`CREATE TRIGGER sale_first BEFORE INSERT ON card_events
            WHEN NEW.kind='refund' BEGIN
                UPDATE card_orders SET provider_payment_id=NEW.provider_payment_id, status='paid' WHERE order_id=NEW.order_id;
            END`).run();
        await handle(await signed(paymentRefunded()), s.env, s.deps);
        expect(await s.db.prepare('SELECT status FROM card_orders').first()).toEqual({ status: 'paid' });
        expect(await s.db.prepare('SELECT outcome FROM card_events').first()).toEqual({ outcome: 'review_required' });
    });

    it('does not let a refund claim a paid legacy ticket without a payment binding', async () => {
        vi.stubGlobal('fetch', cleengFetch().fetcher);
        const s = service();
        await s.open();
        await s.db.prepare("UPDATE card_orders SET status='issued', provider_customer_id=NULL").run();
        await handle(await signed(paymentRefunded()), s.env, s.deps);
        expect(await s.db.prepare('SELECT status FROM card_orders').first()).toEqual({ status: 'issued' });
        expect(s.wakes()).toBe(0);
    });

    it('resolves legacy short IDs only if unambiguous', async () => {
        vi.stubGlobal('fetch', cleengFetch().fetcher);
        const s = service();
        const first = await (await s.open()).json() as Record<string, string>;
        await s.db.prepare("UPDATE card_orders SET provider_order_id='S229081230', provider_customer_id=NULL, payment_reference_hmac=?").bind('a'.repeat(64)).run();
        expect((await s.open()).status).toBe(201);
        const refund = paymentRefunded();
        await handle(await signed(refund, { deliveryId: 'ambiguous-1' }), s.env, s.deps);
        expect(s.wakes()).toBe(0);
        await s.db.prepare("UPDATE card_orders SET provider_order_id='S987654321_US' WHERE order_id != ?").bind(first.order_id).run();
        await handle(await signed(refund, { deliveryId: 'unambiguous-2' }), s.env, s.deps);
        expect(await s.db.prepare('SELECT status FROM card_orders WHERE order_id = ?').bind(first.order_id).first())
            .toEqual({ status: 'created' });
        expect(s.wakes()).toBe(0);
    });

    it('refuses an order without a buyer country', async () => {
        vi.stubGlobal('fetch', cleengFetch().fetcher);
        const response = await service().open(null);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'buyer_country_unknown' });
    });

    it('matches actual card costs to a single payment and only exposes scoped aggregates to the report reader', async () => {
        vi.setSystemTime(NOW);
        const upstream = cleengFetch().fetcher;
        vi.stubGlobal('fetch', (url: RequestInfo | URL, init?: RequestInit) =>
            String(url) === 'https://www.googleapis.com/oauth2/v3/certs' ? Promise.resolve(jwks()) : upstream(url, init));
        const reader = 'r'.repeat(40);
        const creator = 'c'.repeat(64);
        const reviewer = 'z'.repeat(40);
        const beneficiary_ref = 'f'.repeat(32);
        const s = service({ CARD_EARNINGS_TOKEN: reader, CARD_PAYOUT_TOKEN: reviewer, ...reviewerConfig,
            CARD_PAYOUT_BENEFICIARIES: creator + '=' + beneficiary_ref }, creator);
        const origin = 'http://localhost:3000';
        const signer = KeyPair.fromRandom('ed25519');
        const creator_public_key = signer.getPublicKey().toString();
        const view: View = async <T,>(_contract: string, method: string, args: Record<string, unknown>) => {
            if (method === 'resolve_studio_creator') return (args.creator_public_key === creator_public_key ? creator : null) as T;
            throw new Error('unexpected_view');
        };
        const send = (path: string, body: object, extra: Partial<Env> = {}) => handle(new Request('https://pay.example/v1/' + path, {
            method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }), { ...s.env, ...extra }, { ...s.deps, view });
        const artist = (action: CreatorPayoutAction, key = signer) => {
            const nonce = crypto.randomUUID().replaceAll('-', '');
            const pub = key.getPublicKey().toString();
            const text = creatorPayoutMessage('https://pay.example', 'market.testnet', origin, creator, pub, NOW, nonce, action);
            return { action, creator, creator_public_key: pub, nonce, issued: NOW,
                signature: btoa(String.fromCharCode(...key.sign(new TextEncoder().encode(text)).signature)) };
        };
        const review = async (action: PayoutAction, authorized: PayoutAction = action, issued = NOW, subject = 'reviewer') => {
            const page = { after: '', historyPage: 0 };
            const response = await send('payout-review', { step: 'challenge', action: authorized, ...page });
            if (response.status !== 200) return response;
            const { challenge, verifier } = await response.json<{ challenge: string; verifier: string }>();
            const body = { step: 'verify', action, ...page, challenge, verifier, ...reviewerProof(challenge, issued, subject) };
            const result = await send('payout-review', body);
            if (result.ok) expect((await send('payout-review', body)).status).toBe(401);
            return result;
        };
        const order = await (await s.open()).json() as Record<string, string>;
        await handle(await signed(transactionCreated({ customerExternalId: order.order_id })), s.env, s.deps);
        await s.db.prepare("UPDATE card_orders SET status='issued'").run();
        const request = (path: string, body: unknown, token = reader) => handle(new Request('https://pay.example/internal/card-' + path, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify(body),
        }), s.env, s.deps);
        const costs = { report_id: 'cost:line-1', provider_order_id: OFFER, provider_payment_id: '1536331075',
            gross_minor: 400, vat_minor: 67, fee_minor: 29, currency: 'GBP' };
        const submit = (changes = {}) => request('costs', { ...costs, ...changes }, s.env.REFUND_ADMIN_TOKEN);
        const scope = { creator, market: 'market.testnet' };
        const read = async () => (await request('earnings', scope)).json();
        expect((await request('costs', costs)).status).toBe(401);
        expect((await request('earnings', scope, s.env.REFUND_ADMIN_TOKEN)).status).toBe(401);
        expect((await request('earnings', { ...scope, market: 'other.testnet' })).status).toBe(400);
        expect((await handle(new Request('https://pay.example/internal/queue-status', {
            headers: { Authorization: 'Bearer ' + reader },
        }), { ...s.env, PAYMENT_SERVICE_ENABLED: 'false', CARD_PATH_ENABLED: 'false', REFUND_ADMIN_TOKEN: reader }, s.deps)).status).toBe(401);
        expect(await read()).toMatchObject({ items: [{ earnings: 'pending' }] });
        for (const invalid of [{ fee_minor: -1 }, { fee_minor: 317 }, { vat_minor: 67.5 }, { fee_minor: '29' }, { share: 100 }]) {
            expect((await submit(invalid)).status).toBe(400);
        }
        for (const invalid of [{ currency: 'USD' }, { provider_payment_id: '1' }, { vat_minor: 68 }, { gross_minor: 401 }]) {
            expect((await submit(invalid)).status).toBe(409);
        }
        expect(await (await submit()).json()).toEqual({ outcome: 'applied' });
        expect(await (await submit()).json()).toEqual({ outcome: 'duplicate' });
        expect((await submit({ fee_minor: 30 })).status).toBe(409);
        expect((await submit({ report_id: 'cost:new' })).status).toBe(409);
        const line = { publication: 'lp-job', cards: 1, cardVoids: 0 };
        expect(await read()).toEqual({ ...scope, balances: [
            { currency: 'GBP', pending: 287, payable: 0, paid: 0, offset: 0, review: false },
        ], items: [{ ...line, earnings: [
            { currency: 'GBP', gross: 400, refunded: 0, vat: 67, fee: 29, commission: 17, share: 287 },
        ] }] });
        const credit = { ...scope, currency: 'GBP', amount_minor: 304, settlement_ref: 'credit-1',
            provider_order_id: OFFER, provider_payment_id: '1536331075', received_at_ms: NOW };
        const payment = { ...scope, currency: 'GBP', amount_minor: 287, paid_at_ms: NOW, receipt_ref: 'receipt-1', confirmed: true };
        expect((await request('settlements', credit)).status).toBe(401);
        expect((await request('settlements', credit, reviewer)).status).toBe(401);
        expect((await request('payouts', payment)).status).toBe(401);
        expect((await request('payouts', payment, s.env.REFUND_ADMIN_TOKEN)).status).toBe(401);
        for (const headers of [{}, { Origin: 'http://localhost:3000', Authorization: 'Bearer ' + reviewer }] as Record<string, string>[]) {
            expect((await handle(new Request('https://pay.example/internal/card-payouts', {
                method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payment),
            }), s.env, s.deps)).status).toBe(401);
        }
        expect((await request('payouts', payment, reviewer)).status).toBe(409);
        expect((await request('settlements', credit, s.env.REFUND_ADMIN_TOKEN)).status).toBe(200);
        expect(await read()).toMatchObject({ balances: [{ pending: 0, payable: 287, paid: 0 }] });
        expect((await request('payouts', { ...payment, confirmed: false }, reviewer)).status).toBe(400);
        expect((await request('payouts', { ...payment, market: 'other.testnet' }, reviewer)).status).toBe(400);
        expect((await request('payouts', payment, reviewer)).status).toBe(409);
        const list = { kind: 'list' } as const;
        const approve = { kind: 'approve', creator, approval_id: '1'.repeat(32), currency: 'GBP', amount_minor: 287,
            confirmed: true, beneficiary_ref } as const;
        const ask = { kind: 'request', request_id: approve.approval_id, currency: 'GBP', amount_minor: 287, beneficiary_ref } as const;
        const submitRequest = (body: object, extra?: Partial<Env>) => send('creator-payouts', body, extra);
        expect((await submitRequest(artist(list), { CARD_PAYOUTS_ENABLED: 'false' })).status).toBe(503);
        expect((await submitRequest(artist(list), { MARKET_V2_CONTRACT_ID: 'market.near' })).status).toBe(503);
        expect((await submitRequest(artist(ask), { CARD_PAYOUT_BENEFICIARIES: '' })).status).toBe(409);
        expect((await submitRequest(artist(ask), { CARD_PAYOUT_BENEFICIARIES: creator + '=' + '2'.repeat(32) })).status).toBe(409);
        expect((await submitRequest(artist(ask), { CARD_PAYOUT_BENEFICIARIES: creator + '=' + beneficiary_ref + ',' + creator + '=' + '1'.repeat(32) })).status).toBe(503);
        expect((await submitRequest(artist(list, KeyPair.fromRandom('ed25519')))).status).toBe(401);
        expect((await submitRequest({ ...artist(ask), creator: 'd'.repeat(64) })).status).toBe(401);
        expect((await submitRequest({ ...artist(ask), issued: NOW - 600000 })).status).toBe(401);
        expect((await submitRequest({ ...artist(ask), action: { ...ask, amount_minor: 1 } })).status).toBe(401);
        expect((await submitRequest({ ...artist(ask), bank: 'forbidden' })).status).toBe(400);
        expect((await submitRequest({ ...artist(ask), action: { ...ask, beneficiary_ref: 'a'.repeat(32) } })).status).toBe(401);
        const challengeBody = { step: 'challenge', action: list, after: '', historyPage: 0 };
        expect((await send('payout-review', challengeBody, { CARD_PAYOUTS_ENABLED: 'false' })).status).toBe(503);
        const late = artist(ask);
        for (const action of [list, ask]) {
            let checks = 0;
            const rotating: View = async <T,>(_market: string, method: string) => {
                if (method !== 'resolve_studio_creator') throw new Error('unexpected_view');
                return (++checks === 1 ? creator : null) as T;
            };
            const result = await handle(new Request('https://pay.example/v1/creator-payouts', {
                method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(artist(action)),
            }), s.env, { ...s.deps, view: rotating });
            expect(result.status).toBe(401);
            expect(Object.keys(await result.json() as object)).toEqual(['error']);
            expect(await s.db.prepare('SELECT COUNT(*) AS n FROM creator_payout_requests').first()).toEqual({ n: 0 });
        }
        const slowView: View = async <T,>(market: string, method: string, args: Record<string, unknown>) => {
            vi.setSystemTime(NOW + 120_001);
            return view<T>(market, method, args);
        };
        const delayed = await handle(new Request('https://pay.example/v1/creator-payouts', {
            method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(late),
        }), s.env, { ...s.deps, view: slowView });
        vi.setSystemTime(NOW);
        expect(delayed.status).toBe(401);
        expect((await send('payout-review', { step: 'challenge', action: list, after: '', historyPage: 0 },
            { CARD_PAYOUT_REVIEWER_ID: undefined })).status).toBe(503);
        expect((await send('payout-review', { action: list, id_token: 'old', after: '', historyPage: 0 })).ok).toBe(false);
        expect((await review(approve)).status).toBe(409);
        // A change of browser after D1 commits can hide the response, never erase the
        // first instruction or authorize a second one with a different request ID.
        const interrupted = { ...ask, request_id: '9'.repeat(32) };
        let reads = 0;
        const retiredAfterWrite: View = async <T,>() => (++reads <= 2 ? creator : null) as T;
        const interruptedResponse = await handle(new Request('https://pay.example/v1/creator-payouts', {
            method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(artist(interrupted)),
        }), s.env, { ...s.deps, view: retiredAfterWrite });
        expect(interruptedResponse.status).toBe(401);
        expect(Object.keys(await interruptedResponse.json() as object)).toEqual(['error']);
        expect((await submitRequest(artist(ask))).status).toBe(409);
        expect(await (await submitRequest(artist(list))).json()).toMatchObject({
            balances: [{ request: { status: 'requested', request_id: interrupted.request_id } }],
        });
        expect((await review({ kind: 'decline', request_id: interrupted.request_id, not_sent: true })).status).toBe(200);
        const signedRequest = artist(ask);
        const responses = await Promise.all([submitRequest(signedRequest), submitRequest(signedRequest)]);
        expect(responses.map(result => result.status).sort()).toEqual([200, 401]);
        expect(await (await submitRequest(artist(list))).json()).toMatchObject({
            creator, beneficiary_ref, balances: [{ payable: 287, request: { status: 'requested' } }],
        });
        expect((await review(list, list, NOW, creator)).status).toBe(403);
        expect((await review(approve, list)).status).toBe(401);
        expect((await review({ ...approve, amount_minor: 286 }, approve)).status).toBe(401);
        expect((await review(approve, approve, NOW - 600000)).status).toBe(401);
        s.env.CARD_PAYOUT_BENEFICIARIES = creator + '=' + '8'.repeat(32);
        expect((await review(approve)).status).toBe(409);
        expect(await (await review(list)).json()).toMatchObject({ accounts: [{ beneficiary_current: false }] });
        s.env.CARD_PAYOUT_BENEFICIARIES = creator + '=' + beneficiary_ref;
        expect(await (await review(list)).json()).toMatchObject({ accounts: [{ creator, payable: 287, beneficiary_current: true,
            request: { request_id: ask.request_id, beneficiary_ref } }], history: [] });
        const approved = await review(approve);
        expect(approved.headers.get('cache-control')).toBe('no-store');
        expect(await approved.json()).toMatchObject({ outcome: 'applied', accounts: [{ approval: { amount_minor: 287 } }] });
        const record = { creator, currency: 'GBP', amount_minor: 287, confirmed: true, approval_id: ask.request_id,
            kind: 'record', receipt_ref: payment.receipt_ref, paid_at_ms: NOW } as const;
        const prepare = s.db.prepare.bind(s.db);
        const stub = vi.spyOn(s.db, 'prepare').mockImplementation(sql => {
            if (sql.includes('GROUP BY creator_id ORDER BY creator_id')) throw new Error('refresh_unavailable');
            return prepare(sql);
        });
        expect(await (await review(record)).json()).toEqual({ outcome: 'applied', refreshRequired: true });
        stub.mockRestore();
        expect(await (await review(record)).json()).toMatchObject({ outcome: 'duplicate', history: [{ receipt_ref: 'receipt-1' }] });
        const retry = await Promise.all([review({ ...record, receipt_ref: 'other-1' }), review({ ...record, receipt_ref: 'other-2' })]);
        expect(retry.map(response => response.status)).toEqual([409, 409]);
        expect(await s.db.prepare('SELECT COUNT(*) AS n FROM creator_card_payments').first()).toEqual({ n: 1 });
        const final = await (await submitRequest(artist(list))).json();
        expect(final).toMatchObject({ balances: [{ paid: 287, payable: 0, request: { status: 'paid' } }] });
        expect(JSON.stringify(final)).not.toMatch(/receipt|approved_by|reviewer/);
        expect(await read()).toMatchObject({ balances: [{ pending: 0, payable: 0, paid: 287 }] });
        expect(s.wakes()).toBe(1);
        expect(await (await request('earnings', { ...scope, creator: 'b'.repeat(64) })).json()).toMatchObject({ items: [] });
        for (const kind of ['chargeback_opened', 'chargeback_won']) {
            await request('events', { provider_event_id: 'report:' + kind, provider_order_id: OFFER, provider_payment_id: '1536331075',
                kind, amount_minor: kind === 'chargeback_opened' ? 400 : 1, currency: 'GBP', occurred_at_ms: NOW }, s.env.REFUND_ADMIN_TOKEN);
        }
        expect(await read()).toMatchObject({ items: [{ earnings: 'review' }] });
        await handle(await signed(paymentRefunded({ amount: 1 }), { deliveryId: 'small-return' }), s.env, s.deps);
        expect(await read()).toMatchObject({ items: [{ earnings: 'review' }] });
        const reversal = { provider_event_id: 'report:full', provider_order_id: OFFER, provider_payment_id: '1536331075',
            kind: 'chargeback_lost', amount_minor: 400, currency: 'GBP', occurred_at_ms: NOW };
        expect((await request('events', reversal, s.env.REFUND_ADMIN_TOKEN)).status).toBe(200);
        expect(await read()).toMatchObject({ items: [{ earnings: 'review' }] });
        await s.db.prepare("UPDATE card_orders SET status='voided'").run();
        expect(await read()).toEqual({ ...scope, balances: [
            { currency: 'GBP', pending: 0, payable: 0, paid: 287, offset: 287, review: true },
        ], items: [{ ...line, cardVoids: 1, earnings: [
            { currency: 'GBP', gross: 400, refunded: 400, vat: 0, fee: 0, commission: 0, share: 0 },
        ] }] });
        await s.db.prepare(`INSERT INTO card_ledger (provider, provider_event_id, order_id, kind, amount_minor, currency, publication_id, creator_id, occurred_at_ms)
            SELECT provider, 'legacy-duplicate', order_id, kind, amount_minor, currency, publication_id, creator_id, occurred_at_ms
            FROM card_ledger WHERE kind='sale'`).run();
        expect(await read()).toMatchObject({ items: [{ earnings: 'review' }] });
    });

    async function tryCheckout() {
        vi.stubGlobal('fetch', cleengFetch().fetcher);
        const s = service();
        const order = await (await s.open('TR')).json() as Record<string, string>;
        const post = async (body: unknown, deliveryId: string) => handle(await signed(body, { deliveryId }), s.env, s.deps);
        const sale = (changes = {}, id = 'purchase-try') => post(transactionCreated({
            customerExternalId: order.order_id, transactionCountry: 'TR', transactionCurrency: 'TRY',
            transactionPriceInclTax: '263.51', transactionPriceExclTax: '263.51', applicableTax: 0, taxRate: '0.0000', ...changes,
        }), id);
        const refund = (changes = {}, id = 'refund-try') => post(paymentRefunded({ amount: '263.51', ...changes }), id);
        const state = () => s.db.prepare('SELECT status, provider_payment_id, pending_tx_hash FROM card_orders').first();
        const debits = async () => (await s.db.prepare("SELECT amount_minor, currency FROM card_ledger WHERE kind='refund'").all()).results;
        const ticket = { ticket_id: order.ticket_id, rail: 'card', status: 'watched', card: { payment_reference_hmac: order.payment_reference_hmac } };
        const operate = (sign: SignCall) => runCardOperator({
            db: s.db, view: async <T,>() => ticket as T, now: s.deps.now, contractId: 'market.testnet',
            sign, txStatus: async () => 'unknown', expiredWithoutTicket: async () => false,
        });
        return { ...s, order, sale, refund, state, debits, ticket, operate };
    }

    it('automatically voids one watched TRY ticket on a signed currency-less refund despite retries', async () => {
        const s = await tryCheckout();
        await s.sale();
        await s.db.prepare("UPDATE card_orders SET status='issued', issue_tx_hash='local-issue'").run();
        const send = vi.fn(async () => 'unknown' as const);
        const sign = vi.fn<SignCall>(async () => ({ hash: 'local-void', send }));
        expect((await s.refund()).status).toBe(200);
        expect(await s.state()).toMatchObject({ status: 'void_pending' });
        expect(s.wakes()).toBe(2);
        await s.operate(sign);
        await s.refund();
        await s.refund({}, 'refund-again');
        await s.operate(sign);
        expect(await s.state()).toMatchObject({ status: 'void_pending', pending_tx_hash: 'local-void' });
        s.ticket.status = 'voided';
        await s.operate(sign);
        await s.refund({}, 'refund-after');
        await s.operate(sign);
        expect((await s.db.prepare("SELECT outcome, currency FROM card_events WHERE kind='refund' ORDER BY rowid").all()).results)
            .toEqual(['applied', 'duplicate', 'duplicate'].map(outcome => ({ outcome, currency: 'XXX' })));
        expect(sign).toHaveBeenCalledExactlyOnceWith('void_card_ticket', { ticket_id: s.order.ticket_id, reason: 'refund' }, 0n);
        expect(send).toHaveBeenCalledOnce();
        expect(await s.state()).toMatchObject({ status: 'voided', pending_tx_hash: null });
        expect(await s.debits()).toEqual([{ amount_minor: -26351, currency: 'TRY' }]);
    });

    it('keeps the queued debit through a lost wake and recovers on the next operator run', async () => {
        const s = await tryCheckout();
        await s.sale();
        await s.db.prepare("UPDATE card_orders SET status='issued'").run();
        vi.spyOn(s.deps, 'wakeCardOperator').mockRejectedValueOnce(new Error('offline'));
        expect((await s.refund()).status).toBe(500);
        expect((await s.refund()).status).toBe(200);
        expect(await s.state()).toMatchObject({ status: 'void_pending' });
        const send = vi.fn(async () => { s.ticket.status = 'voided'; return 'success' as const; });
        const sign = async () => ({ hash: 'local-void', send });
        await s.operate(sign);
        await s.operate(sign);
        expect(send).toHaveBeenCalledOnce();
        expect(await s.state()).toMatchObject({ status: 'voided' });
        expect(await s.debits()).toEqual([{ amount_minor: -26351, currency: 'TRY' }]);
    });

    it('matches early refunds after the sale without letting another payment claim the order', async () => {
        const s = await tryCheckout();
        await s.refund({ paymentId: 9 }, 'wrong-early');
        expect(await s.state()).toMatchObject({ status: 'created', provider_payment_id: null });
        await s.refund();
        expect(await s.debits()).toEqual([]);
        await s.sale();
        expect(await s.state()).toMatchObject({ status: 'cancelled', provider_payment_id: '1536331075' });
        expect(await s.debits()).toEqual([{ amount_minor: -26351, currency: 'TRY' }]);
    });

    it('rolls back interrupted sales and reversals and accepts a different delivery on retry', async () => {
        const s = await tryCheckout();
        await s.db.prepare(`CREATE TRIGGER fail_sale BEFORE UPDATE OF status ON card_orders
            WHEN NEW.status='paid' BEGIN SELECT RAISE(ABORT, 'offline'); END`).run();
        expect((await s.sale()).status).toBe(500);
        expect(await s.db.prepare('SELECT 1 FROM card_ledger').first()).toBeNull();
        await s.db.prepare('DROP TRIGGER fail_sale').run();
        await s.sale({}, 'sale-retry');
        expect(s.wakes()).toBe(1);
        await s.db.prepare("UPDATE card_orders SET pending_tx_hash='issuing'").run();
        await s.db.prepare(`CREATE TRIGGER fail_close BEFORE UPDATE OF status ON card_orders
            WHEN NEW.status='void_pending' BEGIN SELECT RAISE(ABORT, 'offline'); END`).run();
        expect((await s.refund()).status).toBe(500);
        expect(await s.debits()).toEqual([]);
        await s.db.prepare('DROP TRIGGER fail_close').run();
        await Promise.all([s.refund(), s.refund({}, 'refund-parallel')]);
        expect(await s.state()).toMatchObject({ status: 'void_pending', pending_tx_hash: 'issuing' });
        expect(await s.debits()).toEqual([{ amount_minor: -26351, currency: 'TRY' }]);
        expect(s.wakes()).toBe(2);
    });

    it.each([
        { amount: '263.50' }, { amount: '263.52' }, { amount: '5' }, { currency: 'USD' },
        { transactionCurrency: 'EUR' }, { paymentCurrency: 'USD' }, { paymentId: 7 }, { offerId: 'S229081230_GB' },
        { paymentGateway: 'paypal' }, { customerId: 7 }, { customerExternalId: 'f'.repeat(32) },
    ])('keeps the ticket when the refund differs: %j', async changes => {
        const s = await tryCheckout();
        await s.sale();
        expect((await s.refund(changes)).status).toBe(200);
        expect(await s.state()).toMatchObject({ status: 'paid' });
        expect(await s.debits()).toEqual([]);
    });

    it.each([
        { merchantOfRecord: 'Publisher' }, { paymentGateway: 'external' }, { transactionCurrency: undefined },
        { transactionPriceInclTax: undefined }, { transactionCurrency: 'USD' }, { applicableTax: 1 },
        { transactionDate: NOW / 1000 + 10 },
    ])('requires a reliable original charge: %j', async changes => {
        const s = await tryCheckout();
        await s.sale(changes);
        await s.refund();
        expect(await s.state()).toMatchObject({ status: 'paid' });
        expect(await s.debits()).toEqual([]);
    });

    it.each([{ paymentGateway: 'paypal' }, { transactionPriceInclTax: '260' }, { transactionDate: 1628085831 }])(
        'holds conflicting signed sales for review: %j', async changes => {
            const s = await tryCheckout();
            await s.sale();
            await s.sale(changes, 'second-sale');
            await s.refund();
            expect(await s.debits()).toEqual([]);
        });

    it('matches a tax-inclusive charge across short and full offer IDs even with simultaneous deliveries', async () => {
        const s = await tryCheckout();
        const responses = await Promise.all([
            s.sale({ offerId: 'S229081230', transactionPriceExclTax: '219.59', applicableTax: '43.92' }),
            s.refund(),
        ]);
        expect(responses.map(r => r.status)).toEqual([200, 200]);
        expect(await s.state()).toMatchObject({ status: 'cancelled' });
        expect(await s.debits()).toEqual([{ amount_minor: -26351, currency: 'TRY' }]);
    });

    it.each([
        "DELETE FROM card_ledger WHERE kind='sale'",
        "UPDATE card_events SET currency='EUR' WHERE kind='purchase'",
        "UPDATE card_orders SET provider_customer_id=NULL",
        "UPDATE card_events SET provider_customer_id=NULL WHERE kind='purchase'",
        "UPDATE card_orders SET charged_currency='EUR'",
        "INSERT INTO card_ledger SELECT provider, 'second', order_id, kind, amount_minor, currency, publication_id, creator_id, occurred_at_ms, NULL FROM card_ledger",
    ])('requires a single consistent authenticated sale: %s', async sql => {
        const s = await tryCheckout();
        await s.sale();
        await s.db.prepare(sql).run();
        await s.refund();
        expect(await s.state()).toMatchObject({ status: 'paid' });
        expect(await s.debits()).toEqual([]);
    });

    it('does not sum partial returns or disregard conflicting refund evidence', async () => {
        const s = await tryCheckout();
        await s.sale();
        await s.refund({ amount: '200' });
        await s.refund({ amount: '63.51' }, 'refund-rest');
        await s.refund({}, 'refund-full');
        expect(await s.debits()).toEqual([]);
    });

    it('allows an incomplete sale to be reconciled manually after a signed charge update', async () => {
        const s = await tryCheckout();
        await s.sale({ transactionPriceInclTax: undefined });
        await s.sale({}, 'complete-sale');
        await s.refund();
        expect(await s.debits()).toEqual([]);
        expect(await confirmTry(s)).toEqual({ outcome: 'applied' });
        expect(await s.state()).toMatchObject({ status: 'cancelled' });
    });

    async function confirmTry(s: Awaited<ReturnType<typeof tryCheckout>>) {
        const confirmation = await handle(new Request('https://pay.example/internal/card-events', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.env.REFUND_ADMIN_TOKEN },
            body: JSON.stringify({ provider_event_id: 'report:confirmed', kind: 'refund', provider_order_id: OFFER,
                provider_payment_id: '1536331075', currency: 'TRY', amount_minor: 26351, occurred_at_ms: NOW - 1000 }),
        }), s.env, s.deps);
        return confirmation.json();
    }

    it('checks the evidence again when reserving the void hash', async () => {
        const s = await tryCheckout();
        await s.sale();
        await s.db.prepare("UPDATE card_orders SET status='issued'").run();
        await s.refund({ currency: 'TRY' });
        expect(await s.state()).toMatchObject({ status: 'void_pending' });
        const send = vi.fn(async () => 'success' as const);
        const sign = vi.fn<SignCall>(async () => {
            await s.refund({ amount: 1 }, 'conflict');
            return { hash: 'void-local', send };
        });
        await s.operate(sign);
        await s.operate(sign);
        expect(sign).toHaveBeenCalledOnce();
        expect(send).not.toHaveBeenCalled();
        expect(await s.state()).toMatchObject({ status: 'void_pending', pending_tx_hash: null });
        // A matching authorized statement can still confirm the same debit after a conflict.
        expect(await confirmTry(s)).toEqual({ outcome: 'duplicate' });
        await s.operate(sign);
        expect(send).toHaveBeenCalledOnce();
        expect(await s.debits()).toEqual([{ amount_minor: -26351, currency: 'TRY' }]);
    });

    it('reconciles a watched TRY ticket once when only the operator report confirms the full refund', async () => {
        vi.stubGlobal('fetch', cleengFetch().fetcher);
        const s = service();
        const order = await (await s.open('TR')).json() as Record<string, string>;
        const sale = transactionCreated({ customerExternalId: order.order_id, transactionCountry: 'TR', transactionCurrency: 'TRY',
            transactionPriceInclTax: '263.51', transactionPriceExclTax: '263.51', applicableTax: 0, taxRate: '0.0000' });
        await handle(await signed(sale), s.env, s.deps);
        expect(await s.db.prepare('SELECT status, gross_minor, currency, charged_minor, charged_currency FROM card_orders').first())
            .toEqual({ status: 'paid', gross_minor: 500, currency: 'USD', charged_minor: 26351, charged_currency: 'TRY' });
        await s.db.prepare("UPDATE card_orders SET status='issued', issue_tx_hash='local-issue'").run();
        const ticket = { ticket_id: order.ticket_id, rail: 'card', status: 'watched', card: { payment_reference_hmac: order.payment_reference_hmac } };
        const send = vi.fn(async () => { ticket.status = 'voided'; return 'success' as const; });
        const sign = vi.fn<SignCall>(async () => ({ hash: 'local-void', send }));
        const operate = () => runCardOperator({
            db: s.db, view: async <T,>() => ticket as T, now: s.deps.now, contractId: 'market.testnet',
            sign, txStatus: async () => 'unknown', expiredWithoutTicket: async () => false,
        });
        // Legacy sales have the charge on the order but no signed payment evidence on the event.
        await s.db.prepare("UPDATE card_events SET provider_payment_id=NULL WHERE kind='purchase'").run();
        const refund = await signed(paymentRefunded({ amount: '263.51' }), { deliveryId: 'try-refund-1' });
        expect((await handle(refund, s.env, s.deps)).status).toBe(200);
        const report = async (id: string, changes = {}) => (await handle(new Request('https://pay.example/internal/card-events', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.env.REFUND_ADMIN_TOKEN },
            body: JSON.stringify({ provider_event_id: 'report:' + id, kind: 'refund', provider_order_id: OFFER,
                provider_payment_id: '1536331075', currency: 'TRY', amount_minor: 26351, occurred_at_ms: NOW, ...changes }),
        }), s.env, s.deps)).json();
        expect(await report('partial', { amount_minor: 26350 })).toEqual({ outcome: 'review_required' });
        expect(await report('other-currency', { currency: 'USD' })).toEqual({ outcome: 'review_required' });
        expect(await report('other-payment', { provider_payment_id: '1' })).toEqual({ outcome: 'unknown_order' });
        await operate();
        expect(sign).not.toHaveBeenCalled();
        expect(await s.db.prepare("SELECT 1 FROM card_ledger WHERE kind<>'sale'").first()).toBeNull();

        expect(await report('full')).toEqual({ outcome: 'applied' });
        await operate();
        expect(await report('full')).toEqual({ outcome: 'duplicate' });
        await operate();
        expect(sign).toHaveBeenCalledExactlyOnceWith('void_card_ticket', { ticket_id: order.ticket_id, reason: 'refund' }, 0n);
        expect(send).toHaveBeenCalledOnce();
        expect(await s.db.prepare('SELECT status FROM card_orders').first()).toEqual({ status: 'voided' });
        expect((await s.db.prepare("SELECT amount_minor, currency FROM card_ledger WHERE kind='refund'").all()).results)
            .toEqual([{ amount_minor: -26351, currency: 'TRY' }]);
    });

    it('never infers a missing historical charge from the USD offer price', async () => {
        vi.stubGlobal('fetch', cleengFetch().fetcher);
        const creator = 'c'.repeat(64);
        const reader = 'r'.repeat(40);
        const s = service({ CARD_EARNINGS_TOKEN: reader }, creator);
        const order = await (await s.open()).json() as Record<string, string>;
        await handle(await signed(transactionCreated({ customerExternalId: order.order_id, transactionPriceInclTax: null })), s.env, s.deps);
        await s.db.prepare("UPDATE card_orders SET status='issued'").run();
        const read = await handle(new Request('https://pay.example/internal/card-earnings', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + reader },
            body: JSON.stringify({ market: 'market.testnet', creator }),
        }), s.env, s.deps);
        expect(await read.json()).toMatchObject({ items: [{ cards: 1, earnings: 'review' }] });
        const refund = await handle(new Request('https://pay.example/internal/card-events', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.env.REFUND_ADMIN_TOKEN },
            body: JSON.stringify({ provider_event_id: 'report:legacy', kind: 'refund', provider_order_id: OFFER,
                provider_payment_id: '1536331075', amount_minor: 500, currency: 'USD', occurred_at_ms: NOW }),
        }), s.env, s.deps);
        expect(await refund.json()).toEqual({ outcome: 'review_required' });
        expect(await s.db.prepare('SELECT status FROM card_orders').first()).toEqual({ status: 'issued' });
    });
});
