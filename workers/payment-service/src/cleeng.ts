// Each youtick order gets its own `vod` offer at the
// order's price and the offer id is the provider order id: `transactionCreated` and
// `paymentRefunded` both name the offer. Each order also gets its own customer under an `.invalid`
// address (`<order id>@buyers.youtick.invalid`, externalId = order id), so youtick never sends or
// stores a buyer's e-mail and no ticket is tied to a person. The buyer pays in Cleeng's hosted
// checkout with that customer's short-lived session, which goes to the browser and is not stored.
import { cardCurrencies } from '../../../protocol/youtick-market-v2/card-earnings';
import type { CardEvent } from './card-events';
import { verifyCleengSignature, type CardProvider, type CheckoutSession } from './card-provider';

export const CLEENG_HOSTS = {
    sandbox: { core: 'https://api.sandbox.cleeng.com/3.1', mediastore: 'https://mediastoreapi-sandbox.cleeng.com' },
    production: { core: 'https://api.cleeng.com/3.1', mediastore: 'https://mediastoreapi.cleeng.com' },
} as const;

export interface CleengConfig {
    environment: keyof typeof CLEENG_HOSTS;
    /** The broadcaster id every webhook envelope must name. */
    publisherId: string;
    /** Secret. `X-Publisher-Token` for the Core and MediaStore APIs. */
    publisherToken: string;
    /** Secret. The endpoint's signing secret (`whsec_…`). */
    webhookSecret: string;
}

const OFFER_ID = /^[A-Z][0-9]{6,12}(_[A-Z]{2})?$/;
// The signed USD offer is a subtotal. Cleeng adds local taxes for the buyer at checkout.
const USD_BASE_COUNTRY = 'US';
const DELIVERY_ID = /^[A-Za-z0-9-]{8,64}$/;
const COUNTRY = /^[A-Z]{2}$/;
/** Never a real country: unknown, Tor and Cloudflare's own codes. */
const NOT_A_COUNTRY = new Set(['XX', 'T1', 'A1', 'A2', 'O1', 'EU', 'AP']);
/** Preserve the notice as received, even when its matching sale proves the currency. */
export const UNKNOWN_CURRENCY = 'XXX';
const REQUEST_TIMEOUT_MS = 10_000;

function fail(code: string): never {
    throw new Error(code);
}

function rejectWebhook(reason: 'signature' | 'delivery' | 'publisher' | 'json' | 'data' | 'offer_id' | 'offer_price' | 'offer_currency' | 'customer' | 'payment' | 'refund_amount' | 'refund_currency'): never {
    console.warn(JSON.stringify({ event: 'card_webhook_rejected', reason }));
    fail(['signature', 'delivery', 'publisher'].includes(reason) ? 'invalid_webhook' : 'invalid_webhook_payload');
}

function numericId(value: unknown): string | null {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
    return typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) ? value : null;
}

export function buyerEmail(orderId: string): string {
    return `${orderId}@buyers.youtick.invalid`;
}

/** A Cleeng amount (major units, number or string such as "10.0000") as whole minor units, or null. */
export function minorUnits(value: unknown): number | null {
    const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
    const match = /^([0-9]{1,9})(?:\.([0-9]{1,6}))?$/.exec(text);
    if (!match) return null;
    const fraction = (match[2] ?? '').padEnd(6, '0');
    // Only whole cents: a fraction of a cent is a mapping error, not a rounding question.
    if (fraction.slice(2) !== '0000') return null;
    return Number(match[1]) * 100 + Number(fraction.slice(0, 2));
}

function seconds(value: unknown, fallbackMs: number): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value * 1000 : fallbackMs;
}

export function cleengProvider(config: CleengConfig, options: { fetcher?: typeof fetch; now?: () => number } = {}): CardProvider {
    const hosts = CLEENG_HOSTS[config.environment];
    const fetcher = options.fetcher ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    const now = options.now ?? Date.now;

    async function call<T>(url: string, body: unknown): Promise<T> {
        let response: Response;
        try {
            response = await fetcher(url, {
                method: 'POST', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), body: JSON.stringify(body),
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Publisher-Token': config.publisherToken },
            });
        } catch {
            fail('provider_unavailable');
        }
        if (!response.ok) {
            // The status alone: Cleeng's error body may echo customer fields.
            console.error(JSON.stringify({ event: 'cleeng_request_failed', path: new URL(url).pathname.replace(/[0-9]+/g, ':n'), status: response.status }));
            fail('provider_unavailable');
        }
        try {
            return await response.json() as T;
        } catch {
            fail('provider_unavailable');
        }
    }

    async function session(orderId: string): Promise<CheckoutSession> {
        const auth = await call<{ responseData?: { jwt?: unknown; refreshToken?: unknown } }>(`${hosts.mediastore}/sso/auths`, { email: buyerEmail(orderId) });
        const jwt = auth.responseData?.jwt;
        const refreshToken = auth.responseData?.refreshToken;
        if (typeof jwt !== 'string' || typeof refreshToken !== 'string' || jwt.length > 4_096 || refreshToken.length > 4_096) fail('provider_unavailable');
        return { provider: 'cleeng', environment: config.environment, publisher_id: config.publisherId, jwt, refresh_token: refreshToken };
    }

    return {
        name: 'cleeng',

        async createOrder(input) {
            if (!COUNTRY.test(input.country ?? '') || NOT_A_COUNTRY.has(input.country!)) fail('buyer_country_unknown');
            if (!Number.isSafeInteger(input.grossMinor) || input.grossMinor <= 0 || input.currency !== 'USD') fail('invalid_request');
            const offer = await call<{ id?: unknown; longId?: unknown; price?: { amount?: unknown; currency?: unknown; taxIncluded?: unknown } }>(`${hosts.core}/offers`, {
                title: input.upload ? 'YouTick video upload and processing' : `youtick ticket ${input.publicationId}`.slice(0, 70),
                type: 'vod',
                countryCode: USD_BASE_COUNTRY,
                price: { amount: input.grossMinor / 100, currency: input.currency },
                // Access is the ticket on NEAR; Cleeng's own entitlement is not used. The documented
                // minimum unit for `vod` is an hour.
                entitlement: { duration: { periodUnit: 'hour', amount: 1 } },
                externalProperties: input.upload ? { order_id: input.orderId, job_id: input.publicationId, purpose: 'upload' } : { order_id: input.orderId, publication_id: input.publicationId },
            });
            if (typeof offer.id !== 'string' || !OFFER_ID.test(offer.id)) fail('provider_unavailable');
            const fullId = `${offer.id.split('_')[0]}_${USD_BASE_COUNTRY}`;
            if (offer.longId !== fullId || (offer.id.includes('_') && offer.id !== fullId)) fail('provider_unavailable');
            if (offer.price?.taxIncluded !== false || offer.price.currency !== input.currency
                || minorUnits(offer.price.amount) !== input.grossMinor) fail('provider_unavailable');
            const customer = await call<{ data?: { id?: unknown; externalId?: unknown } }>(`${hosts.core}/customers`, {
                email: buyerEmail(input.orderId), externalId: input.orderId, locale: 'en_US', country: input.country, currency: input.currency,
            });
            const providerCustomerId = numericId(customer.data?.id);
            if (!providerCustomerId || (customer.data?.externalId != null && customer.data.externalId !== input.orderId)) fail('provider_unavailable');
            return { providerOrderId: fullId, providerCustomerId, checkout: { ...await session(input.orderId), offer_id: fullId } };
        },

        async checkoutSession(orderId, providerOrderId) {
            return { ...await session(orderId), offer_id: providerOrderId };
        },

        async parseWebhook(request) {
            const raw = await request.text();
            if (raw.length > 64 * 1024 || !await verifyCleengSignature(raw, request.headers.get('x-webhook-signature'), config.webhookSecret)) {
                rejectWebhook('signature');
            }
            const deliveryId = request.headers.get('x-webhook-delivery-id') ?? '';
            let envelope: { broadcasterId?: unknown; topic?: unknown; data?: Record<string, unknown> };
            try {
                envelope = JSON.parse(raw);
            } catch {
                rejectWebhook('json');
            }
            if (!DELIVERY_ID.test(deliveryId)) rejectWebhook('delivery');
            if (String(envelope?.broadcasterId) !== config.publisherId) rejectWebhook('publisher');
            if (typeof envelope.data !== 'object' || !envelope.data) rejectWebhook('data');
            if (envelope.topic !== 'transactionCreated' && envelope.topic !== 'paymentRefunded') return [];
            const data = envelope.data;
            const offerId = data.offerId;
            if (typeof offerId !== 'string' || !OFFER_ID.test(offerId)) rejectWebhook('offer_id');
            const providerCustomerId = numericId(data.customerId);
            const providerPaymentId = numericId(data.paymentId);
            if (!providerCustomerId) rejectWebhook('customer');
            if (!providerPaymentId) rejectWebhook('payment');
            // Older orders stored only the short ID. Never substitute one country suffix for another.
            const alternateProviderOrderId = offerId.includes('_') ? offerId.split('_')[0] : `${offerId}_${USD_BASE_COUNTRY}`;
            const customerOrderId = data.customerExternalId ?? undefined;
            if (customerOrderId !== undefined && (typeof customerOrderId !== 'string' || !/^[a-f0-9]{32}$/.test(customerOrderId))) rejectWebhook('customer');
            const base = { customerOrderId, providerEventId: `${deliveryId}:0`, providerOrderId: offerId, alternateProviderOrderId, providerCustomerId, providerPaymentId };
            const gateway = typeof data.paymentGateway === 'string' ? data.paymentGateway.toLowerCase() : '';
            const paymentGateway = ['adyen', 'paypal'].includes(gateway) ? gateway : undefined;
            if (envelope.topic === 'transactionCreated') {
                // The offer's own price and currency are what the ticket key signed; the charged
                // amount may be in the buyer's currency and include tax (transactionPriceInclTax).
                const amountMinor = minorUnits(data.offerPrice);
                const currency = typeof data.offerCurrency === 'string' ? data.offerCurrency : '';
                if (amountMinor === null || amountMinor <= 0) rejectWebhook('offer_price');
                if (!/^[A-Z]{3}$/.test(currency)) rejectWebhook('offer_currency');
                const gross = minorUnits(data.transactionPriceInclTax);
                const vat = minorUnits(data.applicableTax);
                const net = minorUnits(data.transactionPriceExclTax);
                const chargedCurrency = data.transactionCurrency;
                // An incomplete tax breakdown must not block an otherwise verified ticket purchase.
                const charge = gross && typeof chargedCurrency === 'string'
                    && cardCurrencies.includes(chargedCurrency)
                    ? { gross, vat: vat !== null && net && gross - vat === net ? vat : null, currency: chargedCurrency } : undefined;
                // Cleeng's self-service full refund rules cover one-time Merchant web payments.
                const eligible = typeof data.merchantOfRecord === 'string' && data.merchantOfRecord.toLowerCase() === 'cleeng'
                    && data.subscriptionPlanId == null && charge?.vat != null && (chargedCurrency !== currency || net === amountMinor)
                    && seconds(data.transactionDate, 0) > 0;
                return [{ ...base, kind: 'purchase', amountMinor, currency, charge,
                    paymentGateway: eligible ? paymentGateway : undefined,
                    occurredAtMs: seconds(data.transactionDate, now()) } satisfies CardEvent];
            }
            const amountMinor = minorUnits(data.amount);
            if (amountMinor === null || amountMinor <= 0) rejectWebhook('refund_amount');
            // Never treat an explicit invalid or inconsistent currency as an omitted field.
            const currencies = [data.currency, data.transactionCurrency, data.paymentCurrency, data.refundCurrency]
                .filter(value => value !== undefined);
            const currency = currencies.length ? currencies[0] : UNKNOWN_CURRENCY;
            if (typeof currency !== 'string' || currencies.some(value => value !== currency || !cardCurrencies.includes(currency))) {
                rejectWebhook('refund_currency');
            }
            return [{ ...base, kind: 'refund', paymentGateway, amountMinor, currency, occurredAtMs: now() } satisfies CardEvent];
        },
    };
}
