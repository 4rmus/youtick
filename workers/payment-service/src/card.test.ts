import { throttleDelay } from '../../../protocol/youtick-market-v2/rpc-backoff';
import { STREAM_PROFILE } from '../../../protocol/paid-media-v1/stream';
import { KeyPair } from 'near-api-js';
import vectors from '../../../protocol/youtick-market-v2/golden-vectors.json';
import { describe, expect, it } from 'vitest';
import type { CardEvent } from './card-events';
import { readCardEarnings, recordCardCosts } from './card-earnings';
import { applyCardEvent } from './card-events';
import { MAX_SEND_ATTEMPTS, RESERVE_HEADROOM_REFUSAL, outcomeOf, runCardOperator, type SendOutcome, type SignCall, type TxStatus } from './card-operator';
import { cardPurchaseMessage, paymentReferenceHmac, ticketIdOf } from './card-orders';
import { verifyCleengSignature, type CardProvider } from './card-provider';
import { cardConfig } from './env';
import { handle, type Env } from './index';
import { rpcView, TemporaryRpcError, type View } from './market';
import { sqliteD1 } from './test-support/sqlite-d1.mjs';

const MARKET = 'v2-market-261007.youtick-dev-v3.testnet';
const ORIGIN = 'http://localhost:3000';
const NOW = 1_792_005_000_000;
const ADMIN_TOKEN = 'a'.repeat(40);
const SECRET = vectors.fixture.payment_reference_key_hex;
const TX = '9DnzFAJjxjX2xsi6K3ZbESRUjp2RKxvLu45ntYAUzngf';

const vatKey = KeyPair.fromRandom('ed25519');
const operatorKey = KeyPair.fromRandom('ed25519');
const sessionKey = KeyPair.fromRandom('ed25519').getPublicKey().toString();
const CERT = 'c'.repeat(64);
const CONSENT = 'instant-access-en-2026-10-18';

function b64(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes));
}

interface ChainTicket { ticket_id: string; rail: string; status: string; card: { payment_reference_hmac: string } }

function harness(options: { price?: string; cardEnabled?: boolean; provider?: boolean } = {}) {
    const db = sqliteD1();
    const jobs = new Map<string, Record<string, unknown>>();
    const tickets = new Map<string, ChainTicket>();
    const events: CardEvent[][] = [];
    let wakes = 0;
    let orderCount = 0;
    const view: View = async <T,>(_contract: string, method: string, args: Record<string, unknown>) => {
        if (method === 'get_media_job') return (jobs.get(String(args.job_id)) ?? null) as T;
        if (method === 'get_card_upload_fee') return '550' as T;
        if (method === 'get_publication') {
            return { ...STREAM_PROFILE, publication_id: 'lp-job', price_usdc: options.price ?? '5000000', availability: 'ACTIVE', creator_id: 'creator.testnet' } as T;
        }
        if (method === 'get_ticket') return (tickets.get(String(args.ticket_id)) ?? null) as T;
        throw new Error(`unexpected ${method}`);
    };
    const provider: CardProvider = {
        name: 'test',
        createOrder: async (input) => ({ providerOrderId: `po-${++orderCount}`, providerCustomerId: input.upload ? '2' : undefined }),
        parseWebhook: async (request) => {
            if (request.headers.get('x-test-signature') !== 'ok') throw new Error('invalid_webhook');
            return events.shift() ?? [];
        },
    };
    const env: Env = {
        PAYMENT_SERVICE_ENABLED: 'true', NEAR_NETWORK: 'testnet', NEAR_RPC_URL: 'https://rpc.example', MARKET_V2_CONTRACT_ID: MARKET,
        VAT_POLICY: 'fixed-testnet', VAT_RATE_BPS: '2000', VAT_KEY_VERSION: '1', VAT_SIGNER_PRIVATE_KEY: vatKey.toString(),
        ALLOWED_ORIGINS: ORIGIN, REFUNDS: db, REFUND_ADMIN_TOKEN: ADMIN_TOKEN,
        CARD_PATH_ENABLED: options.cardEnabled === false ? 'false' : 'true', PAYMENT_OPERATOR_ID: 'v2-payments.testnet',
        PAYMENT_OPERATOR_PRIVATE_KEY: operatorKey.toString(), CARD_REFERENCE_SECRET: SECRET,
        CARD_OPERATOR: {} as DurableObjectNamespace,
    };
    const deps = {
        uploadOperatorReady: async () => true, view, now: () => NOW, cardProvider: options.provider === false ? undefined : provider,
        wakeCardOperator: async () => { wakes += 1; },
    };
    const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => handle(new Request(`https://pay.example${path}`, {
        method: init.method ?? 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }), env, deps);
    return { db, jobs, tickets, events, view, env, deps, call, wakes: () => wakes, orders: () => orderCount };
}

async function openOrder(h: ReturnType<typeof harness>, ticket = KeyPair.fromRandom('ed25519')) {
    const response = await h.call('/v1/card-orders', { body: { publication_id: 'lp-job', ticket_public_key: ticket.getPublicKey().toString(), consent_version: CONSENT } });
    return { response, ticket, order: await response.json() as Record<string, string> };
}

function signDevice(ticket: KeyPair, order: Record<string, string>, expiresAtMs = NOW + 50 * 60 * 1000) {
    const device = { session_public_key: sessionKey, certificate_sha256: CERT, expires_at_ms: String(expiresAtMs), signature: '' };
    const message = cardPurchaseMessage({
        network: 'testnet', contractId: MARKET, ticketId: order.ticket_id, device, publicationId: order.publication_id,
        paymentReferenceHmac: order.payment_reference_hmac, grossMinor: Number(order.gross_minor), currency: order.currency,
    });
    return { ...device, signature: b64(ticket.sign(new TextEncoder().encode(message)).signature) };
}

function purchase(id: string, providerOrderId: string, amountMinor = 500, currency = 'USD'): CardEvent {
    return { providerEventId: id, kind: 'purchase', providerOrderId, amountMinor, currency, occurredAtMs: NOW };
}

function chainSigner(h: ReturnType<typeof harness>, outcomes: SendOutcome[] = []): { sign: SignCall; sent: { method: string; args: Record<string, unknown>; deposit: bigint }[] } {
    const sent: { method: string; args: Record<string, unknown>; deposit: bigint }[] = [];
    const sign: SignCall = async (method, args, deposit) => ({
        hash: TX,
        send: async () => {
            sent.push({ method, args, deposit });
            const outcome = outcomes.shift() ?? 'success';
            if (outcome === 'failure' || outcome === 'reserve_exhausted') return outcome;
            if (method === 'issue_card_upload') {
                const request = args.request as Record<string, string>;
                h.jobs.set(request.job_id, { ...request, status: 'Authorized', fee_asset: 'CARD_USD', fee_amount: args.gross_minor, fee_quote_hash: args.payment_reference_hmac });
            } else if (method === 'void_card_upload') {
                h.jobs.get(String(args.job_id))!.status = 'Voided';
            } else if (method === 'issue_card_ticket') {
                const ticketId = await ticketIdOf(String(args.ticket_public_key));
                h.tickets.set(ticketId, { ticket_id: ticketId, rail: 'card', status: 'purchased', card: { payment_reference_hmac: String(args.payment_reference_hmac) } });
            } else {
                h.tickets.get(String(args.ticket_id))!.status = 'voided';
            }
            return outcome;
        },
    });
    return { sign, sent };
}

async function operate(h: ReturnType<typeof harness>, sign: SignCall, now = NOW, txStatus: TxStatus = async () => 'unknown',
    expiredWithoutTicket: (ticket: string, expiry: number) => Promise<boolean> = async () => false) {
    return runCardOperator({ db: h.db, view: h.view, sign, txStatus, contractId: MARKET, now: () => now, expiredWithoutTicket });
}

async function status(h: ReturnType<typeof harness>, orderId: string) {
    return h.db.prepare('SELECT status, last_error, attempts, issue_tx_hash, void_tx_hash, void_reason FROM card_orders WHERE order_id = ?')
        .bind(orderId).first<Record<string, unknown>>();
}

describe('card path protocol', () => {
    it('reproduces the golden payment reference and card_purchase message', async () => {
        const signature = vectors.ticket_signatures.card_purchase;
        expect(await paymentReferenceHmac(SECRET, vectors.fixture.card_payment_reference)).toBe(signature.fields.payment_reference_hmac);
        expect(await ticketIdOf(signature.signer_public_key)).toBe(signature.ticket_id);
        const device = vectors.card_ticket.issue_card_ticket_args.device;
        expect(cardPurchaseMessage({
            network: 'testnet', contractId: vectors.fixture.contract_id, ticketId: signature.ticket_id, device,
            publicationId: signature.fields.publication_id, paymentReferenceHmac: signature.fields.payment_reference_hmac,
            grossMinor: Number(signature.fields.gross_minor), currency: signature.fields.currency,
        })).toBe(signature.message);
    });

    it('checks a Cleeng-style signature over the raw body', async () => {
        const body = '{"topic":"transactionCreated"}';
        const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('s'.repeat(32)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        const header = b64(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))));
        expect(await verifyCleengSignature(body, header, 's'.repeat(32))).toBe(true);
        expect(await verifyCleengSignature(`${body} `, header, 's'.repeat(32))).toBe(false);
        expect(await verifyCleengSignature(body, null, 's'.repeat(32))).toBe(false);
    });
});

describe('card orders', () => {
    it('uses one final publication for both price and creator', async () => {
        const h = harness();
        const reads: string[] = [];
        h.deps.view = async (...args) => {
            reads.push(args[1]);
            return h.view(...args);
        };
        const { response, order } = await openOrder(h);
        expect(response.status).toBe(201);
        expect(reads).toEqual(['get_publication', 'get_ticket']);
        expect(h.orders()).toBe(1);
        expect(await h.db.prepare('SELECT creator_id, gross_minor FROM card_orders WHERE order_id = ?')
            .bind(order.order_id).first()).toMatchObject({ creator_id: 'creator.testnet', gross_minor: 500 });
    });

    it.each(['get_publication', 'get_ticket'])('retries only the unavailable %s before opening a single order', async method => {
        const h = harness();
        const reads: string[] = [];
        h.deps.view = rpcView('https://rpc.example', async (_url, init) => {
            const { params } = JSON.parse(String(init?.body));
            reads.push(params.method_name);
            if (params.finality !== 'final') return new Response(null, { status: 400 });
            if (params.method_name === method && reads.indexOf(method) === reads.length - 1) {
                return method === 'get_publication' ? new Response(null, { status: 429 })
                    : Response.json({ error: { name: 'INTERNAL_ERROR' } });
            }
            const value = await h.view(MARKET, params.method_name, JSON.parse(atob(params.args_base64)));
            return Response.json({ result: { result: [...new TextEncoder().encode(JSON.stringify(value))] } });
        });
        const { response, order } = await openOrder(h);
        expect(response.status).toBe(201);
        expect(reads).toEqual(['get_publication', method, 'get_ticket']);
        expect(order.gross_minor).toBe('500');
        expect(h.orders()).toBe(1);
    });

    it('recovers two short RPC interruptions with one shared budget and one provider order', async () => {
        const h = harness();
        const methods: string[] = [];
        h.deps.view = async (...args) => {
            methods.push(args[1]);
            if (methods.length <= 2) throw new TemporaryRpcError('upstream');
            return h.view(...args);
        };
        expect((await openOrder(h)).response.status).toBe(201);
        expect(methods).toEqual(['get_publication', 'get_publication', 'get_publication', 'get_ticket']);
        expect(h.orders()).toBe(1);
    });

    it('paces rate-limited reads and respects numeric and dated Retry-After values', () => {
        const delay = (value: string) => throttleDelay(new Response(null, { headers: { 'Retry-After': value } }));
        expect(delay('0')).toBeGreaterThanOrEqual(1000);
        expect(delay('2')).toBe(2000);
        expect(delay('unavailable')).toBeGreaterThanOrEqual(1000);
        expect(delay(new Date(Date.now() + 60_000).toUTCString())).toBeGreaterThan(55_000);
    });

    it('does not outpace a long RPC cooldown or create a provider order', async () => {
        const h = harness();
        let reads = 0;
        h.deps.view = rpcView('https://rpc.example', async () => {
            reads++;
            return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
        });
        expect((await openOrder(h)).response.status).toBe(503);
        expect(reads).toBe(1);
        expect(h.orders()).toBe(0);
    });

    it('never retries a malformed final result or opens checkout with it', async () => {
        const h = harness();
        let reads = 0;
        h.deps.view = rpcView('https://rpc.example', async () => {
            reads++;
            return Response.json({ result: { result: [256] } });
        });
        expect((await openOrder(h)).response.status).toBe(503);
        expect(reads).toBe(1);
        expect(h.orders()).toBe(0);
    });

    it('stops after three failed reads without opening a provider or local order', async () => {
        const h = harness();
        let reads = 0;
        h.deps.view = rpcView('https://rpc.example', async () => {
            reads++;
            return new Response(null, { status: 503 });
        });
        const { response, order } = await openOrder(h);
        expect(response.status).toBe(503);
        expect(order).toEqual({ error: 'rpc_unavailable' });
        expect(reads).toBe(3);
        expect(h.orders()).toBe(0);
        expect(await h.db.prepare('SELECT order_id FROM card_orders').first()).toBeNull();
    });

    it('refuses a ticket found on the second read before calling the provider', async () => {
        const h = harness();
        let attempts = 0;
        h.deps.view = async (...args) => {
            if (args[1] !== 'get_ticket') return h.view(...args);
            if (++attempts === 1) throw new TemporaryRpcError('node');
            return { ticket_id: args[2].ticket_id } as never;
        };
        const { response, order } = await openOrder(h);
        expect(response.status).toBe(409);
        expect(order).toEqual({ error: 'ticket_exists' });
        expect(attempts).toBe(2);
        expect(h.orders()).toBe(0);
    });

    it.each(['paid', 'issued', 'void_pending'])('blocks another checkout for a %s order awaiting final reads', async status => {
        const h = harness();
        const { ticket, order } = await openOrder(h);
        await h.db.prepare('UPDATE card_orders SET status = ? WHERE order_id = ?').bind(status, order.order_id).run();
        const repeated = await openOrder(h, ticket);
        expect(repeated.response.status).toBe(409);
        expect(repeated.order).toEqual({ error: 'purchase_pending' });
        expect(h.orders()).toBe(1);
    });

    it('never suggests another key after a provider reference collision', async () => {
        const h = harness();
        await openOrder(h);
        h.deps.cardProvider!.createOrder = async () => ({ providerOrderId: 'po-1' });
        expect((await openOrder(h)).order).toEqual({ error: 'purchase_pending' });
    });

    it('never retries a provider call after an uncertain response', async () => {
        const h = harness();
        let attempts = 0;
        h.deps.cardProvider!.createOrder = async () => {
            attempts++;
            throw new Error('provider_unavailable');
        };
        expect((await openOrder(h)).order).toEqual({ error: 'provider_unavailable' });
        expect(attempts).toBe(1);
        expect(await h.db.prepare('SELECT order_id FROM card_orders').first()).toBeNull();
    });

    it('stays off without the flag or a provider adapter', async () => {
        for (const h of [harness({ cardEnabled: false }), harness({ provider: false })]) {
            expect((await openOrder(h)).response.status).toBe(503);
            expect((await h.call('/webhooks/card', { body: {} })).status).toBe(503);
            expect((await h.call('/internal/card-orders', { method: 'GET', headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } })).status).toBe(503);
        }
    });

    it('prices the order from the chain in cents and binds the reference', async () => {
        const h = harness();
        const { response, ticket, order } = await openOrder(h);
        expect(response.status).toBe(201);
        expect(order).toMatchObject({ status: 'created', gross_minor: '500', currency: 'USD', needs_signature: true });
        expect(order.ticket_id).toBe(await ticketIdOf(ticket.getPublicKey().toString()));
        expect(order.payment_reference_hmac).toBe(await paymentReferenceHmac(SECRET, 'po-1'));
        // One order per ticket key.
        expect((await openOrder(h, ticket)).response.status).toBe(409);
    });

    it('needs the instant-access consent version and stores it on the order', async () => {
        const h = harness();
        const key = () => KeyPair.fromRandom('ed25519').getPublicKey().toString();
        for (const body of [
            { publication_id: 'lp-job', ticket_public_key: key() },
            { publication_id: 'lp-job', ticket_public_key: key(), consent_version: '' },
            { publication_id: 'lp-job', ticket_public_key: key(), consent_version: 'Instant Access' },
            { publication_id: 'lp-job', ticket_public_key: key(), consent_version: 'a'.repeat(65) },
            { publication_id: 'lp-job', ticket_public_key: key(), consent_version: true },
        ]) {
            const refused = await h.call('/v1/card-orders', { body });
            expect(refused.status).toBe(400);
            expect(await refused.json()).toEqual({ error: 'invalid_request' });
        }
        expect(await h.db.prepare(`SELECT count(*) AS n FROM card_orders`).first()).toMatchObject({ n: 0 });
        const { order } = await openOrder(h);
        expect(order).not.toHaveProperty('consent_version');
        expect(await h.db.prepare(`SELECT consent_version FROM card_orders WHERE order_id = ?`).bind(order.order_id).first())
            .toEqual({ consent_version: CONSENT });
    });

    it('refuses a price that is not whole cents and a ticket that exists', async () => {
        expect((await openOrder(harness({ price: '5000001' }))).order).toEqual({ error: 'price_not_whole_cents' });
        const h = harness();
        const ticket = KeyPair.fromRandom('ed25519');
        const id = await ticketIdOf(ticket.getPublicKey().toString());
        h.tickets.set(id, { ticket_id: id, rail: 'crypto', status: 'purchased', card: { payment_reference_hmac: '' } });
        expect((await openOrder(h, ticket)).response.status).toBe(409);
    });

    it('accepts only a valid card_purchase signature within one hour', async () => {
        const h = harness();
        const { ticket, order } = await openOrder(h);
        const path = `/v1/card-orders/${order.order_id}/device`;
        expect((await h.call(path, { body: signDevice(KeyPair.fromRandom('ed25519'), order) })).status).toBe(400);
        expect((await h.call(path, { body: signDevice(ticket, order, NOW + 61 * 60 * 1000) })).status).toBe(400);
        const signed = await h.call(path, { body: signDevice(ticket, order) });
        expect(signed.status).toBe(200);
        expect(await signed.json()).toMatchObject({ status: 'awaiting_payment', needs_signature: false });
        const read = await h.call(`/v1/card-orders/${order.order_id}`, { method: 'GET' });
        expect(await read.json()).toMatchObject({ status: 'awaiting_payment' });
    });
});

describe('card events and operator', () => {
    async function paidOrder(h: ReturnType<typeof harness>) {
        const { ticket, order } = await openOrder(h);
        await h.call(`/v1/card-orders/${order.order_id}/device`, { body: signDevice(ticket, order) });
        const providerOrderId = 'po-' + h.orders();
        h.events.push([purchase(`evt-${order.order_id}`, providerOrderId)]);
        const response = await h.call('/webhooks/card', { body: {}, headers: { 'x-test-signature': 'ok' } });
        return { ticket, order, providerOrderId, response };
    }

    it('rejects an unauthenticated webhook without changing anything', async () => {
        const h = harness();
        const { order } = await openOrder(h);
        h.events.push([purchase('evt-1', 'po-1')]);
        expect((await h.call('/webhooks/card', { body: {} })).status).toBe(401);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'created' });
    });

    it('drains independent tickets concurrently, never overlapping a single signer', async () => {
        const h = harness();
        for (let i = 0; i < 21; i++) await paidOrder(h);
        const chain = chainSigner(h);
        let active = 0, peak = 0, overlap = false;
        function lane(): SignCall {
            let busy = false;
            return async (...args) => {
                if (busy) overlap = true;
                busy = true;
                const call = await chain.sign(...args);
                return { hash: call.hash, send: async () => {
                    peak = Math.max(peak, ++active);
                    const result = await call.send();
                    active--;
                    busy = false;
                    return result;
                } };
            };
        }
        const deps = { db: h.db, view: h.view, contractId: MARKET, sign: lane(), ticketSigners: [lane()],
            now: () => NOW, txStatus: async () => 'unknown' as const, expiredWithoutTicket: async () => false };
        expect(await runCardOperator(deps)).toMatchObject({ processed: 20, waiting: 1, drain: true });
        expect(await runCardOperator(deps)).toMatchObject({ processed: 1, waiting: 0 });
        expect(peak).toBe(2);
        expect(overlap).toBe(false);
        expect(chain.sent).toHaveLength(21);
        expect(h.tickets.size).toBe(21);
    });

    it('rejects malformed, repeated, VAT and excess card keys without enabling a disabled path', () => {
        const { env } = harness();
        const primary = operatorKey.toString();
        const extras = Array.from({ length: 4 }, () => KeyPair.fromRandom('ed25519').toString());
        const parse = (...keys: string[]) => cardConfig({ ...env, PAYMENT_OPERATOR_PRIVATE_KEY: [primary, ...keys].join(',') });
        expect(parse()?.ticketPrivateKeys.length).toBe(0);
        expect(parse(...extras.slice(0, 3))?.ticketPrivateKeys.length).toBe(3);
        for (const wrong of [[primary], [extras[0], extras[0]], [vatKey.toString()], [''], ['invalid'], extras]) {
            expect(parse(...wrong)).toBeNull();
        }
        expect(cardConfig({ ...env, CARD_PATH_ENABLED: 'false' })).toBeNull();
    });

    it('does not fast-retry a full parallel batch with a pending transaction', async () => {
        const h = harness();
        for (let i = 0; i < 21; i++) await paidOrder(h);
        const primary = chainSigner(h);
        const secondary = chainSigner(h);
        const throttleLast: SignCall = async (...args) => secondary.sent.length === 9
            ? { hash: TX, send: async () => 'rpc_rate_limited' as const }
            : secondary.sign(...args);
        const result = await runCardOperator({ db: h.db, view: h.view, contractId: MARKET,
            sign: primary.sign, ticketSigners: [throttleLast], now: () => NOW,
            txStatus: async () => 'unknown', expiredWithoutTicket: async () => false });
        expect(result).toEqual({ processed: 20, waiting: 2 });
        expect(h.tickets.size).toBe(19);
    });

    it('isolates a lost response from a concurrent refund and never sends an uncertain issue twice', async () => {
        const h = harness();
        const lost = await paidOrder(h);
        const refunded = await paidOrder(h);
        const chain = chainSigner(h);
        const sent: string[] = [];
        const sign: SignCall = async (method, args, deposit) => {
            const call = await chain.sign(method, args, deposit);
            const ref = String(args.payment_reference_hmac);
            return { hash: ref, send: async () => {
                sent.push(ref);
                if (ref === lost.order.payment_reference_hmac) return 'rpc_timeout';
                await applyCardEvent(h.db, 'test', { ...purchase('during-send', refunded.providerOrderId), kind: 'refund' }, NOW);
                return call.send();
            } };
        };
        const deps = { db: h.db, view: h.view, contractId: MARKET, now: () => NOW, sign,
            ticketSigners: [async (...args: Parameters<SignCall>) => sign(...args)],
            txStatus: async () => 'tx_not_found' as const, expiredWithoutTicket: async () => false };
        expect((await runCardOperator(deps)).drain).toBeFalsy();
        expect(await status(h, refunded.order.order_id)).toMatchObject({ status: 'void_pending' });
        await runCardOperator({ ...deps, sign: chain.sign, ticketSigners: [chainSigner(h).sign] });
        expect(sent).toHaveLength(2);
        expect(await status(h, refunded.order.order_id)).toMatchObject({ status: 'voided', issue_tx_hash: refunded.order.payment_reference_hmac });
        expect(await status(h, lost.order.order_id)).toMatchObject({ status: 'paid', attempts: 1, last_error: 'tx_not_found' });
        const pending = await h.db.prepare('SELECT pending_tx_hash FROM card_orders WHERE order_id=?')
            .bind(lost.order.order_id).first<{ pending_tx_hash: string }>();
        expect(pending?.pending_tx_hash).toBe(lost.order.payment_reference_hmac);
    });

    it('issues a ticket once after a verified purchase and ignores a redelivery', async () => {
        const h = harness();
        const { order, response } = await paidOrder(h);
        expect(response.status).toBe(200);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'paid' });
        expect(h.wakes()).toBe(1);
        h.events.push([purchase(`evt-${order.order_id}`, 'po-1')]);
        await h.call('/webhooks/card', { body: {}, headers: { 'x-test-signature': 'ok' } });
        expect(h.wakes()).toBe(1);

        const chain = chainSigner(h);
        expect(await operate(h, chain.sign)).toEqual({ processed: 1, waiting: 0 });
        expect(chain.sent).toHaveLength(1);
        expect(chain.sent[0].method).toBe('issue_card_ticket');
        expect(chain.sent[0].args).toMatchObject({ payment_reference_hmac: order.payment_reference_hmac, gross_minor: '500', currency: 'USD' });
        // A function-call key signs it: no deposit, the Market pays the storage from its headroom.
        expect(chain.sent[0].deposit).toBe(0n);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'issued', issue_tx_hash: TX });
        await operate(h, chain.sign);
        expect(chain.sent).toHaveLength(1);
        const ledger = await h.db.prepare('SELECT kind, amount_minor FROM card_ledger').all();
        expect(ledger.results).toEqual([{ kind: 'sale', amount_minor: 500 }]);
    });

    it('never issues for an amount the ticket key did not sign', async () => {
        const h = harness();
        const { ticket, order } = await openOrder(h);
        await h.call(`/v1/card-orders/${order.order_id}/device`, { body: signDevice(ticket, order) });
        h.events.push([purchase('evt-x', 'po-1', 400)]);
        await h.call('/webhooks/card', { body: {}, headers: { 'x-test-signature': 'ok' } });
        expect(await status(h, order.order_id)).toMatchObject({ status: 'awaiting_payment' });
    });

    it('waits for a fresh signature when the payment lands after the signature expired', async () => {
        const h = harness();
        const { ticket, order } = await paidOrder(h);
        const chain = chainSigner(h);
        const later = NOW + 55 * 60 * 1000;
        expect(await operate(h, chain.sign, later)).toEqual({ processed: 1, waiting: 0 });
        expect(chain.sent).toHaveLength(0);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'paid', last_error: 'device_signature_expired' });
        // The signature route checks against the real clock of the request; the test harness uses NOW.
        expect((await h.call(`/v1/card-orders/${order.order_id}`, { method: 'GET' }).then((r) => r.json()))).toMatchObject({ needs_signature: true });
        await h.call(`/v1/card-orders/${order.order_id}/device`, { body: signDevice(ticket, order, NOW + 59 * 60 * 1000) });
        expect(h.wakes()).toBe(2);
    });

    it('settles an unknown outcome by reading the ticket, not by resending', async () => {
        const h = harness();
        const { order } = await paidOrder(h);
        const chain = chainSigner(h, ['unknown']);
        await operate(h, chain.sign);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'issued' });
        expect(chain.sent).toHaveLength(1);
    });

    it('keeps a confirmed send pending until its matching ticket becomes visible', async () => {
        const h = harness();
        const { order } = await paidOrder(h);
        await operate(h, async () => ({ hash: TX, send: async () => 'success' }));
        const next = chainSigner(h);
        await operate(h, next.sign, NOW, async () => 'success');
        expect(next.sent).toHaveLength(0);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'paid', attempts: 1 });
    });

    it('closes a refunded missing issue only with final evidence at or after signature expiry', async () => {
        const h = harness();
        const { order } = await paidOrder(h);
        await operate(h, async () => ({ hash: TX, send: async () => 'unknown' }));
        await applyCardEvent(h.db, 'test', { ...purchase('refund-late', 'po-1'), kind: 'refund' }, NOW);
        const next = chainSigner(h);
        const later = NOW + 60 * 60_000;
        await operate(h, next.sign, later);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'void_pending' });
        await operate(h, next.sign, later, async () => 'unknown', async (id, expires) => {
            expect(id).toBe(order.ticket_id);
            expect(expires).toBe(NOW + 50 * 60_000);
            return true;
        });
        expect(await status(h, order.order_id)).toMatchObject({ status: 'cancelled', void_reason: 'refund', last_error: null });
        expect(next.sent).toHaveLength(0);
    });

    it('keeps an expired paid order recoverable with a fresh signature on the same ticket', async () => {
        const h = harness();
        const { order, ticket } = await paidOrder(h);
        await operate(h, async () => ({ hash: TX, send: async () => 'unknown' }));
        const next = chainSigner(h);
        await operate(h, next.sign, NOW + 51 * 60_000, async () => 'unknown', async () => true);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'paid', last_error: 'device_signature_expired' });
        expect(next.sent).toHaveLength(0);
        await h.call(`/v1/card-orders/${order.order_id}/device`, { body: signDevice(ticket, order, NOW + 59 * 60_000) });
        await operate(h, next.sign, NOW + 52 * 60_000);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'issued' });
        expect(next.sent).toHaveLength(1);
    });

    it.each([TX, null])('keeps an issued refund queued on a missing final read with issue hash %s', async issueHash => {
        const h = harness();
        const { order } = await paidOrder(h);
        const chain = chainSigner(h);
        await operate(h, chain.sign);
        await h.db.prepare('UPDATE card_orders SET issue_tx_hash=?').bind(issueHash).run();
        await applyCardEvent(h.db, 'test', { ...purchase('evt-stale', 'po-1'), kind: 'refund' }, NOW);
        const ticket = h.tickets.get(order.ticket_id)!;
        h.tickets.delete(order.ticket_id);
        expect(await operate(h, chain.sign, NOW + 61 * 60_000, async () => 'unknown', async () => true))
            .toEqual({ processed: 1, waiting: 1 });
        expect(await status(h, order.order_id)).toMatchObject({ status: 'void_pending', attempts: 0, issue_tx_hash: issueHash });
        h.tickets.set(order.ticket_id, ticket);
        await operate(h, chain.sign);
        expect(chain.sent.map(c => c.method)).toEqual(['issue_card_ticket', 'void_card_ticket']);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'voided' });
    });

    it('never replaces a pending void on a stale ticket view, even after the purchase signature expires', async () => {
        const h = harness();
        const { order } = await paidOrder(h);
        const chain = chainSigner(h);
        await operate(h, chain.sign);
        await applyCardEvent(h.db, 'test', { ...purchase('refund-void', 'po-1'), kind: 'refund' }, NOW);
        await operate(h, async () => ({ hash: 'void-hash', send: async () => 'unknown' }));
        await operate(h, chain.sign, NOW + 61 * 60_000, async () => 'unknown', async () => true);
        expect(chain.sent).toHaveLength(1);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'void_pending', attempts: 1 });
        h.tickets.get(order.ticket_id)!.status = 'voided';
        await operate(h, chain.sign);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'voided', void_tx_hash: 'void-hash' });
    });

    it('requires refund evidence, and never closes a paid order on expiry at the send limit', async () => {
        const h = harness();
        const { order } = await paidOrder(h);
        await h.db.prepare("UPDATE card_orders SET attempts=?,pending_tx_hash=?").bind(MAX_SEND_ATTEMPTS, TX).run();
        const chain = chainSigner(h);
        const expired = () => operate(h, chain.sign, NOW + 61 * 60_000, async () => 'tx_not_found', async () => true);
        await expired();
        expect(await status(h, order.order_id)).toMatchObject({ status: 'paid', last_error: 'review_required' });
        await h.db.prepare("UPDATE card_orders SET status='void_pending', void_reason='refund', attempts=0, pending_tx_hash=?").bind(TX).run();
        await expired();
        expect(await status(h, order.order_id)).toMatchObject({ status: 'void_pending', last_error: 'review_required' });
        expect(chain.sent).toHaveLength(0);
    });

    it('protects the pending hash if final block lookup fails, then recognizes a late ticket', async () => {
        const h = harness();
        const { order } = await paidOrder(h);
        const chain = chainSigner(h);
        await operate(h, async () => ({ hash: TX, send: async () => 'rpc_rate_limited' }));
        expect(await status(h, order.order_id)).toMatchObject({ last_error: 'rpc_rate_limited' });
        await applyCardEvent(h.db, 'test', { ...purchase('late-reversal', 'po-1'), kind: 'refund' }, NOW);
        await operate(h, chain.sign, NOW + 61 * 60_000, async () => 'unknown', async () => { throw new Error('unavailable'); });
        expect(await h.db.prepare('SELECT status,pending_tx_hash FROM card_orders').first())
            .toEqual({ status: 'void_pending', pending_tx_hash: TX });
        h.tickets.set(order.ticket_id, { ticket_id: order.ticket_id, rail: 'card', status: 'watched', card: { payment_reference_hmac: order.payment_reference_hmac } });
        await operate(h, chain.sign, NOW + 62 * 60_000);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'voided', issue_tx_hash: TX });
        expect(chain.sent.map(v => v.method)).toEqual(['void_card_ticket']);
    });

    it('stops after the attempt limit when the contract keeps refusing', async () => {
        const h = harness();
        const { order } = await paidOrder(h);
        const chain = chainSigner(h, Array(MAX_SEND_ATTEMPTS + 2).fill('failure'));
        for (let i = 0; i < MAX_SEND_ATTEMPTS + 2; i += 1) await operate(h, chain.sign);
        expect(chain.sent).toHaveLength(MAX_SEND_ATTEMPTS);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'paid', last_error: 'send_failed', attempts: MAX_SEND_ATTEMPTS });
    });

    it('waits without counting attempts while the Market cannot pay for ticket storage', async () => {
        const h = harness();
        const { order } = await paidOrder(h);
        const chain = chainSigner(h, Array(MAX_SEND_ATTEMPTS + 2).fill('reserve_exhausted'));
        for (let i = 0; i < MAX_SEND_ATTEMPTS + 2; i += 1) {
            // Left to the cron: the Durable Object's 30-second alarm would only burn gas.
            expect(await operate(h, chain.sign)).toEqual({ processed: 1, waiting: 0 });
        }
        expect(chain.sent).toHaveLength(MAX_SEND_ATTEMPTS + 2);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'paid', last_error: 'reserve_exhausted', attempts: 0 });
        // The owner topped up the Market: the next run issues the ticket.
        await operate(h, chain.sign);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'issued', issue_tx_hash: TX, last_error: null, attempts: 1 });
        // A refund meanwhile cancels the waiting order, as a plain failure would allow.
        const other = harness();
        const second = await paidOrder(other);
        const dry = chainSigner(other, ['reserve_exhausted']);
        await operate(other, dry.sign);
        await applyCardEvent(other.db, 'test', { ...purchase('evt-r3', 'po-1'), kind: 'refund' }, NOW);
        await operate(other, dry.sign);
        expect(await status(other, second.order.order_id)).toMatchObject({ status: 'cancelled' });
    });

    it('drains a reserve_exhausted backlog once the Market pays again', async () => {
        const h = harness();
        const orders: string[] = [];
        for (let i = 1; i <= 3; i += 1) {
            const { ticket, order } = await openOrder(h);
            await h.call(`/v1/card-orders/${order.order_id}/device`, { body: signDevice(ticket, order) });
            h.events.push([purchase(`evt-${i}`, `po-${i}`)]);
            await h.call('/webhooks/card', { body: {}, headers: { 'x-test-signature': 'ok' } });
            orders.push(order.order_id);
        }
        const dry = chainSigner(h, ['reserve_exhausted', 'reserve_exhausted', 'reserve_exhausted']);
        expect(await operate(h, dry.sign)).toEqual({ processed: 3, waiting: 0 });
        // Topped up: the first ticket goes through, so the rest are retried by the alarm, not the cron.
        const partial = chainSigner(h, ['success', 'reserve_exhausted', 'reserve_exhausted']);
        expect(await operate(h, partial.sign)).toEqual({ processed: 3, waiting: 2 });
        expect(await status(h, orders[0])).toMatchObject({ status: 'issued' });
        expect(await operate(h, chainSigner(h).sign)).toEqual({ processed: 2, waiting: 0 });
        for (const orderId of orders) expect(await status(h, orderId)).toMatchObject({ status: 'issued' });
    });

    it('reads the headroom refusal out of a final execution outcome', () => {
        const panicked = { status: { Failure: { ActionError: { index: 0, kind: { FunctionCallError: { ExecutionError:
            `Smart contract panicked: ${RESERVE_HEADROOM_REFUSAL} (1 > 0 yoctoNEAR)` } } } } } };
        expect(outcomeOf(panicked)).toBe('reserve_exhausted');
        expect(outcomeOf({ status: { Failure: { ActionError: { index: 0, kind: { FunctionCallError: { ExecutionError: 'Smart contract panicked: Ticket already exists' } } } } } })).toBe('failure');
        expect(outcomeOf({ status: { SuccessValue: '' } })).toBe('success');
        expect(outcomeOf({ status: 'Unknown' })).toBe('unknown');
        expect(outcomeOf({})).toBe('unknown');
        expect(outcomeOf({ final_execution_status: 'EXECUTED_OPTIMISTIC', status: { Failure: {} } })).toBe('unknown');
    });

    it('cancels a refunded order before issue and voids an issued one', async () => {
        const before = harness();
        const first = await paidOrder(before);
        before.events.push([{ ...purchase('evt-r', first.providerOrderId), kind: 'refund' }]);
        await before.call('/webhooks/card', { body: {}, headers: { 'x-test-signature': 'ok' } });
        expect(await status(before, first.order.order_id)).toMatchObject({ status: 'cancelled', void_reason: 'refund' });
        const idle = chainSigner(before);
        await operate(before, idle.sign);
        expect(idle.sent).toHaveLength(0);

        const after = harness();
        const second = await paidOrder(after);
        const chain = chainSigner(after);
        await operate(after, chain.sign);
        after.events.push([{ ...purchase('evt-r', second.providerOrderId), kind: 'refund' }]);
        await after.call('/webhooks/card', { body: {}, headers: { 'x-test-signature': 'ok' } });
        expect(await status(after, second.order.order_id)).toMatchObject({ status: 'void_pending', void_reason: 'refund' });
        await operate(after, chain.sign);
        expect(chain.sent.map((entry) => entry.method)).toEqual(['issue_card_ticket', 'void_card_ticket']);
        expect(chain.sent[1].args).toEqual({ ticket_id: second.order.ticket_id, reason: 'refund' });
        expect(await status(after, second.order.order_id)).toMatchObject({ status: 'voided', void_tx_hash: TX });
        const net = await after.db.prepare('SELECT SUM(amount_minor) AS net FROM card_ledger').first<{ net: number }>();
        expect(net?.net).toBe(0);
    });

    it('voids, not cancels, when a refund arrives while the issue is being sent', async () => {
        const h = harness();
        const { order } = await paidOrder(h);
        const chain = chainSigner(h);
        const racing: SignCall = async (method, args, deposit) => {
            const call = await chain.sign(method, args, deposit);
            return { hash: call.hash, send: async () => {
                // The webhook reads the order after the operator stored its send.
                await applyCardEvent(h.db, 'test', { ...purchase('evt-race', 'po-1'), kind: 'refund' }, NOW);
                return call.send();
            } };
        };
        await operate(h, racing);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'void_pending', void_reason: 'refund' });
        await operate(h, chain.sign);
        expect(chain.sent.map((entry) => entry.method)).toEqual(['issue_card_ticket', 'void_card_ticket']);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'voided' });
    });

    it('cancels after an unknown send only once the chain says it failed', async () => {
        const h = harness();
        const { order } = await paidOrder(h);
        const lost: SignCall = async () => ({ hash: TX, send: async () => 'unknown' });
        await operate(h, lost);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'paid', last_error: 'outcome_unknown' });
        // No resend while the outcome is unknown.
        const chain = chainSigner(h);
        expect(await operate(h, chain.sign)).toEqual({ processed: 1, waiting: 0 });
        expect(chain.sent).toHaveLength(0);
        await applyCardEvent(h.db, 'test', { ...purchase('evt-r2', 'po-1'), kind: 'refund' }, NOW);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'void_pending' });
        await operate(h, chain.sign);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'void_pending', last_error: 'outcome_unknown' });
        await operate(h, chain.sign, NOW, async () => 'failure');
        expect(await status(h, order.order_id)).toMatchObject({ status: 'cancelled' });
        expect(chain.sent).toHaveLength(0);
    });

    it('records different deliveries once, parks partial or mismatched reversals and never reverses twice', async () => {
        const h = harness();
        const { order, providerOrderId } = await paidOrder(h);
        const apply = (id: string, kind: CardEvent['kind'], amount = 500, currency = 'USD') =>
            applyCardEvent(h.db, 'test', { ...purchase(id, providerOrderId, amount), kind, currency }, NOW);
        expect(await apply('delivery-two', 'purchase')).toBe('duplicate');
        await operate(h, chainSigner(h).sign);
        expect(await apply('small', 'refund', 50)).toBe('review_required');
        expect(await apply('foreign', 'chargeback_lost', 500, 'EUR')).toBe('review_required');
        expect(await status(h, order.order_id)).toMatchObject({ status: 'issued' });
        expect(await apply('all', 'refund')).toBe('applied');
        expect(await apply('all-again', 'refund')).toBe('duplicate');
        expect(await apply('also-lost', 'chargeback_lost')).toBe('review_required');
        expect((await h.db.prepare('SELECT amount_minor FROM card_ledger ORDER BY amount_minor').all()).results)
            .toEqual([{ amount_minor: -500 }, { amount_minor: 500 }]);
        expect(await status(h, order.order_id)).toMatchObject({ status: 'void_pending', void_reason: 'refund' });
    });

    it('recovers after a ledger insert without repeating the sale', async () => {
        const h = harness();
        await paidOrder(h);
        await h.db.prepare("UPDATE card_orders SET status='awaiting_payment'").run();
        expect(await applyCardEvent(h.db, 'test', purchase('retry-sale', 'po-1'), NOW)).toBe('applied');
        expect((await h.db.prepare('SELECT kind FROM card_ledger').all()).results).toEqual([{ kind: 'sale' }]);
    });

    it('rounds a half cent per ticket before deducting each documented cost exactly once', async () => {
        const h = harness({ price: '5100000' });
        const read = async () => (await readCardEarnings(h.db, 'test', 'creator.testnet')).items;
        for (let n = 1; n <= 2; n++) {
            const { order } = await openOrder(h);
            const sale = { ...purchase('sale-' + n, 'po-' + n, 510), providerPaymentId: String(n),
                charge: { gross: 612, vat: 102, currency: 'USD' } };
            await applyCardEvent(h.db, 'test', sale, NOW);
            await h.db.prepare("UPDATE card_orders SET status='issued' WHERE order_id=?").bind(order.order_id).run();
            expect(await read()).toMatchObject([{ earnings: 'pending' }]);
            const costs = { report_id: 'line-' + n, provider_order_id: sale.providerOrderId, provider_payment_id: String(n),
                gross_minor: 612, vat_minor: 102, fee_minor: 10, currency: 'USD' };
            const outcomes = await Promise.all([recordCardCosts(h.db, 'test', costs), recordCardCosts(h.db, 'test', costs)]);
            expect(outcomes.sort()).toEqual(['applied', 'duplicate']);
        }
        expect(await read()).toMatchObject([{ cards: 2, earnings: [
            { currency: 'USD', gross: 1224, refunded: 0, vat: 204, commission: 52, fee: 20, share: 948 },
        ] }]);
        await h.db.prepare("UPDATE card_orders SET upload_request='{}' WHERE provider_order_id='po-1'").run();
        expect(await read()).toMatchObject([{ cards: 1, earnings: [{ gross: 612, commission: 26, fee: 10, share: 474 }] }]);
    });

    it('rejects reversal reports dated before the payment or in the future', async () => {
        const h = harness();
        const { order, providerOrderId } = await paidOrder(h);
        await operate(h, chainSigner(h).sign);
        for (const occurred_at_ms of [NOW - 1, NOW + 1]) {
            const body = { provider_event_id: 'report:bad-date', kind: 'refund', provider_order_id: providerOrderId,
                amount_minor: 500, currency: 'USD', occurred_at_ms };
            const result = await h.call('/internal/card-events', { body, headers: { Authorization: 'Bearer ' + ADMIN_TOKEN } });
            expect(result.status).toBe(400);
        }
        expect(await status(h, order.order_id)).toMatchObject({ status: 'issued' });
        expect(await h.db.prepare("SELECT 1 FROM card_ledger WHERE kind<>'sale'").first()).toBeNull();
    });

    it('applies a chargeback from the provider report through the operator token only', async () => {
        const h = harness();
        const { order, providerOrderId } = await paidOrder(h);
        await operate(h, chainSigner(h).sign);
        const event = { provider_event_id: 'report:C-1', kind: 'chargeback_lost', provider_order_id: providerOrderId, amount_minor: 500, currency: 'USD', occurred_at_ms: NOW };
        expect((await h.call('/internal/card-events', { body: event })).status).toBe(401);
        const auth = { Authorization: `Bearer ${ADMIN_TOKEN}` };
        expect((await h.call('/internal/card-events', { body: { ...event, provider_event_id: 'C-1' }, headers: auth })).status).toBe(400);
        const applied = await h.call('/internal/card-events', { body: event, headers: auth });
        expect(await applied.json()).toEqual({ outcome: 'applied' });
        expect(await status(h, order.order_id)).toMatchObject({ status: 'void_pending', void_reason: 'chargeback' });
        const again = await h.call('/internal/card-events', { body: event, headers: auth });
        expect(await again.json()).toEqual({ outcome: 'duplicate' });
        for (const change of [{ kind: 'refund' }, { amount_minor: 499 }, { currency: 'EUR' },
            { provider_order_id: 'other' }, { provider_payment_id: '12' }]) {
            const conflict = await h.call('/internal/card-events', { body: { ...event, ...change }, headers: auth });
            expect(conflict.status).toBe(409);
        }
        const listed = await h.call('/internal/card-orders?status=void_pending', { method: 'GET', headers: auth });
        const { orders } = await listed.json() as { orders: Record<string, unknown>[] };
        expect(orders).toHaveLength(1);
        expect(orders[0]).toMatchObject({ consent_version: CONSENT });
        expect(orders[0]).not.toHaveProperty('ticket_public_key');
        expect(orders[0]).not.toHaveProperty('device_signature');
    });
});

describe('creator card uploads', () => {
    const path = '/v1/card-uploads';
    const body = {
        order_id: 'a'.repeat(32), creator_id: 'a'.repeat(64), job_id: 'lp-card', title: 'İstanbul',
        price_usdc: '9000000', expected_source_bytes: '10500000000', profile_config_sha256: STREAM_PROFILE.profile_config_sha256,
    };

    it('reserves the primary key for ten uploads behind ten older ticket orders', async () => {
        const h = harness();
        for (let i = 1; i <= 10; i++) {
            const { ticket, order } = await openOrder(h);
            await h.call(`/v1/card-orders/${order.order_id}/device`, { body: signDevice(ticket, order) });
            expect(await applyCardEvent(h.db, 'test', purchase('ticket-' + i, 'po-' + i), NOW)).toBe('applied');
        }
        for (let i = 1; i <= 10; i++) {
            const input = { ...body, order_id: String(i).padStart(32, '0'), job_id: 'job-' + i };
            expect((await h.call(path, { body: input })).status).toBe(201);
            expect(await applyCardEvent(h.db, 'test', purchase('upload-' + i, 'po-' + (10 + i), 550), NOW + 1)).toBe('applied');
        }
        const primary = chainSigner(h);
        const tickets = chainSigner(h);
        const result = await runCardOperator({ db: h.db, view: h.view, contractId: MARKET, now: () => NOW + 2,
            sign: primary.sign, ticketSigners: [tickets.sign], txStatus: async () => 'unknown', expiredWithoutTicket: async () => false });
        expect(result).toMatchObject({ processed: 20, waiting: 0 });
        expect(primary.sent.map(call => call.method)).toEqual(Array(10).fill('issue_card_upload'));
        expect(tickets.sent.map(call => call.method)).toEqual(Array(10).fill('issue_card_ticket'));
    });

    it.each(['rate limit', 'node error', 'timeout', 'network'])('recovers a temporary upload fee read (%s) before opening exactly one order', async failure => {
        const h = harness();
        const upload = { ...body, title: 'YouTick · Kartlı yükleme testi · 20 Aralık', expected_source_bytes: '105407442' };
        const reads: string[] = [];
        h.deps.view = rpcView('https://rpc.example', async (_, init) => {
            reads.push(String(init?.body));
            if (reads.length === 1) {
                if (failure === 'rate limit') return new Response(null, { status: 429 });
                if (failure === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
                if (failure === 'network') throw new TypeError('fetch failed');
                return Response.json({ error: { cause: { name: 'INTERNAL_ERROR' } } });
            }
            return Response.json({ result: { result: [...new TextEncoder().encode('"500"')] } });
        });
        const response = await h.call(path, { body: upload });
        expect(response.status).toBe(201);
        expect(reads).toHaveLength(2);
        expect(reads[1]).toBe(reads[0]);
        const { params } = JSON.parse(reads[0]);
        expect(params).toMatchObject({ method_name: 'get_card_upload_fee', finality: 'final', account_id: MARKET });
        const decoded = JSON.parse(Buffer.from(params.args_base64, 'base64').toString());
        expect(decoded.request).toMatchObject({ title: upload.title, expected_source_bytes: '105407442', job_id: body.job_id });
        expect(await response.json()).toMatchObject({ order_id: body.order_id, gross_minor: '500', title: upload.title });
        expect(h.orders()).toBe(1);
        expect((await h.db.prepare('SELECT order_id FROM card_orders').all()).results).toEqual([{ order_id: body.order_id }]);
    });

    it.each([['outage', 2], ['contract refusal', 1], ['invalid reply', 1]] as const)(
        'stops on upload fee %s before creating any order', async (failure, attempts) => {
            const h = harness();
            let reads = 0;
            h.deps.view = rpcView('https://rpc.example', async () => {
                reads++;
                if (failure === 'outage') return new Response(null, { status: 503 });
                if (failure === 'contract refusal') return Response.json({ error: { cause: { name: 'CONTRACT_EXECUTION_ERROR' } } });
                return Response.json({ result: { result: [256] } });
            });
            const response = await h.call(path, { body });
            expect(response.status).toBe(503);
            expect(await response.json()).toEqual({ error: 'rpc_unavailable' });
            expect(reads).toBe(attempts);
            expect(h.orders()).toBe(0);
            expect(await h.db.prepare('SELECT order_id FROM card_orders').first()).toBeNull();
        });

    it('does not replay an upload order after the provider loses its response', async () => {
        const h = harness();
        const create = h.deps.cardProvider!.createOrder;
        h.deps.cardProvider!.createOrder = async input => {
            await create(input);
            throw new Error('provider_unavailable');
        };
        expect((await h.call(path, { body })).status).toBe(503);
        expect(h.orders()).toBe(1);
        expect(await h.db.prepare('SELECT order_id FROM card_orders').first()).toBeNull();
    });

    it('quotes the upload, recovers the same order, then issues and reverses once with no ticket', async () => {
        const h = harness();
        const chain = chainSigner(h);
        const response = await h.call(path, { body });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({ order_id: body.order_id, gross_minor: '550', currency: 'USD', status: 'awaiting_payment' });
        expect((await h.call(path, { body: { ...body, title: 'changed' } })).status).toBe(409);
        expect((await h.call(path, { body: { ...body, order_id: 'b'.repeat(32) } })).status).toBe(409);
        expect((await h.call('/v1/card-orders/' + body.order_id, { method: 'GET' })).status).toBe(404);
        expect(h.orders()).toBe(1);
        expect(await applyCardEvent(h.db, 'test', purchase('bad', 'po-1'), NOW)).toBe('amount_mismatch');
        await operate(h, chain.sign);
        expect(chain.sent).toHaveLength(0);
        const sale = purchase('sale', 'po-1', 550);
        expect(await applyCardEvent(h.db, 'test', sale, NOW)).toBe('applied');
        expect(await applyCardEvent(h.db, 'test', sale, NOW)).toBe('duplicate');
        expect(await (await h.call(path, { body })).json()).toMatchObject({ status: 'paid' });
        await operate(h, chain.sign);
        await operate(h, chain.sign);
        expect(chain.sent).toHaveLength(1);
        expect(chain.sent[0]).toMatchObject({ method: 'issue_card_upload', args: { request: { creator_id: body.creator_id, job_id: body.job_id }, gross_minor: '550' }, deposit: 0n });
        expect(await status(h, body.order_id)).toMatchObject({ status: 'issued' });
        expect(h.tickets.size).toBe(0);
        expect(await applyCardEvent(h.db, 'test', { ...sale, providerEventId: 'refund', kind: 'refund' }, NOW)).toBe('applied');
        await operate(h, chain.sign);
        expect(chain.sent[1].method).toBe('void_card_upload');
        expect(await status(h, body.order_id)).toMatchObject({ status: 'voided' });
        expect(h.orders()).toBe(1);
    });

    it('does not repeat an uncertain upload submission or revoke a published work', async () => {
        const h = harness();
        await h.call(path, { body });
        const event = purchase('sale', 'po-1', 550);
        await applyCardEvent(h.db, 'test', event, NOW);
        const sign: SignCall = async () => ({ hash: TX, send: async () => 'unknown' });
        await operate(h, sign);
        const chain = chainSigner(h);
        await operate(h, chain.sign);
        expect(chain.sent).toHaveLength(0);
        const order = await (await h.call(path + '/' + body.order_id, { method: 'GET' })).json() as Record<string, string>;
        h.jobs.set(body.job_id, { ...body, status: 'Published', fee_asset: 'CARD_USD', fee_amount: '550', fee_quote_hash: order.payment_reference_hmac });
        await operate(h, chain.sign);
        expect(await status(h, body.order_id)).toMatchObject({ status: 'issued' });
        await applyCardEvent(h.db, 'test', { ...event, kind: 'chargeback_lost', providerEventId: 'lost' }, NOW);
        await operate(h, chain.sign);
        expect(await status(h, body.order_id)).toMatchObject({ status: 'void_pending', last_error: 'review_required' });
        expect(chain.sent).toHaveLength(0);
    });

    it('records one sale per Cleeng payment, including an extra payment for review', async () => {
        const h = harness();
        await h.call(path, { body });
        for (const [delivery, payment] of [['a', '11'], ['b', '11'], ['c', '12']]) {
            await applyCardEvent(h.db, 'test', { ...purchase(delivery, 'po-1', 550), providerCustomerId: '2', providerPaymentId: payment,
                customerOrderId: body.order_id }, NOW);
        }
        expect((await h.db.prepare('SELECT kind FROM card_ledger').all()).results).toHaveLength(2);
        const chain = chainSigner(h);
        await operate(h, chain.sign);
        expect(chain.sent).toHaveLength(1);
    });

    it('blocks a new session during the gap between payment binding and issuance', async () => {
        const h = harness();
        await h.call(path, { body });
        await h.db.prepare("UPDATE card_orders SET provider_payment_id = '44' WHERE order_id = ?").bind(body.order_id).run();
        const result = await h.call(path, { body });
        expect(await result.json()).toMatchObject({ status: 'confirming' });
        expect(h.orders()).toBe(1);
    });

    it('closes an unpaid upload without allowing a late payment to issue it', async () => {
        const h = harness();
        await h.call(path, { body });
        const cancel = await h.call(path + '/' + body.order_id + '/cancel', { body: {} });
        expect(await cancel.json()).toMatchObject({ status: 'cancelled' });
        const late = { ...purchase('late', 'po-1', 550), providerPaymentId: '31', providerCustomerId: '2', customerOrderId: body.order_id };
        expect(await applyCardEvent(h.db, 'test', late, NOW)).toBe('order_not_open');
        expect(await h.db.prepare('SELECT kind, amount_minor FROM card_ledger WHERE order_id = ?').bind(body.order_id).first())
            .toMatchObject({ kind: 'sale', amount_minor: 550 });
        expect(await status(h, body.order_id)).toMatchObject({ status: 'cancelled' });
    });

    it('refuses client amounts, invalid sizes, fee drift and unavailable operator before checkout', async () => {
        const h = harness();
        for (const extra of [{ gross_minor: '500' }, { expected_source_bytes: '0' }, { expected_source_bytes: '20000000001' },
            { expected_source_bytes: '10000000000' }, { price_usdc: '4999999' }, { profile_config_sha256: '0'.repeat(64) }]) {
            expect((await h.call(path, { body: { ...body, ...extra } })).status).toBeGreaterThanOrEqual(400);
        }
        h.deps.uploadOperatorReady = async () => false;
        expect((await h.call(path, { body })).status).toBe(503);
        expect(h.orders()).toBe(0);
    });
});

describe('closed testnet queue check', () => {
    it('counts paid, in-flight and reversing orders only for the authorized operator', async () => {
        const h = harness();
        const path = '/internal/queue-status';
        const read = (token = ADMIN_TOKEN, method = 'GET') => handle(new Request('https://pay.example' + path, {
            method, headers: { Authorization: 'Bearer ' + token },
        }), h.env, h.deps);
        expect((await read()).ok).toBe(false);
        const orders = await Promise.all([openOrder(h), openOrder(h), openOrder(h), openOrder(h)]);
        h.env.PAYMENT_SERVICE_ENABLED = 'false';
        h.env.CARD_PATH_ENABLED = 'false';
        expect((await read('wrong')).status).toBe(401);
        expect((await h.call(path, { method: 'GET', headers: { Authorization: 'Bearer ' + ADMIN_TOKEN } })).ok).toBe(false);
        expect((await read(ADMIN_TOKEN, 'POST')).ok).toBe(false);
        const empty = await read();
        expect(empty.headers.get('Cache-Control')).toBe('no-store');
        expect(await empty.json()).toEqual({ market: MARKET, paid: 0, void_pending: 0 });
        for (const [i, change] of ["status = 'paid'", "status = 'void_pending'", "provider_payment_id = '11'", "status = 'issued'"].entries()) {
            await h.db.prepare('UPDATE card_orders SET ' + change + ' WHERE order_id = ?').bind(orders[i].order.order_id).run();
        }
        expect(await (await read()).json()).toEqual({ market: MARKET, paid: 2, void_pending: 1 });
        // A verified reversal may be in the ledger even if the status transition stopped.
        await h.db.prepare(`INSERT INTO card_ledger (provider, provider_event_id, order_id, kind, amount_minor, currency, publication_id, creator_id, occurred_at_ms)
            VALUES ('test','refund-lost',?,'refund',-500,'USD','lp-job','creator.testnet',?)`).bind(orders[3].order.order_id, NOW).run();
        expect(await (await read()).json()).toEqual({ market: MARKET, paid: 2, void_pending: 2 });
        expect(h.wakes()).toBe(0);
        expect((await h.call('/v1/card-uploads', { body: {} })).status).toBe(503);
        h.env.NEAR_NETWORK = 'mainnet';
        expect((await read()).status).toBe(503);
        h.env.NEAR_NETWORK = 'testnet';
        h.env.REFUNDS = undefined;
        expect((await read()).status).toBe(503);
    });
});
