#!/usr/bin/env node
// Local SQLite only. No Worker bindings, provider access, signing or replay.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
    chmodSync, closeSync, createReadStream, createWriteStream, fsyncSync, linkSync, lstatSync, mkdtempSync,
    openSync, readFileSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const repo = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
const migrations = new URL('../migrations/', import.meta.url);
const magic = Buffer.from('YouTick-Payments-v1\0');
const headerSize = magic.length + 8 + 12; // version, creation time in milliseconds, GCM nonce
const tagSize = 16;

class BackupError extends Error {}

function schema(db) {
    // Wrangler may maintain its own migration history. Keep it in the snapshot.
    return JSON.stringify(db.prepare(`SELECT type, name, sql FROM sqlite_schema
        WHERE name NOT GLOB 'sqlite_*' AND NOT (type='table' AND name='d1_migrations')
        ORDER BY type, name`).all());
}

// Match complete migration prefixes so adding a new migration never upgrades an old backup.
function expectedSchemas() {
    const db = new DatabaseSync(':memory:');
    const schemas = new Map();
    const applied = [];
    try {
        for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
            db.exec(readFileSync(new URL(name, migrations), 'utf8'));
            applied.push(name);
            const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
                .all().map(row => row.name);
            schemas.set(schema(db), { names: [...applied], tables });
        }
        return schemas;
    } finally { db.close(); }
}

function inspect(file, expected, snapshot) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        db.exec('PRAGMA trusted_schema=OFF');
        const match = expected.get(schema(db));
        if (!match) throw new BackupError('schema_mismatch');
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='d1_migrations'").get()) {
            const names = db.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map(row => row.name);
            if (JSON.stringify(names) !== JSON.stringify(match.names)) throw new BackupError('migration_history_mismatch');
        }
        if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok'
            || db.prepare('PRAGMA foreign_key_check').get()) throw new BackupError('integrity_failed');
        // Read one consistent committed image, including WAL pages. Never copy a live database file.
        if (snapshot) db.prepare('VACUUM INTO ?').run(snapshot);
        else return {
            schemaThrough: match.names.at(-1),
            counts: Object.fromEntries(match.tables.map(name => [name, db.prepare('SELECT count(*) AS n FROM ' + name).get().n])),
        };
    } finally { db.close(); }
}

async function seal(snapshot, archive, key) {
    const time = Buffer.alloc(8);
    time.writeBigUInt64BE(BigInt(Date.now()));
    const nonce = randomBytes(12);
    const header = Buffer.concat([magic, time, nonce]);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(header);
    writeFileSync(archive, header, { flag: 'wx', mode: 0o600 });
    await pipeline(createReadStream(snapshot), cipher, createWriteStream(archive, { flags: 'a' }));
    writeFileSync(archive, cipher.getAuthTag(), { flag: 'a' });
}

async function unseal(archive, snapshot, key) {
    const size = lstatSync(archive).size;
    const header = Buffer.alloc(headerSize);
    const tag = Buffer.alloc(tagSize);
    const fd = openSync(archive, 'r');
    try {
        if (size <= headerSize + tagSize || readSync(fd, header, 0, headerSize, 0) !== headerSize
            || !header.subarray(0, magic.length).equals(magic)
            || readSync(fd, tag, 0, tagSize, size - tagSize) !== tagSize) throw new BackupError('invalid_archive');
        const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(-12));
        decipher.setAAD(header);
        decipher.setAuthTag(tag);
        // Decrypted bytes stay isolated until GCM authentication completes.
        await pipeline(createReadStream(archive, { fd, autoClose: false, start: headerSize, end: size - tagSize - 1 }),
            decipher, createWriteStream(snapshot, { flags: 'wx', mode: 0o600 }));
        return Number(header.readBigUInt64BE(magic.length));
    } finally { closeSync(fd); }
}

function requireNewTarget(path) {
    if (/-(wal|shm|journal)$/i.test(path)) throw new BackupError('reserved_destination');
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
        if (lstatSync(path + suffix, { throwIfNoEntry: false })) throw new BackupError('destination_exists');
    }
}

async function run([command, input, output, ...extra]) {
    if (!['backup', 'restore'].includes(command) || !input || !output || extra.length) {
        throw new BackupError('usage: payment-backup.mjs backup|restore <local-source> <new-destination>');
    }
    const source = resolve(input);
    const info = lstatSync(source);
    if (!info.isFile() || info.nlink !== 1 || /-(wal|shm|journal)$/i.test(source)) throw new BackupError('invalid_source');
    const parent = realpathSync(dirname(resolve(output)));
    if (parent === repo || parent.startsWith(repo + sep)) throw new BackupError('destination_inside_repo');
    const target = join(parent, basename(resolve(output)));
    requireNewTarget(target);
    if (process.stdin.isTTY) throw new BackupError('key_pipe_required');
    const hex = readFileSync(0, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/i.test(hex)) throw new BackupError('invalid_key');
    const key = Buffer.from(hex, 'hex');
    const dir = mkdtempSync(join(parent, '.youtick-backup-'));
    let scratch;
    try {
        const expected = expectedSchemas();
        const archive = command === 'backup' ? join(dir, 'sealed') : source;
        if (command === 'backup') {
            // Never write a plaintext copy into an archive storage directory.
            scratch = mkdtempSync(join(tmpdir(), 'youtick-verification-'));
            const snapshot = join(scratch, 'snapshot.sqlite');
            inspect(source, expected, snapshot);
            await seal(snapshot, archive, key);
            rmSync(snapshot);
        }
        // Check every new archive by actually recovering it before publication.
        const recovered = join(scratch ?? dir, 'recovered.sqlite');
        const createdAtMs = await unseal(archive, recovered, key);
        const summary = inspect(recovered, expected);
        const result = command === 'backup' ? archive : recovered;
        chmodSync(result, 0o600);
        const fd = openSync(result, 'r');
        try { fsyncSync(fd); } finally { closeSync(fd); }
        requireNewTarget(target);
        linkSync(result, target); // Exclusive publication, even if another invocation won the race.
        return { command, createdAtMs, ...summary };
    } finally {
        key.fill(0);
        if (scratch) rmSync(scratch, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
    }
}

process.umask(0o077);
run(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(error => {
    // Neither record contents, filesystem paths nor raw database errors belong in operator logs.
    console.error(error instanceof BackupError ? error.message : 'payment_backup_failed');
    process.exitCode = 1;
});
