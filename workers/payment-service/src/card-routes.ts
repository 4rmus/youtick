// Card path (roadmap E8) HTTP routes. Public: open an order, sign it, read its state. Provider:
// one webhook endpoint the adapter authenticates. Internal (operator tool token): list orders and
// the ledger, and apply an event taken from a provider report (chargebacks have no webhook).
import { openUploadOrder, uploadOrderStatus } from './card-uploads';
import { readCardEarnings, recordCardCosts } from './card-earnings';
import { recordPayout, recordSettlement } from './card-payouts';
import { applyCardEvent, validCardEvent, type CardEvent } from './card-events';
import { createCardOrder, parseDevice, parseOrderRequest, publicOrderView, signCardOrder, type CardOrderRow } from './card-orders';
import type { CardProvider } from './card-provider';
import type { CardConfig, PaymentConfig } from './env';
import type { View } from './market';

export interface CardContext {
    db: D1Database;
    view: View;
    provider: CardProvider;
    config: PaymentConfig;
    card: CardConfig;
    nowMs: number;
    /** The buyer's country from the request's IP (Cloudflare `cf.country`); passed to the provider only. */
    country: string | null;
    /** Wakes the card operator after an order became payable or voidable. */
    uploadOperatorReady: () => Promise<boolean>;
    wake: () => Promise<void>;
}

const ERRORS: Record<string, number> = {
    report_conflict: 409,
    settlement_mismatch: 409, payout_mismatch: 409, approval_mismatch: 409, cost_report_mismatch: 409, report_unavailable: 503,
    upload_unavailable: 503, invalid_request: 400, invalid_signature: 400, signature_expired: 400, signature_expiry_too_far: 400, invalid_event: 400,
    publication_not_found: 404, card_order_not_found: 404, publication_not_available: 409, price_below_minimum: 409,
    price_not_whole_cents: 409, ticket_exists: 409, ticket_key_used: 409, purchase_pending: 409, card_order_closed: 409,
    invalid_webhook: 401, buyer_country_unknown: 403, rpc_unavailable: 503, provider_unavailable: 503,
};

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return Response.json(value, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

export function cardError(error: unknown, headers: Record<string, string> = {}): Response {
    const code = error instanceof Error ? error.message : '';
    if (ERRORS[code]) return json({ error: code }, ERRORS[code], headers);
    console.error(JSON.stringify({ event: 'card_request_failed' }));
    return json({ error: 'internal_error' }, 500, headers);
}

export function isCardPublicPath(pathname: string): boolean {
    return /^\/v1\/card-uploads(\/[0-9a-f]{32}(\/cancel)?)?$/.test(pathname)
        || pathname === '/v1/card-orders' || /^\/v1\/card-orders\/[0-9a-f]{32}(\/device|\/checkout)?$/.test(pathname);
}

/** Public routes; origin, CORS and rate limit are checked by the caller. */
export async function handleCardPublic(request: Request, url: URL, body: Record<string, unknown> | null, context: CardContext, cors: Record<string, string>): Promise<Response> {
    try {
        if (request.method === 'POST' && url.pathname === '/v1/card-uploads') {
            return json(await openUploadOrder(context, body ?? {}), 201, cors);
        }
        const cancel = /^\/v1\/card-uploads\/([0-9a-f]{32})\/cancel$/.exec(url.pathname);
        if (cancel && request.method === 'POST') {
            // Never abandon a sale already bound by a webhook, even before it moves to paid.
            await context.db.prepare(`UPDATE card_orders SET status = 'cancelled', updated_at_ms = ?
                WHERE order_id = ? AND upload_request IS NOT NULL AND status = 'awaiting_payment' AND provider_payment_id IS NULL`)
                .bind(context.nowMs, cancel[1]).run();
            return json(await uploadOrderStatus(context, cancel[1]), 200, cors);
        }
        const upload = /^\/v1\/card-uploads\/([0-9a-f]{32})$/.exec(url.pathname);
        if (upload && request.method === 'GET') return json(await uploadOrderStatus(context, upload[1]), 200, cors);
        if (request.method === 'POST' && url.pathname === '/v1/card-orders') {
            const { order, checkout } = await createCardOrder({
                db: context.db, view: context.view, provider: context.provider, contractId: context.config.marketContractId,
                referenceSecret: context.card.referenceSecret, nowMs: context.nowMs, country: context.country,
            }, parseOrderRequest(body ?? {}));
            return json({ ...publicOrderView(order), ...(checkout ? { checkout } : {}) }, 201, cors);
        }
        const match = /^\/v1\/card-orders\/([0-9a-f]{32})(\/device|\/checkout)?$/.exec(url.pathname);
        if (match && request.method === 'POST' && match[2] === '/checkout') {
            // The provider's session is short-lived; an open order gets a new one, never a stored one.
            const order = await context.db.prepare(`SELECT * FROM card_orders WHERE order_id = ? AND upload_request IS NULL`).bind(match[1]).first<CardOrderRow>();
            if (!order) throw new Error('card_order_not_found');
            if (!['created', 'awaiting_payment'].includes(order.status)) throw new Error('card_order_closed');
            if (!context.provider.checkoutSession) throw new Error('provider_unavailable');
            const checkout = await context.provider.checkoutSession(order.order_id, order.provider_order_id);
            return json({ ...publicOrderView(order), checkout }, 200, cors);
        }
        if (match && request.method === 'POST' && match[2] === '/device') {
            const order = await signCardOrder({ db: context.db, contractId: context.config.marketContractId, network: context.config.network, nowMs: context.nowMs },
                match[1], parseDevice(body ?? {}));
            // A paid order that waited for a fresh signature can be issued now.
            if (order.status === 'paid') await context.wake();
            return json(publicOrderView(order), 200, cors);
        }
        if (match && request.method === 'GET' && !match[2]) {
            const order = await context.db.prepare(`SELECT * FROM card_orders WHERE order_id = ? AND upload_request IS NULL`).bind(match[1]).first<CardOrderRow>();
            if (!order) throw new Error('card_order_not_found');
            return json(publicOrderView(order), 200, cors);
        }
    } catch (error) {
        return cardError(error, cors);
    }
    return json({ error: 'method_not_allowed' }, 405, cors);
}

/**
 * The provider's webhook. A delivery that fails authentication gets 401, which the provider does
 * not retry; a storage or RPC failure gets 500, which it does.
 */
export async function handleCardWebhook(request: Request, context: CardContext): Promise<Response> {
    let events: CardEvent[];
    try {
        events = await context.provider.parseWebhook(request);
    } catch (error) {
        if (error instanceof Error && error.message === 'invalid_webhook_payload') return json({ error: error.message }, 422);
        return json({ error: 'invalid_webhook' }, 401);
    }
    try {
        let wake = false;
        for (const event of events) {
            const outcome = await applyCardEvent(context.db, context.provider.name, event, context.nowMs);
            // Only fixed codes are logged: no provider ids, amounts or customer fields.
            console.log(JSON.stringify({ event: 'card_event', kind: event.kind, outcome }));
            if (outcome === 'applied') wake = true;
        }
        if (wake) await context.wake();
        return json({ received: events.length });
    } catch (error) {
        return cardError(error);
    }
}

function parseReportEvent(body: Record<string, unknown>): CardEvent {
    const event = {
        providerEventId: body.provider_event_id, kind: body.kind, providerOrderId: body.provider_order_id,
        amountMinor: body.amount_minor, currency: body.currency, occurredAtMs: body.occurred_at_ms,
    } as CardEvent;
    if ('provider_payment_id' in body) {
        if (typeof body.provider_payment_id !== 'string' || !/^[1-9][0-9]{0,19}$/.test(body.provider_payment_id)) throw new Error('invalid_event');
        event.providerPaymentId = body.provider_payment_id;
    }
    if ('dispute_id' in body) {
        if (!event.providerPaymentId || !['chargeback_opened', 'chargeback_won'].includes(event.kind)
            || typeof body.dispute_id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(body.dispute_id)) throw new Error('invalid_event');
        event.disputeId = body.dispute_id;
    }
    if (Object.keys(body).filter(key => key !== 'provider_payment_id' && key !== 'dispute_id').sort().join(',') !== 'amount_minor,currency,kind,occurred_at_ms,provider_event_id,provider_order_id'
        || !validCardEvent(event) || !String(event.providerEventId).startsWith('report:') || event.kind === 'purchase') {
        throw new Error('invalid_event');
    }
    return event;
}

/** Internal routes behind the operator tool token (checked by the caller). */
export async function handleCardInternal(request: Request, url: URL, readBody: () => Promise<Record<string, unknown>>, context: CardContext): Promise<Response> {
    try {
        if (request.method === 'POST' && url.pathname === '/internal/card-costs') {
            return json({ outcome: await recordCardCosts(context.db, context.provider.name, await readBody()) });
        }
        if (request.method === 'POST' && url.pathname === '/internal/card-earnings') {
            const body = await readBody();
            const { creator, market } = body;
            if (Object.keys(body).length !== 2 || typeof creator !== 'string' || !/^[0-9a-f]{64}$/.test(creator)
                || market !== context.config.marketContractId) throw new Error('invalid_request');
            return json({ creator, market, ...await readCardEarnings(context.db, context.provider.name, creator) });
        }
        if (request.method === 'POST' && (url.pathname === '/internal/card-settlements' || url.pathname === '/internal/card-payouts')) {
            const { market, ...body } = await readBody();
            if (market !== context.config.marketContractId) throw new Error('invalid_request');
            const record = url.pathname === '/internal/card-settlements' ? recordSettlement : recordPayout;
            return json({ outcome: await record(context.db, context.provider.name, body, context.nowMs) });
        }
        if (request.method === 'GET' && url.pathname === '/internal/card-orders') {
            const status = url.searchParams.get('status') ?? 'paid';
            const after = Number(url.searchParams.get('after') ?? '0');
            const afterId = url.searchParams.get('after_id');
            if (afterId !== null && !/^[0-9a-f]{32}$/.test(afterId)) throw new Error('invalid_request');
            if (!['created', 'awaiting_payment', 'paid', 'issued', 'void_pending', 'voided', 'cancelled'].includes(status) || !Number.isSafeInteger(after)) {
                throw new Error('invalid_request');
            }
            const result = await context.db.prepare(`SELECT order_id, provider, provider_order_id, payment_reference_hmac, publication_id, creator_id,
                upload_request IS NOT NULL AS is_upload, ticket_id, consent_version, gross_minor, currency, status, void_reason, pending_tx_hash, issue_tx_hash, void_tx_hash, attempts, last_error,
                charged_minor, charged_currency, (upload_request IS NULL AND EXISTS (SELECT 1 FROM card_events e
                    WHERE e.order_id=card_orders.order_id AND e.outcome IN ('review_required','processing')
                    AND (e.kind='purchase' OR card_orders.status NOT IN ('voided','cancelled')
                        OR (e.amount_minor=card_orders.charged_minor AND e.currency=card_orders.charged_currency)))) AS finance_review,
                created_at_ms, updated_at_ms, paid_at_ms FROM card_orders
                WHERE status=? AND (created_at_ms > ? OR (created_at_ms=? AND order_id>?))
                ORDER BY created_at_ms, order_id LIMIT 100`).bind(status, after, after, afterId).all();
            return json({ orders: result.results ?? [] });
        }
        if (request.method === 'GET' && url.pathname === '/internal/card-ledger') {
            const result = await context.db.prepare(`SELECT l.*, o.charged_minor, o.charged_currency, o.upload_request IS NOT NULL AS is_upload
                FROM card_ledger l JOIN card_orders o USING (order_id) ORDER BY l.occurred_at_ms LIMIT 10001`).all();
            const entries = result.results ?? [];
            // The operator tool refuses a partial ledger rather than reconcile against it.
            if (entries.length > 10_000) return json({ error: 'ledger_too_large' }, 507);
            return json({ entries });
        }
        if (request.method === 'POST' && url.pathname === '/internal/card-events') {
            // Refunds and chargebacks read from the provider's refunds report by the operator.
            const outcome = await applyCardEvent(context.db, context.provider.name, parseReportEvent(await readBody()), context.nowMs);
            if (outcome === 'applied') await context.wake();
            return json({ outcome });
        }
    } catch (error) {
        return cardError(error);
    }
    return json({ error: 'not_found' }, 404);
}
