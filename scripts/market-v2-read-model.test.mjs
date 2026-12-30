import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { applyFinalMarketBlock } from './apply-market-read-model-d1.mjs';
import { parseNeardataMarketBlock } from './fetch-neardata-market-block.mjs';
import { rebuildMarketReadModel } from './rebuild-market-read-model.mjs';

const vectors = JSON.parse(await readFile(new URL('../protocol/youtick-market-v2/golden-vectors.json', import.meta.url), 'utf8'));
const CONTRACT_ID = vectors.fixture.contract_id;
const BLOCK_HASH = 'B6oE1UWkynBdztjt3CDPHv5er7q9PVqtYNUWBcC57SPX';
const TIMESTAMP_MS = 1_791_360_000_000;
const CRYPTO_TICKET = vectors.events.ticket_purchased.data[0].ticket_id;
const CARD_TICKET = vectors.events.card_ticket_issued.data[0].ticket_id;
// The earlier testnet code settled a crypto ticket on watch: its ticket_watched has no `settled`
// field, and a failed creator push emitted creator_payout_credited.
const { settled: _settled, ...legacyWatchedData } = vectors.events.ticket_watched.data[0];
const LEGACY_WATCHED = { ...vectors.events.ticket_watched, data: [legacyWatchedData] };
const LEGACY_PAYOUT_CREDITED = {
    ...vectors.events.ticket_watched,
    event: 'creator_payout_credited',
    data: [{ ticket_id: CRYPTO_TICKET, creator_id: vectors.fixture.creator_id,
        creator_usdc_micro: vectors.events.ticket_purchased.data[0].creator_usdc_micro }],
};

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function receiptId(height, index) {
    return `3zJTATjCZGHh3879mgT1XZTssqfkGku6zcbBG2dizT${BASE58[height % 58]}${BASE58[index % 58]}`;
}

function neardataBlock(height, events, predecessor = 'bridge.testnet') {
    return {
        block: { header: { height, hash: BLOCK_HASH, timestamp_nanosec: String((TIMESTAMP_MS + height) * 1_000_000) } },
        shards: [{
            receipt_execution_outcomes: events.map((value, index) => {
                const id = receiptId(height, index + 1);
                return {
                    execution_outcome: {
                        block_hash: BLOCK_HASH,
                        id,
                        outcome: { executor_id: CONTRACT_ID, logs: [`EVENT_JSON:${JSON.stringify(value)}`], status: { SuccessValue: '' } },
                    },
                    receipt: { predecessor_id: predecessor, receiver_id: CONTRACT_ID, receipt_id: id },
                };
            }),
        }],
    };
}

function parsed(height, events) {
    return parseNeardataMarketBlock(neardataBlock(height, events), { network: 'testnet', contractId: CONTRACT_ID, blockHeight: height });
}

async function database() {
    const sqlite = new DatabaseSync(':memory:');
    for (const file of ['0001_initial.sql', '0002_contiguous_watermark.sql', '0010_market_v2_tickets.sql']) {
        sqlite.exec(await readFile(new URL(`../read-model/d1/${file}`, import.meta.url), 'utf8'));
    }
    return {
        sqlite,
        prepare(sql) {
            return { bind: (...values) => ({ sql, values }) };
        },
        batch(statements) {
            sqlite.exec('BEGIN');
            try {
                for (const statement of statements) sqlite.prepare(statement.sql).run(...statement.values);
                sqlite.exec('COMMIT');
                return Promise.resolve(statements.map(() => ({ success: true })));
            } catch (error) {
                sqlite.exec('ROLLBACK');
                return Promise.reject(error);
            }
        },
    };
}

test('V2 ticket events are accepted with context derived from the receipt', () => {
    const block = parsed(500, [vectors.events.ticket_purchased, vectors.events.device_added]);
    assert.equal(block.events.length, 2);
    const [purchase] = block.events;
    assert.equal(purchase.event.version, '2.0.0');
    assert.deepEqual(
        Object.fromEntries(['contract_id', 'predecessor_account_id', 'block_height', 'block_timestamp_ms']
            .map((key) => [key, purchase.event.data[0][key]])),
        {
            contract_id: CONTRACT_ID,
            predecessor_account_id: 'bridge.testnet',
            block_height: '500',
            block_timestamp_ms: String(TIMESTAMP_MS + 500),
        },
    );
    assert.match(purchase.event.data[0].idempotency_key, /^v2:[A-Za-z0-9]+:0$/);
    // The protocol fields are kept unchanged.
    assert.equal(purchase.event.data[0].ticket_id, CRYPTO_TICKET);
    assert.equal(purchase.event.data[0].creator_usdc_micro, vectors.events.ticket_purchased.data[0].creator_usdc_micro);
});

test('V2 envelopes only carry V2 events, and V1 envelopes only V1 events', () => {
    const unknown = { ...vectors.events.ticket_purchased, event: 'ticket_teleported' };
    const v1Name = { ...vectors.events.ticket_purchased, event: 'media_job_authorized' };
    const v1Envelope = { ...vectors.events.ticket_purchased, version: '1.0.0' };
    for (const value of [unknown, v1Name, v1Envelope]) {
        assert.throws(() => parsed(501, [value]), /invalid_neardata_event/);
    }
    const revoked = {
        standard: 'youtick_market', version: '1.0.0', event: 'vat_key_revoked',
        data: [{ contract_id: CONTRACT_ID, predecessor_account_id: 'guardian.testnet', block_height: '502',
            block_timestamp_ms: String(TIMESTAMP_MS + 502), idempotency_key: 'governance:vat_key_revoked:guardian.testnet:1',
            key_version: 1 }],
    };
    const block = parseNeardataMarketBlock(neardataBlock(502, [revoked], 'guardian.testnet'),
        { network: 'testnet', contractId: CONTRACT_ID, blockHeight: 502 });
    assert.equal(block.events[0].event.event, 'vat_key_revoked');
});

test('direct Studio audit events survive replay without changing ticket balances', () => {
    for (const name of ['direct_studio_enabled', 'creator_wallet_bound', 'studio_recovery_enrolled', 'studio_key_rotated']) {
        const actor = name === 'creator_wallet_bound' ? 'artist.testnet' : 'admin.testnet';
        const fields = name === 'creator_wallet_bound' ? { account_id: 'a'.repeat(64), wallet_id: actor }
            : name === 'direct_studio_enabled' ? { actor_id: actor } : { account_id: 'a'.repeat(64), epoch: name === 'studio_key_rotated' ? 1 : 0 };
        const event = { standard: 'youtick_market', version: '1.0.0', event: name,
            data: [{ ...fields, contract_id: CONTRACT_ID, predecessor_account_id: actor, block_height: '503',
                block_timestamp_ms: String(TIMESTAMP_MS + 503), idempotency_key: 'studio:' + name }] };
        const block = parseNeardataMarketBlock(neardataBlock(503, [event], actor),
            { network: 'testnet', contractId: CONTRACT_ID, blockHeight: 503 });
        const result = rebuildMarketReadModel([...block.events, ...block.events]);
        assert.equal(result.governance_audit.length, 1);
        assert.equal(result.governance_audit[0].event_name, name);
        assert.equal(result.market_v2_tickets, undefined);
    }
});

test('a watch keeps a crypto ticket in escrow; only the earlier testnet code settled on watch', () => {
    const purchase = parsed(590, [vectors.events.ticket_purchased]).events;
    const current = rebuildMarketReadModel([...purchase, ...parsed(591, [vectors.events.ticket_watched]).events])
        .market_v2_tickets[0];
    assert.equal(vectors.events.ticket_watched.data[0].settled, false);
    assert.equal(current.status, 'watched');
    assert.equal(current.settled_at_ms, null);
    const legacy = rebuildMarketReadModel([...purchase, ...parsed(591, [LEGACY_WATCHED]).events]).market_v2_tickets[0];
    assert.equal(legacy.status, 'watched');
    assert.equal(legacy.settled_at_ms, TIMESTAMP_MS + 591);
    const bad = { ...vectors.events.ticket_watched, data: [{ ...vectors.events.ticket_watched.data[0], settled: 'no' }] };
    assert.throws(() => rebuildMarketReadModel([...purchase, ...parsed(591, [bad]).events]), /invalid_event_data/);
});

test('D1 escrow rows: purchased and watched-in-escrow tickets count, legacy settled watches do not', async () => {
    const db = await database();
    await applyFinalMarketBlock(db, parsed(650, [vectors.events.ticket_purchased]));
    await applyFinalMarketBlock(db, parsed(651, [vectors.events.ticket_watched]));
    const escrowRows = () => db.sqlite.prepare(`SELECT ticket_id FROM market_v2_tickets
        WHERE rail = 'crypto' AND status IN ('purchased', 'watched') AND settled_at_ms IS NULL`).all().length;
    assert.equal(escrowRows(), 1);
    await applyFinalMarketBlock(db, parsed(652, [LEGACY_WATCHED]));
    assert.equal(escrowRows(), 0);
    db.sqlite.close();
});

test('the reducer projects ticket lifecycles without devices or buyer accounts', () => {
    const records = [
        ...parsed(600, [vectors.events.ticket_purchased, vectors.events.card_ticket_issued, vectors.events.device_added]).events,
        ...parsed(601, [LEGACY_WATCHED, LEGACY_PAYOUT_CREDITED]).events,
        ...parsed(602, [vectors.events.card_ticket_voided, vectors.events.device_revoked]).events,
    ];
    const model = rebuildMarketReadModel(records);
    const tickets = Object.fromEntries(model.market_v2_tickets.map((row) => [row.ticket_id, row]));
    assert.deepEqual(Object.keys(tickets).sort(), [CRYPTO_TICKET, CARD_TICKET].sort());
    assert.equal(tickets[CRYPTO_TICKET].status, 'watched');
    assert.equal(tickets[CRYPTO_TICKET].settled_at_ms, TIMESTAMP_MS + 601);
    assert.equal(tickets[CRYPTO_TICKET].payout_credited_to_balance, 1);
    assert.equal(tickets[CRYPTO_TICKET].gross_amount, vectors.fixture.gross_usdc_micro);
    assert.equal(tickets[CARD_TICKET].status, 'voided');
    assert.equal(tickets[CARD_TICKET].rail, 'card');
    assert.equal(tickets[CARD_TICKET].currency, 'USD');
    assert.ok(!JSON.stringify(model.market_v2_tickets).includes(vectors.fixture.buyer_id));
    assert.equal(model.governance_audit.length, 0);
    // A status event for a ticket purchased before indexing started is skipped, as in D1.
    assert.equal(rebuildMarketReadModel(parsed(603, [vectors.events.ticket_refunded]).events).market_v2_tickets, undefined);
});

test('D1 projections match the reducer and stay ordered by block height', async () => {
    const db = await database();
    await applyFinalMarketBlock(db, parsed(700, [vectors.events.ticket_purchased, vectors.events.card_ticket_issued, vectors.events.device_added]));
    await applyFinalMarketBlock(db, parsed(701, [vectors.events.ticket_released]));
    await applyFinalMarketBlock(db, parsed(702, [vectors.events.card_ticket_voided, vectors.events.device_revoked]));
    const rows = db.sqlite.prepare('SELECT * FROM market_v2_tickets ORDER BY rail').all();
    assert.equal(rows.length, 2);
    const [card, crypto] = rows;
    assert.equal(card.status, 'voided');
    assert.equal(card.gross_amount, '500');
    assert.equal(card.vat_usdc_micro, '0');
    assert.equal(crypto.status, 'released');
    assert.equal(crypto.settled_at_ms, TIMESTAMP_MS + 701);
    assert.equal(crypto.purchased_at_ms, TIMESTAMP_MS + 700);
    assert.equal(crypto.creator_usdc_micro, vectors.events.ticket_released.data[0].creator_usdc_micro);
    // Device events reach chain_events only.
    const events = db.sqlite.prepare('SELECT event_name, event_version FROM chain_events ORDER BY block_height, event_index, receipt_id').all();
    assert.ok(events.some((row) => row.event_name === 'device_added' && row.event_version === '2.0.0'));
    assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM governance_audit').get().n, 0);
    db.sqlite.close();
});

test('D1 rows equal the reducer output for the same final blocks, including replays', async () => {
    const blocks = [
        parsed(800, [vectors.events.ticket_purchased, vectors.events.card_ticket_issued]),
        parsed(801, [vectors.events.ticket_watched, vectors.events.ticket_purchased]),
        parsed(802, [LEGACY_PAYOUT_CREDITED, vectors.events.card_ticket_voided]),
        parsed(803, [vectors.events.ticket_refunded]),
    ];
    // A refund for a ticket D1 never saw (and the reducer skips) must not create a row.
    blocks[3].events[0].event.data[0].ticket_id = 'c'.repeat(64);
    const db = await database();
    for (const block of blocks) await applyFinalMarketBlock(db, block);
    const columns = ['ticket_id', 'publication_id', 'creator_id', 'rail', 'status', 'gross_amount', 'currency',
        'vat_usdc_micro', 'platform_usdc_micro', 'creator_usdc_micro', 'purchased_at_ms', 'settled_at_ms',
        'payout_credited_to_balance', 'source_block_height'];
    const fromD1 = db.sqlite.prepare(`SELECT ${columns.join(', ')} FROM market_v2_tickets ORDER BY ticket_id`).all()
        .map((row) => ({ ...row }));
    const fromReducer = rebuildMarketReadModel(blocks.flatMap((block) => block.events)).market_v2_tickets
        .map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])))
        .sort((left, right) => left.ticket_id.localeCompare(right.ticket_id));
    assert.deepEqual(fromD1, fromReducer);
    assert.equal(fromD1.length, 2);
    db.sqlite.close();
});

test('market-v2 producer and the indexer share the V2 catalog', async () => {
    const [contract, neardata, rebuild, schema] = await Promise.all([
        readFile(new URL('../contracts/market-v2/src/lib.rs', import.meta.url), 'utf8'),
        readFile(new URL('./fetch-neardata-market-block.mjs', import.meta.url), 'utf8'),
        readFile(new URL('./rebuild-market-read-model.mjs', import.meta.url), 'utf8'),
        readFile(new URL('../protocol/youtick-market-v2/schema.json', import.meta.url), 'utf8'),
    ]);
    const sorted = (values) => [...new Set(values)].sort();
    const setValues = (source, name) => sorted([...source.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\);`))[1]
        .matchAll(/'([a-z][a-z0-9_]*)'/g)].map((match) => match[1]));
    const emittedV2 = sorted([...contract.matchAll(/emit_market_v2_event\(\s*"([a-z][a-z0-9_]*)"/g)].map((match) => match[1]));
    const emittedV1 = sorted([...contract.matchAll(/emit_(?:market|governance)_event\(\s*"([a-z][a-z0-9_]*)"/g)].map((match) => match[1]));
    const protocolEvents = sorted(JSON.parse(schema).$defs.event.properties.event.enum);
    // creator_payout_credited stays in the catalog for the earlier testnet code's history.
    assert.deepEqual(protocolEvents.filter((name) => !emittedV2.includes(name)), ['creator_payout_credited']);
    assert.deepEqual(emittedV2.filter((name) => !protocolEvents.includes(name)), []);
    assert.deepEqual(setValues(neardata, 'MARKET_V2_EVENT_CATALOG'), protocolEvents);
    assert.deepEqual(setValues(rebuild, 'MARKET_V2_CATALOG'), protocolEvents);
    // Every 1.0.0 event the V2 contract emits is accepted by both consumers.
    const acceptedV1 = sorted([...setValues(neardata, 'EVENT_CATALOG'), ...setValues(neardata, 'MARKET_V2_V1_ENVELOPE_EVENTS')]);
    assert.deepEqual(emittedV1.filter((name) => !acceptedV1.includes(name)), []);
    assert.deepEqual(setValues(rebuild, 'MARKET_V2_V1_ENVELOPE_EVENTS'), setValues(neardata, 'MARKET_V2_V1_ENVELOPE_EVENTS'));
});

test('creator report separates pending, settled and reversed sales without exposing individual tickets', async () => {
    const { readCreatorReport } = await import('../read-model/creator-report.ts');
    const db = await database();
    const report = () => readCreatorReport({ ...db, batch: async statements => statements.map(({ sql, values }) => ({
        success: true, results: db.sqlite.prepare(sql).all(...values),
    })) }, 'testnet', CONTRACT_ID, vectors.fixture.creator_id);
    await assert.rejects(report(), /report_unavailable/);
    const insert = db.sqlite.prepare("INSERT INTO publications VALUES ('testnet', ?, ?, ?, 'Film', 1, '5000000', 'playback', 'ACTIVE', 123, 799)");
    insert.run(CONTRACT_ID, 'job-001', vectors.fixture.creator_id);
    insert.run(CONTRACT_ID, 'other', 'someone.testnet');
    insert.run(CONTRACT_ID, 'empty', vectors.fixture.creator_id);
    const first = parsed(800, [vectors.events.ticket_purchased, vectors.events.card_ticket_issued]);
    await applyFinalMarketBlock(db, first);
    await applyFinalMarketBlock(db, parsed(801, [vectors.events.ticket_watched]));
    const initial = await report();
    assert.equal(initial.withdrawn, '0');
    assert.equal(initial.items.length, 2);
    const work = initial.items.find(row => row.publication === 'job-001');
    assert.deepEqual(work, { publication: 'job-001', generation: 1, tickets: 2, cards: 1, starts: 1, reversed: 0,
        cardVoids: 0, gross: '5000000', refunded: '0', excluded: '0', vat: '833334', commission: '208333',
        pending: '3958333', settled: '0' });
    assert.equal(initial.items.find(row => row.publication === 'empty').tickets, 0);
    assert.ok(!JSON.stringify(initial).includes(CRYPTO_TICKET));
    db.sqlite.exec("UPDATE publications SET availability='TAKEDOWN' WHERE publication_id='job-001'");
    const removed = (await report()).items.find(row => row.publication === 'job-001');
    assert.deepEqual(removed, { ...work, excluded: work.gross, vat: '0', commission: '0', pending: '0' });
    db.sqlite.exec("UPDATE publications SET availability='ACTIVE' WHERE publication_id='job-001'");
    await applyFinalMarketBlock(db, parsed(802, [vectors.events.ticket_released, vectors.events.card_ticket_voided]));
    db.sqlite.exec("UPDATE publications SET availability='TAKEDOWN' WHERE publication_id='job-001'");
    const huge = '99999999999999999999';
    db.sqlite.prepare("UPDATE market_v2_tickets SET creator_usdc_micro = ?, gross_amount = ? WHERE rail = 'crypto'")
        .run(huge, String(BigInt(huge) + 1041667n));
    const after = (await report()).items.find(row => row.publication === 'job-001');
    assert.deepEqual(after, { ...work, reversed: 1, cardVoids: 1, pending: '0', settled: huge, gross: '100000000000001041666' });
    db.sqlite.close();
});

test('creator earnings remove refunded sales once and count only successful withdrawals by this account', async () => {
    const { readCreatorReport } = await import('../read-model/creator-report.ts');
    const db = await database();
    const creator = vectors.fixture.creator_id;
    db.sqlite.prepare("INSERT INTO publications VALUES ('testnet', ?, 'job-001', ?, 'Film', 1, '8000000', 'playback', 'ACTIVE', 123, 799)")
        .run(CONTRACT_ID, creator);
    const sale = vectors.events.ticket_purchased;
    const another = ticket_id => ({ ...sale, data: [{ ...sale.data[0], ticket_id }] });
    await applyFinalMarketBlock(db, parsed(800, [sale, another('a'.repeat(64)), another('b'.repeat(64))]));
    const refund = parsed(801, [vectors.events.ticket_refunded]);
    await applyFinalMarketBlock(db, refund);
    await applyFinalMarketBlock(db, refund);
    const insert = db.sqlite.prepare('INSERT INTO withdrawal_history VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 800)');
    for (const id of ['one', 'two']) insert.run('testnet', CONTRACT_ID, id, creator, 'USDC', '9007199254740993', 'creator_balance_withdrawal_succeeded');
    insert.run('testnet', CONTRACT_ID, 'failed', creator, 'USDC', '1', 'creator_balance_withdrawal_failed');
    insert.run('testnet', CONTRACT_ID, 'inflight', creator, 'USDC', '2', 'creator_balance_withdrawal_started');
    insert.run('testnet', CONTRACT_ID, 'other', 'someone.testnet', 'USDC', '4', 'creator_balance_withdrawal_succeeded');
    insert.run('testnet', 'another.testnet', 'foreign', creator, 'USDC', '8', 'creator_balance_withdrawal_succeeded');
    const report = await readCreatorReport({ ...db, batch: async statements => statements.map(({ sql, values }) => ({
        success: true, results: db.sqlite.prepare(sql).all(...values),
    })) }, 'testnet', CONTRACT_ID, creator);
    assert.equal(report.withdrawn, '18014398509481986');
    assert.deepEqual(report.items, [{ publication: 'job-001', generation: 1, tickets: 3, cards: 0, starts: 0, reversed: 1,
        cardVoids: 0, gross: '15000000', refunded: '5000000', excluded: '0', vat: '1666668', commission: '416666',
        pending: '7916666', settled: '0' }]);
    db.sqlite.close();
});
