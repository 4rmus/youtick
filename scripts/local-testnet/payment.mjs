// Local-only Cleeng transport. The production Worker still validates the order,
// device signature, webhook and Market state and owns every D1 mutation.
import { createHmac, randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

const migrations = new URL('../../workers/payment-service/migrations/', import.meta.url);
const secret = () => randomBytes(32).toString('hex');
const blocked = () => new Response(null, { status: 403 });
const reply = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export function createPayment({ origin, market, keys, rpc, reader, ready }) {
    if (!/^http:\/\/localhost:\d+$/.test(origin) || !market.market.endsWith('.testnet') || !market.payments.endsWith('.testnet')) {
        throw new Error('Expected local testnet');
    }
    const orders = new Map();
    const publisher = '100001';
    const token = secret();
    const webhookSecret = secret();
    let db;
    async function init(database) {
        for (const name of (await readdir(migrations)).filter(file => file.endsWith('.sql')).sort()) {
            const sql = await readFile(new URL(name, migrations), 'utf8');
            const statements = sql.replace(/--[^\n]*/g, '').split(';').filter(s => s.trim());
            await database.batch(statements.map(statement => database.prepare(statement)));
        }
        db = database;
    }

    // No passthrough, including for unexpected sandbox API calls.
    async function outboundService(request) {
        if (request.method !== 'POST') return blocked();
        if (request.url === 'https://rpc.invalid/') return rpc(request);
        if (request.headers.get('X-Publisher-Token') !== token) return blocked();
        const data = await request.json();
        if (request.url === 'https://api.sandbox.cleeng.com/3.1/offers') {
            const id = data.externalProperties.order_id;
            const price = data.price;
            if (!/^[a-f0-9]{32}$/.test(id) || orders.has(id) || price.currency !== 'USD') return blocked();
            const number = String(100001 + orders.size);
            const offerId = 'V' + number + '_US';
            orders.set(id, { id, number, offerId, amount: price.amount.toFixed(2) });
            return reply({ id: offerId, longId: offerId, price: { ...price, taxIncluded: false } });
        }
        const order = orders.get(data.email?.split('@')[0]);
        if (!order || data.email !== order.id + '@buyers.youtick.invalid') return blocked();
        if (request.url === 'https://api.sandbox.cleeng.com/3.1/customers' && order.id === data.externalId) {
            return reply({ data: { id: order.number, externalId: order.id } });
        }
        if (request.url === 'https://mediastoreapi-sandbox.cleeng.com/sso/auths') {
            order.jwt = order.id + '.' + secret();
            order.expires = Date.now() + 15 * 60_000;
            return reply({ responseData: { jwt: order.jwt, refreshToken: secret() } });
        }
        return blocked();
    }

    const worker = {
        bindings: {
            PAYMENT_SERVICE_ENABLED: 'true', NEAR_NETWORK: 'testnet', NEAR_RPC_URL: 'https://rpc.invalid',
            MARKET_V2_CONTRACT_ID: market.market, ALLOWED_ORIGINS: origin, VAT_POLICY: 'fixed-testnet',
            VAT_RATE_BPS: '2000', VAT_KEY_VERSION: '1', VAT_SIGNER_PRIVATE_KEY: keys.vat.toString(),
            PAYMENT_OPERATOR_ID: market.payments, PAYMENT_OPERATOR_PRIVATE_KEY: keys.payments.toString(),
            CARD_PATH_ENABLED: 'true', CARD_REFERENCE_SECRET: secret(), CARD_EARNINGS_TOKEN: reader, CARD_PAYOUTS_ENABLED: 'false',
            CLEENG_ENVIRONMENT: 'sandbox', CLEENG_PUBLISHER_ID: publisher, CLEENG_PUBLISHER_TOKEN: token,
            CLEENG_WEBHOOK_SECRET: webhookSecret,
        },
        durableObjects: { CARD_OPERATOR: { className: 'CardOperator', useSQLite: true } },
        d1Databases: { REFUNDS: 'LOCAL_TESTNET_PAYMENTS' }, outboundService,
    };

    const state = order => db.prepare(`SELECT status, provider_payment_id FROM card_orders WHERE order_id=?
        AND provider='cleeng' AND provider_order_id=? AND provider_customer_id=? AND currency='USD' AND gross_minor=?`)
        .bind(order.id, order.offerId, order.number, Number(order.amount.replace('.', ''))).first();
    const paid = (row, order) => row?.provider_payment_id === order.number && ['paid', 'issued'].includes(row.status);
    async function confirm(order) {
        const row = await state(order);
        if (paid(row, order)) return 200;
        if (row?.status !== 'awaiting_payment') return 409;
        // A retry after an ambiguous result carries the identical payment, timestamp and delivery ID.
        order.body ??= JSON.stringify({ broadcasterId: publisher, topic: 'transactionCreated', data: {
            offerId: order.offerId, customerId: order.number, customerExternalId: order.id, paymentId: order.number,
            offerPrice: order.amount, offerCurrency: 'USD', transactionDate: Math.floor(Date.now() / 1000),
            transactionPriceInclTax: order.amount, transactionPriceExclTax: order.amount, applicableTax: '0.00',
            transactionCurrency: 'USD',
        } });
        const signature = createHmac('sha256', webhookSecret).update(order.body).digest('base64');
        const webhook = new Request('https://pay.invalid/webhooks/card', { method: 'POST', body: order.body,
            headers: { 'Content-Type': 'application/json', 'X-Webhook-Delivery-Id': order.id, 'X-Webhook-Signature': signature } });
        await ready('pay', webhook).catch(() => null);
        return paid(await state(order), order) ? 200 : 503;
    }

    async function handle(request) {
        const url = new URL(request.url);
        if (url.origin !== origin || request.headers.get('origin') !== origin || request.method !== 'POST'
            || request.headers.get('content-type') !== 'application/json'
            || !/^\/__local\/checkout\/(session|confirm)$/.test(url.pathname)) return blocked();
        const data = await request.json().catch(() => null);
        if (typeof data?.jwt !== 'string' || Object.keys(data).sort().join(',') !== 'jwt,offerId') return reply({}, 400);
        const order = orders.get(data.jwt.split('.')[0]);
        if (!order || data.jwt !== order.jwt || data.offerId !== order.offerId || Date.now() >= order.expires) return blocked();
        if (url.pathname.endsWith('/session')) return reply({ amount: order.amount });
        order.pending ??= confirm(order).finally(() => { order.pending = null; });
        return reply({}, await order.pending);
    }
    return { worker, init, handle, checkoutJs: '(' + checkoutWidget.toString() + ')(' + JSON.stringify(origin) + ');' };
}

// The same widget is used by Studio uploads and viewer ticket purchases.
function checkoutWidget(origin) {
    if (location.origin !== origin) return;
    let jwt;
    const mounted = new WeakMap();
    async function mount(container, auth) {
        const tr = /^tr(-|$)/i.test(navigator.languages?.[0] || navigator.language);
        const status = document.createElement('p');
        status.setAttribute('role', 'status');
        status.textContent = tr ? 'Yerel deneme. Kart bilgisi gerekmez, para çekilmez.' : 'Local test. No card details or real charges.';
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.localPayment = 'confirm';
        button.disabled = true;
        button.style.cssText = 'min-height:48px;padding:10px 20px;border-radius:32px;color:white;background:#18181b;font-weight:600;cursor:pointer';
        container.style.cssText = 'min-height:180px;padding:24px;color:#18181b;display:grid;place-items:center;text-align:center;gap:16px';
        container.replaceChildren(status);
        const send = action => fetch('/__local/checkout/' + action, { method: 'POST', credentials: 'omit',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(auth) });
        const failed = tr ? 'İşlem doğrulanamadı. Sipariş durumunu kontrol et.' : 'Unable to confirm. Check your order status.';
        try {
            const response = await send('session');
            if (!response.ok) throw new Error();
            const { amount } = await response.json();
            button.textContent = (tr ? 'Test ödemesini onayla · $' : 'Confirm test payment · $') + amount;
            button.disabled = false;
            container.append(button);
            button.onclick = async () => {
                button.disabled = true;
                const result = await send('confirm').catch(() => null);
                status.textContent = result?.ok
                    ? tr ? 'Test ödemesi alındı. Sipariş işleniyor…' : 'Test payment received. Processing order…'
                    : failed;
                if (result?.ok) button.hidden = true;
                else button.disabled = false;
            };
        } catch {
            button.remove();
            status.textContent = failed;
        }
    }
    function render() {
        if (!jwt) return;
        for (const container of document.querySelectorAll('[data-cleeng-widget="checkout"]')) {
            const offerId = container.dataset.cleengOfferId;
            if (mounted.get(container) === jwt) continue;
            mounted.set(container, jwt);
            void mount(container, { jwt, offerId });
        }
    }
    new MutationObserver(render).observe(document.body, { subtree: true, childList: true });
    window.cleeng = { setAuthTokens(tokens) { jwt = tokens.jwt; render(); } };
}
