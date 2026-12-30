import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { constants, DatabaseSync } from 'node:sqlite';

const payments = [
    'card_events', 'card_ledger', 'card_orders', 'card_settlements', 'creator_card_payments',
    'creator_payout_approvals', 'creator_payout_requests', 'payout_passkey_counters', 'payout_proofs', 'refund_requests',
];
const catalog = [
    'chain_events', 'current_catalog_state', 'current_publications', 'finality_watermarks', 'governance_audit',
    'market_v2_tickets', 'media_jobs', 'operator_outbox_archives', 'publications', 'sale_ledger',
    'upload_job_archives', 'viewer_entitlements', 'withdrawal_history',
];

function build(source, expected) {
    const folder = resolve(import.meta.dirname, '..', source);
    const files = readdirSync(folder).filter(name => name.endsWith('.sql')).sort();
    const db = new DatabaseSync(':memory:');
    try {
        // Keep migrations inside this image, including any future ATTACH or VACUUM INTO.
        db.setAuthorizer(action => action === constants.SQLITE_ATTACH ? constants.SQLITE_DENY : constants.SQLITE_OK);
        for (const [i, name] of files.entries()) {
            const path = join(folder, name);
            if (!name.startsWith(String(i + 1).padStart(4, '0') + '_') || !lstatSync(path).isFile()) {
                throw new Error('Invalid local migration sequence');
            }
            db.exec(readFileSync(path, 'utf8'));
        }
        const tables = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'").get().n;
        if (tables !== expected.length) throw new Error('Unexpected local table count');
        let rows = 0;
        for (const table of expected) rows += db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n;
        const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
        const foreignKeyViolations = db.prepare('PRAGMA foreign_key_check').all().length;
        if (rows || integrity !== 'ok' || foreignKeyViolations) throw new Error('Invalid or nonempty local database');
        return { bytes: db.serialize(), report: { migrations: files.length, tables, rows, integrity, foreignKeyViolations } };
    } finally {
        db.close();
    }
}

export function createLocalDatabases(directory) {
    const target = resolve(directory);
    if (!lstatSync(dirname(target)).isDirectory()) throw new Error('Expected a real parent directory');
    const paymentImage = build('workers/payment-service/migrations', payments);
    const catalogImage = build('read-model/d1', catalog);

    // SQLite never opens a destination path. Leave any partial output in place on failure.
    mkdirSync(target, { mode: 0o700 });
    const options = { flag: 'wx', mode: 0o600 };
    writeFileSync(join(target, 'payments.sqlite'), paymentImage.bytes, options);
    writeFileSync(join(target, 'catalog.sqlite'), catalogImage.bytes, options);
    return { payments: paymentImage.report, catalog: catalogImage.report };
}
