import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import market from '../../protocol/youtick-market-v2/direct-testnet.json' with { type: 'json' };
import vectors from '../../protocol/youtick-market-v2/golden-vectors.json' with { type: 'json' };
import { readCreatorReport } from '../../read-model/creator-report.ts';
import { startCatalog } from './catalog.mjs';

const require = createRequire(new URL('../../workers/relayer/package.json', import.meta.url));
const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = require('miniflare');
const hash = height => String(height).repeat(44);
const timestamp = 1800000000000;
const header = height => ({ height, hash: hash(height), prev_hash: hash(height - 1),
    timestamp_nanosec: String(BigInt(timestamp + height) * 1000000n) });

test('local D1 reports follow final Market receipts, including delayed confirmations and replays', async t => {
    const mf = new Miniflare({ ...convertV4MiniflareOptions({
        modules: true, script: 'export default {}', host: '127.0.0.1', port: 0, cf: { country: 'US' },
        compatibilityDate: '2024-09-23', log: new Log(LogLevel.ERROR), d1Databases: ['MARKET_READ_MODEL'],
    }), enableDevRegistry: false });
    let catalog;
    t.after(async () => { await catalog?.close(); await mf.dispose(); });
    const db = await mf.getD1Database('MARKET_READ_MODEL');
    const report = () => readCreatorReport(db, 'testnet', market.market, creator_id);
    let tip = 1, final = false, failWrite = false;
    const transactions = [market.bridge, market.payments, market.payments].map((signer_id, i) =>
        ({ signer_id, receiver_id: market.market, hash: hash(i + 6) }));
    const event = vectors.events.card_ticket_issued;
    const { creator_id, publication_id } = event.data[0];
    const publication = { standard: 'youtick_market', version: '1.0.0', event: 'publication_finalized', data: [{
        contract_id: market.market, predecessor_account_id: market.bridge, block_height: '3',
        block_timestamp_ms: String(timestamp + 3), idempotency_key: 'publication:test',
        publication_id, account_id: creator_id, title: 'Local screening', generation: 1, amount: '5000000',
        playback_id: 'local-test', availability: 'ACTIVE', published_at_ms: timestamp + 3,
    }] };
    const chunk = { chunk_hash: hash(8), height_included: 2, tx_root: hash(9) };
    const query = async (method, params) => {
        if (method === 'block') {
            const height = params.finality === 'final' ? tip : Number(params.block_id[0]);
            return { header: header(height), chunks: height === 2 ? [chunk] : [] };
        }
        if (method === 'chunk' && params.chunk_id === chunk.chunk_hash) return { header: chunk, transactions };
        assert.equal(method, 'tx');
        const i = transactions.findIndex(tx => tx.hash === params.tx_hash);
        const tx = transactions[i];
        const receiptId = hash(i + 1);
        assert.deepEqual(params, { tx_hash: tx.hash, sender_account_id: tx.signer_id, wait_until: 'FINAL' });
        return { final_execution_status: final ? 'FINAL' : 'EXECUTED_OPTIMISTIC', transaction: tx,
            transaction_outcome: { outcome: { receipt_ids: [receiptId] } },
            receipts_outcome: [{ block_hash: hash(i === 0 ? 3 : 4), id: receiptId, outcome: { executor_id: market.market,
                status: i === 2 ? { Failure: {} } : { SuccessValue: '' },
                logs: ['EVENT_JSON:' + JSON.stringify(i === 0 ? publication : event)] } }] };
    };
    catalog = await startCatalog({ db: {
        prepare: sql => db.prepare(sql),
        async batch(statements) {
            if (failWrite && (await report()).height === 3) {
                failWrite = false;
                throw new Error('D1 unavailable');
            }
            return db.batch(statements);
        },
    }, market, query });
    const until = async check => {
        for (let i = 0; i < 100 && !check(); i++) await delay(20);
        assert.ok(check(), JSON.stringify(catalog.status()));
    };
    assert.deepEqual((await report()).items, []);
    tip = 3;
    catalog.observe('send_tx');
    await until(() => !catalog.status().healthy);
    assert.equal((await report()).height, 1);
    tip = 4;
    final = true;
    failWrite = true;
    catalog.observe('tx');
    await until(() => !failWrite && catalog.status().height === 3);
    assert.equal((await report()).items[0].tickets, 0);
    catalog.observe('tx');
    await until(() => catalog.status().height === 4);
    tip = 5;
    catalog.observe('tx');
    await until(() => catalog.status().height === 5);
    assert.deepEqual(catalog.status(), { height: 5, events: 2, healthy: true });
    const [item] = (await report()).items;
    assert.equal(item.publication, publication_id);
    assert.equal(item.cards, 1);
    assert.equal(item.tickets, 1);
    assert.equal(item.settled, '0');
});
