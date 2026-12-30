import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { wrapSqlite } from './test-support/sqlite-d1.mjs';
import { applyCardEvent } from './card-events';
import { readCardEarnings, recordCardCosts } from './card-earnings';
import {
    approvePayout, approveRequestedPayout, cancelApproval, creatorPayouts, payoutOverview,
    recordPayout, recordSettlement, requestPayout,
} from './card-payouts';

const cli = fileURLToPath(new URL('../scripts/payment-backup.mjs', import.meta.url));
const tables = ['refund_requests', 'card_orders', 'card_events', 'card_ledger', 'card_settlements', 'creator_card_payments',
    'creator_payout_approvals', 'creator_payout_requests', 'payout_proofs', 'payout_passkey_counters'];
const creator = 'a'.repeat(64);
const now = 1791000000000;
const reviewer = 'd'.repeat(64);
const payment = { creator, approval_id: 'approval-1', currency: 'USD', amount_minor: 150, receipt_ref: 'private-receipt', paid_at_ms: now, confirmed: true };
let dir, source, archive, restored, key, db;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'youtick-recovery-'));
    source = join(dir, 'source.sqlite');
    archive = join(dir, 'backup.ytb');
    restored = join(dir, 'restored.sqlite');
    key = randomBytes(32).toString('hex');
    db = new DatabaseSync(source);
    db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`);
    const migrations = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
        db.exec(readFileSync(new URL(name, migrations), 'utf8'));
        db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').run(name);
    }
});

afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true });
});

function run(command, input, output, secret = key) {
    const result = spawnSync(process.execPath, [cli, command, input, output], { encoding: 'utf8', input: secret + '\n', timeout: 5000 });
    expect(result.error).toBeUndefined();
    for (const value of [key, dir, 'private-', creator]) expect(result.stdout + result.stderr).not.toContain(value);
    return result;
}

function approve(d1, currency = 'USD', approval_id = payment.approval_id) {
    return approvePayout(d1, 'cleeng', { creator, currency, amount_minor: 150, approval_id, confirmed: true }, now, reviewer);
}

async function sale(n, currency = 'USD') {
    const order = String(n).padStart(32, '0');
    db.prepare(`INSERT INTO card_orders (order_id,provider,provider_order_id,provider_payment_id,payment_reference_hmac,
        publication_id,creator_id,ticket_id,ticket_public_key,gross_minor,currency,status,created_at_ms,updated_at_ms)
        VALUES (?,'cleeng',?,?,?,?,?,?,?,500,'USD','created',?,?)`)
        .run(order, 'offer-' + n, String(n), order.repeat(2), 'film-' + n, creator, order.repeat(2), 'private-ticket', now, now);
    const event = { providerOrderId: 'offer-' + n, providerPaymentId: String(n), providerEventId: 'sale-' + n,
        kind: 'purchase', amountMinor: 500, currency: 'USD', charge: { gross: 600, vat: 100, currency }, occurredAtMs: now };
    const d1 = wrapSqlite(db);
    await applyCardEvent(d1, 'cleeng', event, now);
    db.prepare("UPDATE card_orders SET status='issued' WHERE order_id=?").run(order);
    const ids = { provider_order_id: 'offer-' + n, provider_payment_id: String(n), currency };
    await recordCardCosts(d1, 'cleeng', { ...ids, report_id: 'cost-' + n, gross_minor: 600, vat_minor: 100, fee_minor: 25 });
    const settlement = { ...ids, creator, settlement_ref: 'credit-' + n, amount_minor: 475, received_at_ms: now };
    return { event, settlement };
}

it('recovers the committed snapshot, balances, constraints and replay protection after the source changes', async () => {
    const d1 = wrapSqlite(db);
    const { event, settlement } = await sale(1);
    await recordSettlement(d1, 'cleeng', settlement, now);
    await approve(d1);
    await recordPayout(d1, 'cleeng', payment, now, reviewer);
    await sale(2);
    const eur = await sale(3, 'EUR');
    await recordSettlement(d1, 'cleeng', eur.settlement, now);
    await approve(d1, 'EUR', 'approval-2');
    await recordPayout(d1, 'cleeng', { ...payment, approval_id: 'approval-2', receipt_ref: 'other', currency: 'EUR' }, now, reviewer);
    await approve(d1, 'USD', 'approval-3');
    await applyCardEvent(d1, 'cleeng', { ...eur.event, kind: 'refund', providerEventId: 'report:full',
        amountMinor: 600, currency: 'EUR' }, now);
    db.exec("UPDATE card_orders SET status='voided' WHERE provider_payment_id='3'");
    await sale(4, 'TRY');
    db.exec("UPDATE card_orders SET status='paid', pending_tx_hash='private-pending' WHERE provider_payment_id='4'");
    const reversing = await sale(5, 'GBP');
    await applyCardEvent(d1, 'cleeng', { ...reversing.event, kind: 'chargeback_lost', providerEventId: 'report:lost',
        amountMinor: 600, currency: 'GBP' }, now);
    db.exec("UPDATE card_orders SET pending_tx_hash='private-void' WHERE status='void_pending'");
    await sale(6);
    db.exec(`UPDATE card_orders SET upload_request='{"purpose":"upload"}', device_signature=NULL WHERE provider_payment_id='6';
        UPDATE card_ledger SET upload_payment_id='6' WHERE provider_event_id='sale-6'`);
    await applyCardEvent(d1, 'cleeng', { ...event, kind: 'refund', providerOrderId: 'missing', providerEventId: 'unmatched',
        amountMinor: 100, currency: 'XXX' }, now);
    db.prepare(`INSERT INTO refund_requests(request_id,ticket_id,publication_id,refund_to,expires_at_ms,signature,reason,status,created_at_ms)
        VALUES (?,?,'film','private-recipient',?,'private-signature',?,'pending',?)`)
        .run('1'.repeat(32), '2'.repeat(64), now, "private-detail · Gösterim açılmadı. 'quotes'\n", now);
    for (const [status, digit] of [['refunded', '3'], ['declined', '4']]) {
        db.prepare(`INSERT INTO refund_requests(request_id,ticket_id,publication_id,refund_to,expires_at_ms,signature,reason,
            status,created_at_ms,decided_at_ms,decision_note,tx_hash)
            VALUES (?,?,'film','private-refund',?,'private-signature','private-reason',?,?,?,?,?)`)
            .run(digit.repeat(32), digit.repeat(64), now, status, now - 10, now,
                status === 'declined' ? 'private-note' : null, status === 'refunded' ? 'private-hash' : null);
    }
    db.prepare('INSERT INTO payout_proofs(digest,expires_at_ms) VALUES (?,?)').run('3'.repeat(64), now - 1);
    db.prepare('INSERT INTO payout_passkey_counters(digest,counter) VALUES (?,?)').run('4'.repeat(64), 42);
    const before = await readCardEarnings(d1, 'cleeng', creator);
    expect(before.balances).toEqual([
        { currency: 'EUR', pending: 0, payable: 0, paid: 150, offset: 150, review: true },
        { currency: 'GBP', pending: 450, payable: 0, paid: 0, offset: 0, review: true },
        { currency: 'USD', pending: 450, payable: 300, paid: 150, offset: 0, review: false },
    ]);
    const rows = sql => [...tables, 'd1_migrations'].map(table => sql.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
    const original = rows(db);
    db.exec("BEGIN; UPDATE card_orders SET pending_tx_hash='uncommitted'");
    const saved = run('backup', source, archive);
    expect(saved.status, saved.stderr).toBe(0);
    expect(JSON.parse(saved.stdout)).toMatchObject({ schemaThrough: '0011_payout_proofs.sql', counts: {
        refund_requests: 3, card_orders: 6, card_events: 9, card_ledger: 8, card_settlements: 2, creator_card_payments: 2, creator_payout_approvals: 3,
        creator_payout_requests: 0, payout_proofs: 1, payout_passkey_counters: 1,
    } });
    db.exec("ROLLBACK; UPDATE creator_card_payments SET amount_minor=99");
    expect(statSync(archive).mode & 0o777).toBe(0o600);
    expect(readFileSync(archive).includes(Buffer.from('private-'))).toBe(false);
    const recovered = run('restore', archive, restored);
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout)).toEqual({ ...JSON.parse(saved.stdout), command: 'restore' });
    expect(statSync(restored).mode & 0o777).toBe(0o600);
    const copy = new DatabaseSync(restored);
    try {
        expect(rows(copy)).toEqual(original);
        const recoveredDb = wrapSqlite(copy);
        expect(await readCardEarnings(recoveredDb, 'cleeng', creator)).toEqual(before);
        expect(await applyCardEvent(recoveredDb, 'cleeng', event, now)).toBe('duplicate');
        expect(await recordSettlement(recoveredDb, 'cleeng', settlement, now)).toBe('duplicate');
        expect(await recordPayout(recoveredDb, 'cleeng', payment, now, reviewer)).toBe('duplicate');
        await expect(recordPayout(recoveredDb, 'cleeng', { ...payment, amount_minor: 1 }, now, reviewer)).rejects.toThrow('payout_mismatch');
        expect(() => copy.prepare("UPDATE refund_requests SET status='invalid'").run()).toThrow();
        expect(() => copy.prepare(`INSERT INTO refund_requests SELECT ?, ticket_id, publication_id, refund_to,
            expires_at_ms, signature, reason, status, created_at_ms, decided_at_ms, decision_note, tx_hash
            FROM refund_requests WHERE status='pending'`).run('f'.repeat(32))).toThrow(/UNIQUE/);
        expect(rows(copy)).toEqual(original);
    } finally { copy.close(); }
});

it('rejects a wrong key, truncation or a changed byte without publishing any database', () => {
    expect(run('backup', source, archive).status).toBe(0);
    const bytes = readFileSync(archive);
    const prior = readdirSync(dir);
    expect(run('restore', archive, restored, randomBytes(32).toString('hex')).status).toBe(1);
    for (const index of [0, Math.floor(bytes.length / 2), bytes.length - 1]) {
        const changed = Buffer.from(bytes);
        changed[index] ^= 1;
        writeFileSync(archive, changed);
        expect(run('restore', archive, restored).status).toBe(1);
    }
    writeFileSync(archive, bytes.subarray(0, -15));
    expect(run('restore', archive, restored).status).toBe(1);
    expect(readdirSync(dir)).toEqual(prior);
});

it('never overwrites the source, another backup, a symlink or leftover SQLite sidecars', () => {
    expect(run('backup', source, archive).status).toBe(0);
    const bytes = readFileSync(archive);
    expect(run('backup', source, archive).status).toBe(1);
    expect(readFileSync(archive).equals(bytes)).toBe(true);
    expect(run('restore', archive, source).status).toBe(1);
    writeFileSync(restored + '-wal', 'existing');
    expect(run('restore', archive, restored).status).toBe(1);
    symlinkSync(source, join(dir, 'link.sqlite'));
    expect(run('restore', archive, join(dir, 'link.sqlite')).status).toBe(1);
    expect(readFileSync(restored + '-wal', 'utf8')).toBe('existing');
});

it('refuses a hard-linked source, reserved SQLite suffixes and destinations in the checkout', () => {
    expect(run('backup', source, source + '-journal').status).toBe(1);
    expect(run('backup', source, fileURLToPath(new URL('../unsafe.ytb', import.meta.url))).status).toBe(1);
    const alias = join(dir, 'alias.sqlite');
    linkSync(source, alias);
    expect(run('backup', alias, archive).status).toBe(1);
    expect(run('backup', source, archive).status).toBe(1);
});

it('preserves the original schema of a pre-earnings backup without applying later migrations', () => {
    const old = join(dir, 'older.sqlite');
    const earlier = new DatabaseSync(old);
    try {
        const migrations = new URL('../migrations/', import.meta.url);
        for (const name of readdirSync(migrations).filter(name => /^000[1-5]_/.test(name)).sort()) {
            earlier.exec(readFileSync(new URL(name, migrations), 'utf8'));
        }
        earlier.exec("INSERT INTO card_events VALUES ('cleeng','orphan','refund',NULL,'unknown_order',1)");
    } finally { earlier.close(); }
    expect(run('backup', old, archive).status).toBe(0);
    const result = run('restore', archive, restored);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ schemaThrough: '0005_card_uploads.sql',
        counts: { card_orders: 0, card_events: 1, card_ledger: 0, refund_requests: 0 } });
    const copy = new DatabaseSync(restored, { readOnly: true });
    try {
        expect(copy.prepare("SELECT outcome FROM card_events").get().outcome).toBe('unknown_order');
        expect(copy.prepare("SELECT 1 FROM sqlite_schema WHERE name='card_settlements'").get()).toBeUndefined();
    } finally { copy.close(); }
});

it('rejects inconsistent migration history and unsupported application tables', () => {
    db.exec("UPDATE d1_migrations SET name='unexpected.sql' WHERE id=1");
    expect(run('backup', source, archive).status).toBe(1);
    db.exec('DROP TABLE d1_migrations; CREATE TABLE another_service(id INTEGER PRIMARY KEY)');
    expect(run('backup', source, archive).status).toBe(1);
});

it('rejects an invalid key, unsupported schema or dangling settlement before publishing a backup', () => {
    expect(run('backup', source, archive, 'short').status).toBe(1);
    db.exec("PRAGMA foreign_keys=OFF; INSERT INTO card_settlements VALUES ('missing','cleeng','line','1',100,'USD',1,1)");
    expect(run('backup', source, archive).status).toBe(1);
    db.exec('DELETE FROM card_settlements; DROP INDEX refund_requests_pending_ticket');
    expect(run('backup', source, archive).status).toBe(1);
    expect(readdirSync(dir)).not.toContain('backup.ytb');
});

it('opens the restored file in isolated local D1 and preserves subsequent receipt history on the next recovery', async () => {
    const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = await import('miniflare');
    async function withLocalD1(path, task) {
        const mf = new Miniflare({
            ...convertV4MiniflareOptions({
                modules: true, script: 'export default {}', compatibilityDate: '2024-09-23', cf: false,
                host: '127.0.0.1', port: 0, log: new Log(LogLevel.ERROR), d1Databases: { REFUNDS: 'RECOVERY_TEST_ONLY' },
                outboundService: () => new Response(null, { status: 403 }),
            }),
            resourcePersistencePath: path, enableDevRegistry: false,
        });
        try { await task(await mf.getD1Database('REFUNDS')); } finally { await mf.dispose(); }
    }
    // Discover the emulator's storage layout in a disposable namespace, never a developer database.
    const probe = join(dir, 'layout');
    await withLocalD1(probe, d1 => d1.prepare('CREATE TABLE recovery_probe(id INTEGER)').run());
    const names = readdirSync(probe, { recursive: true }).filter(name => {
        if (!name.endsWith('.sqlite')) return false;
        const candidate = new DatabaseSync(join(probe, name), { readOnly: true });
        try { return candidate.prepare("SELECT 1 FROM sqlite_schema WHERE name='recovery_probe'").get(); }
        finally { candidate.close(); }
    });
    expect(names).toHaveLength(1);
    const home = join(dir, 'new-local-d1');
    const database = join(home, names[0]);
    mkdirSync(dirname(database), { recursive: true });
    const { settlement } = await sale(1);
    await recordSettlement(wrapSqlite(db), 'cleeng', settlement, now);
    const pending = 'awaiting-transfer';
    await approve(wrapSqlite(db), 'USD', pending);
    const euro = await sale(2, 'EUR');
    await recordSettlement(wrapSqlite(db), 'cleeng', euro.settlement, now);
    const beneficiary = '5'.repeat(32);
    const request = { creator, currency: 'EUR', amount_minor: 450, request_id: '7'.repeat(32) };
    const approval = { creator, currency: 'EUR', amount_minor: 450, approval_id: request.request_id, confirmed: true };
    const receipt = { ...approval, paid_at_ms: now + 1, receipt_ref: 'private-receipt-eur' };
    await requestPayout(wrapSqlite(db), 'cleeng', request, now, beneficiary);
    expect(run('backup', source, archive).status).toBe(0);
    expect(run('restore', archive, database).status).toBe(0);
    await withLocalD1(home, async d1 => {
        expect(await payoutOverview(d1, 'cleeng', '')).toMatchObject({
            accounts: [
                { currency: 'EUR', payable: 450, request: { request_id: request.request_id, beneficiary_ref: beneficiary } },
                { currency: 'USD', payable: 450, paid: 0, approval: { approval_id: pending, amount_minor: 150 } },
            ], history: [],
        });
        expect(await requestPayout(d1, 'cleeng', request, now, beneficiary)).toBe('duplicate');
        const proof = { ...approval, beneficiary_ref: beneficiary };
        await expect(approveRequestedPayout(d1, 'cleeng', proof, now, reviewer, '6'.repeat(32))).rejects.toThrow('approval_mismatch');
        expect(await approveRequestedPayout(d1, 'cleeng', proof, now, reviewer, beneficiary)).toBe('applied');
        expect(await recordPayout(d1, 'cleeng', receipt, now + 1, reviewer)).toBe('applied');
        await expect(approve(d1)).rejects.toThrow('approval_mismatch');
        expect(await cancelApproval(d1, 'cleeng', { approval_id: pending, not_sent: true }, now, reviewer)).toBe('applied');
        expect(await approve(d1)).toBe('applied');
        expect(await recordPayout(d1, 'cleeng', payment, now, reviewer)).toBe('applied');
    });
    const next = join(dir, 'second.ytb');
    expect(run('backup', database, next).status).toBe(0);
    expect(run('restore', next, restored).status).toBe(0);
    const copy = new DatabaseSync(restored);
    try {
        expect(await recordPayout(wrapSqlite(copy), 'cleeng', payment, now, reviewer)).toBe('duplicate');
        expect(await recordPayout(wrapSqlite(copy), 'cleeng', receipt, now + 1, reviewer)).toBe('duplicate');
        expect((await creatorPayouts(wrapSqlite(copy), 'cleeng', creator, null))[0]).toMatchObject({
            currency: 'EUR', payable: 0, paid: 450, request: { request_id: request.request_id, status: 'paid' },
        });
        const overview = await payoutOverview(wrapSqlite(copy), 'cleeng', '');
        expect(overview.accounts).toMatchObject([{ currency: 'EUR', payable: 0, paid: 450 }, { currency: 'USD', payable: 300, paid: 150 }]);
        for (const account of overview.accounts) {
            expect(account.approval).toBeUndefined();
            expect(account.request).toBeUndefined();
        }
        expect(overview.history).toMatchObject([
            { approval_id: request.request_id, paid_at_ms: now + 1, receipt_ref: receipt.receipt_ref },
            { approval_id: pending, cancelled_at_ms: now, receipt_ref: null },
            { approval_id: payment.approval_id, paid_at_ms: now, receipt_ref: payment.receipt_ref },
        ]);
    } finally { copy.close(); }
}, 15000);
