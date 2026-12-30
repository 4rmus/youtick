// Disposable, direct-call Sandbox only. The RPC proxy wakes the scanner but cannot supply events.
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { applyFinalMarketBlockBatch } from '../apply-market-read-model-d1.mjs';
import { parseNeardataMarketBlock } from '../fetch-neardata-market-block.mjs';

const require = createRequire(new URL('../../workers/relayer/package.json', import.meta.url));
const { unstable_splitSqlQuery } = require('wrangler');
const migrations = new URL('../../read-model/d1/', import.meta.url);

async function migrate(db) {
    for (const file of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
        const sql = await readFile(new URL(file, migrations), 'utf8');
        await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
    }
}

function parse(header, receipts, contractId) {
    return parseNeardataMarketBlock({
        block: { header }, shards: [{ receipt_execution_outcomes: receipts }],
    }, { network: 'testnet', contractId, blockHeight: header.height });
}

async function directReceipt(query, tx) {
    const result = await query('tx', { tx_hash: tx.hash, sender_account_id: tx.signer_id, wait_until: 'FINAL' });
    const ids = result.transaction_outcome?.outcome?.receipt_ids;
    const receipts = result.receipts_outcome?.filter(item => item.outcome.executor_id === tx.receiver_id);
    // The local role keys can only call Market directly. Never infer a callback's predecessor.
    if (result.final_execution_status !== 'FINAL' || result.transaction?.hash !== tx.hash
        || result.transaction.signer_id !== tx.signer_id || result.transaction.receiver_id !== tx.receiver_id
        || ids?.length !== 1 || receipts?.length !== 1 || receipts[0].id !== ids[0]) {
        throw new Error('Unconfirmed or unsupported local Market transaction');
    }
    return { execution_outcome: receipts[0], receipt: {
        predecessor_id: tx.signer_id, receiver_id: tx.receiver_id, receipt_id: ids[0],
    } };
}

export async function startCatalog({ db, market, query }) {
    await migrate(db);
    // startChain verifies that the new Market has no publications before the proxy starts.
    const initial = await query('block', { finality: 'final' });
    let cursor = parse(initial.header, [], market.market);
    await applyFinalMarketBlockBatch(db, [cursor]);
    let events = 0, healthy = true, stopped = false, requested = false, timer, running;
    let pending = [];

    // A transaction can execute after its own inclusion block. Keep the remaining parsed
    // blocks across a partial D1 failure even if the transaction is now behind our cursor.
    async function flush() {
        while (pending.length && !stopped) {
            const next = pending[0];
            await applyFinalMarketBlockBatch(db, [next], undefined, { replaceWatermark: cursor });
            events += next.events.length;
            cursor = next;
            pending.shift();
        }
    }

    async function scan() {
        if (pending.length) await flush();
        if (stopped) return;
        // Walk final ancestors even when a send response was lost or tx replies arrived out of order.
        const tip = await query('block', { finality: 'final' });
        const range = new Map();
        let block = tip;
        while (!stopped && block.header.hash !== cursor.block_hash) {
            const { header } = block;
            if (header.height <= cursor.block_height) throw new Error('Local catalog chain changed');
            range.set(header.hash, { block, receipts: [] });
            if (header.prev_hash === cursor.block_hash) break;
            block = await query('block', { block_id: header.prev_hash });
            if (block.header.hash !== header.prev_hash || block.header.height >= header.height) {
                throw new Error('Invalid local predecessor');
            }
        }
        const ordered = [...range.values()].reverse();
        for (const { block } of ordered) {
            if (stopped) return;
            for (const chunk of block.chunks) {
                if (chunk.height_included < block.header.height || chunk.tx_root === '1'.repeat(32)) continue;
                const data = await query('chunk', { chunk_id: chunk.chunk_hash });
                if (data.header.chunk_hash !== chunk.chunk_hash) throw new Error('Invalid local chunk');
                for (const tx of data.transactions) {
                    if (tx.receiver_id !== market.market) continue;
                    const item = await directReceipt(query, tx);
                    const target = range.get(item.execution_outcome.block_hash);
                    // FINAL can finish after the tip sampled above. Retry with a newer tip.
                    if (!target) {
                        const execution = await query('block', { block_id: item.execution_outcome.block_hash });
                        if (execution.header.height <= tip.header.height) throw new Error('Unknown local receipt block');
                        return 250;
                    }
                    target.receipts.push(item);
                }
            }
        }
        pending = ordered.filter(({ block, receipts }) => receipts.length || block === tip)
            .map(({ block, receipts }) => parse(block.header, receipts, market.market));
        await flush();
    }

    function schedule(delay) {
        if (stopped) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
            requested = false;
            running = scan().then(retry => {
                healthy = true;
                schedule(requested ? 100 : retry ?? 4000);
            }, () => {
                healthy = false;
                schedule(1000);
            }).finally(() => { running = undefined; });
        }, delay);
        timer.unref();
    }
    schedule(4000);
    return {
        observe(method) {
            if (requested || !['send_tx', 'broadcast_tx_async', 'broadcast_tx_commit', 'tx'].includes(method)) return;
            requested = true;
            if (!running) schedule(100);
        },
        status: () => ({ height: cursor.block_height, events, healthy }),
        async close() {
            stopped = true;
            clearTimeout(timer);
            await running;
        },
    };
}
