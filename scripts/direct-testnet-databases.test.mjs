import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createLocalDatabases } from './direct-testnet-databases.mjs';

function fixture(t) {
    const parent = mkdtempSync(join(tmpdir(), 'direct-testnet-'));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    return join(parent, 'local');
}

test('creates two separate, empty SQLite images from the repository migrations', t => {
    const directory = fixture(t);
    const report = createLocalDatabases(directory);
    assert.deepEqual(readdirSync(directory).sort(), ['catalog.sqlite', 'payments.sqlite']);
    for (const [name, tables, expected, excluded] of [
        ['payments', 10, 'creator_payout_approvals', 'market_v2_tickets'],
        ['catalog', 13, 'market_v2_tickets', 'creator_payout_approvals'],
    ]) {
        assert.deepEqual(report[name], { migrations: 11, tables, rows: 0, integrity: 'ok', foreignKeyViolations: 0 });
        const db = new DatabaseSync(join(directory, name + '.sqlite'), { readOnly: true });
        try {
            const names = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name);
            assert.equal(names.length, tables);
            assert.ok(names.includes(expected) && !names.includes(excluded));
            for (const table of names) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n, 0);
            assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
            assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
        } finally {
            db.close();
        }
    }
});

test('a second run and a separate rehearsal leave existing payment records untouched', t => {
    const directory = fixture(t);
    createLocalDatabases(directory);
    const path = join(directory, 'payments.sqlite');
    const db = new DatabaseSync(path);
    try {
        db.exec(`INSERT INTO creator_card_payments
            (receipt_ref, provider, creator_id, currency, amount_minor, paid_at_ms, recorded_at_ms)
            VALUES ('receipt', 'sandbox', 'creator', 'USD', 100, 1, 1)`);
    } finally {
        db.close();
    }
    const before = readFileSync(path);
    assert.throws(() => createLocalDatabases(directory), { code: 'EEXIST' });
    assert.throws(() => createLocalDatabases(path), { code: 'EEXIST' });
    createLocalDatabases(directory + '-new');
    assert.ok(readFileSync(path).equals(before));
});

test('refuses missing parents and existing or dangling symlinks', t => {
    const directory = fixture(t);
    const link = directory + '-link';
    assert.throws(() => createLocalDatabases(join(directory, 'child')), { code: 'ENOENT' });
    symlinkSync(directory, link, 'dir');
    assert.throws(() => createLocalDatabases(link), { code: 'EEXIST' });
    createLocalDatabases(directory);
    assert.throws(() => createLocalDatabases(link), { code: 'EEXIST' });
    assert.throws(() => createLocalDatabases(join(link, 'child')), /parent/);
    assert.deepEqual(readdirSync(directory).sort(), ['catalog.sqlite', 'payments.sqlite']);
});
