import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import profile from '../../protocol/paid-media-v1/stream-profile.json' with { type: 'json' };
import market from '../../protocol/youtick-market-v2/direct-testnet.json' with { type: 'json' };
import { createPayment } from './payment.mjs';

const service = new URL('../../workers/payment-service/', import.meta.url);
const require = createRequire(new URL('package.json', service));
const { KeyPair } = require('near-api-js');
const { build } = require('esbuild');
const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = require('miniflare');
const fresh = () => KeyPair.fromRandom('ed25519');
const origin = 'http://localhost:3000';
const creator = 'a'.repeat(64);
const publication = { publication_id: 'screening', creator_id: creator, availability: 'ACTIVE', price_usdc: '7650000',
    profile_id: 'paid-media-v1', profile_config_sha256: profile.stream.hash };
const upload = { order_id: 'b'.repeat(32), creator_id: creator, job_id: 'upload', title: 'Test', price_usdc: '7650000',
    expected_source_bytes: '4096', profile_config_sha256: profile.stream.hash };
const post = body => ({ method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('local checkout runs the Worker, D1 and operator, including a lost webhook response', async t => {
    const keys = { vat: fresh(), payments: fresh() };
    let fetcher, confirmedTicket, deliveries = 0, sends = 0, unexpected = 0;
    const ready = async (name, request) => {
        assert.equal(name, 'pay');
        const response = await fetcher.fetch(request.url, { method: request.method, headers: request.headers, body: await request.text() });
        if (++deliveries === 1) throw new Error('lost response');
        return response;
    };
    // No network. Drop the operator response too, then let it observe the matching final state.
    const views = { get_card_upload_fee: '500', get_publication: publication, get_ticket: null, get_media_job: null };
    const rpc = async request => {
        const { method, params, id } = await request.json();
        const reply = result => Response.json({ id, jsonrpc: '2.0', result });
        if (method === 'query' && params.request_type === 'view_access_key') {
            return reply({ block_hash: '1'.repeat(32), block_height: 10, nonce: sends,
                permission: { FunctionCall: { receiver_id: market.market, allowance: null,
                    method_names: ['issue_card_ticket', 'issue_card_upload', 'void_card_ticket', 'void_card_upload'] } } });
        }
        if (method === 'query' && Object.hasOwn(views, params.method_name)) {
            return reply({ result: [...Buffer.from(JSON.stringify(views[params.method_name]))] });
        }
        if (method === 'send_tx') { sends++; views.get_ticket = confirmedTicket; }
        else unexpected++;
        return new Response(null, { status: 503 });
    };
    const payment = createPayment({ origin, market, keys, rpc, reader: randomBytes(32).toString('hex'), ready });
    const bundle = await build({ entryPoints: [fileURLToPath(new URL('src/index.ts', service))],
        bundle: true, write: false, platform: 'browser', format: 'esm', external: ['cloudflare:workers', 'node:*'],
        banner: { js: "import {createRequire} from 'node:module'; const require=createRequire('file:///index.js');" }, alias: { util: 'node:util' } });
    const mf = new Miniflare({ ...convertV4MiniflareOptions({
        modules: true, script: bundle.outputFiles[0].text, cf: { country: 'US' }, host: '127.0.0.1', port: 0,
        compatibilityDate: '2024-09-23', compatibilityFlags: ['nodejs_compat', 'handle_cross_request_promise_resolution'],
        log: new Log(LogLevel.ERROR), ...payment.worker,
    }), enableDevRegistry: false });
    t.after(() => mf.dispose());
    const db = await mf.getD1Database('REFUNDS');
    await payment.init(db);
    fetcher = await mf.getWorker();
    const api = (path, body) => fetcher.fetch('https://pay.invalid' + path, post(body));
    const checkout = (body, action = 'confirm') => payment.handle(new Request(origin + '/__local/checkout/' + action, post(body)));
    const status = id => db.prepare('SELECT status FROM card_orders WHERE order_id=?').bind(id).first('status');
    const issued = async id => {
        for (let i = 0; i < 80 && await status(id) !== 'issued'; i++) await delay(50);
        assert.equal(await status(id), 'issued');
    };
    assert.equal((await payment.worker.outboundService(new Request('https://other.invalid/', post({})))).status, 403);
    assert.equal((await api('/v1/payout-review', {})).status, 503);
    assert.equal((await api('/v1/creator-payouts', {})).status, 503);
    assert.equal((await api('/webhooks/card', {})).status, 401);

    const cancelled = await api('/v1/card-uploads', { ...upload, order_id: 'd'.repeat(32), job_id: 'abandoned' });
    const abandoned = await cancelled.json();
    assert.equal((await api('/v1/card-uploads/' + abandoned.order_id + '/cancel', {})).status, 200);
    assert.equal((await checkout({ jwt: abandoned.checkout.jwt, offerId: abandoned.checkout.offer_id })).status, 409);

    const draft = await api('/v1/card-uploads', upload);
    assert.equal(draft.status, 201);
    const stale = await draft.json();
    const order = await (await api('/v1/card-uploads', upload)).json();
    assert.equal((await checkout({ jwt: stale.checkout.jwt, offerId: stale.checkout.offer_id })).status, 403);
    const auth = { jwt: order.checkout.jwt, offerId: order.checkout.offer_id };
    const foreign = post(auth);
    foreign.headers.Origin = 'https://other.invalid';
    assert.equal((await payment.handle(new Request(origin + '/__local/checkout/confirm', foreign))).status, 403);
    assert.deepEqual(await (await checkout(auth, 'session')).json(), { amount: '5.00' });
    assert.equal((await checkout({ ...auth, amount: '0.01' })).status, 400);
    assert.equal((await checkout({ ...auth, offerId: 'V000000_US' })).status, 403);
    assert.equal((await checkout({ ...auth, jwt: 'stale' })).status, 403);
    assert.equal(await status(order.order_id), 'awaiting_payment');
    assert.equal(deliveries, 0);
    views.get_media_job = { job_id: upload.job_id, creator_id: creator, fee_asset: 'CARD_USD',
        fee_amount: '500', fee_quote_hash: order.payment_reference_hmac, status: 'Authorized' };
    const results = await Promise.all([checkout(auth), checkout(auth)]);
    assert.deepEqual(results.map(r => r.status), [200, 200]);
    assert.equal((await checkout(auth)).status, 200);
    await issued(order.order_id);
    assert.equal(deliveries, 1);
    assert.equal(sends, 0);

    const ticket = fresh();
    const opened = await api('/v1/card-orders', { ticket_public_key: ticket.getPublicKey().toString(),
        publication_id: publication.publication_id, consent_version: 'instant-access-en-test' });
    assert.equal(opened.status, 201);
    const sale = await opened.json();
    const session = { jwt: sale.checkout.jwt, offerId: sale.checkout.offer_id };
    assert.equal((await checkout(session)).status, 409);
    const device = { session_public_key: fresh().getPublicKey().toString(), certificate_sha256: 'c'.repeat(64),
        expires_at_ms: String(Date.now() + 600_000) };
    const message = ['youtick.market-v2.ticket-sig.v1', 'testnet', market.market, 'card_purchase', sale.ticket_id,
        device.expires_at_ms, sale.publication_id, device.session_public_key, device.certificate_sha256,
        sale.payment_reference_hmac, sale.gross_minor, sale.currency].join('\n');
    device.signature = Buffer.from(ticket.sign(Buffer.from(message)).signature).toString('base64');
    assert.equal((await api('/v1/card-orders/' + sale.order_id + '/device', device)).status, 200);
    confirmedTicket = { rail: 'card', ticket_id: sale.ticket_id, card: { payment_reference_hmac: sale.payment_reference_hmac } };
    assert.equal((await checkout(session)).status, 200);
    await issued(sale.order_id);
    assert.equal(deliveries, 2);
    assert.equal(sends, 1);
    assert.equal(unexpected, 0);
    const rows = await db.prepare("SELECT amount_minor FROM card_ledger WHERE kind='sale' ORDER BY amount_minor").all();
    assert.deepEqual(rows.results.map(row => row.amount_minor), [500, 765]);
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM creator_card_payments').first('n'), 0);
});
