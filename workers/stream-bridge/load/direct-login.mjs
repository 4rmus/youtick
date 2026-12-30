// In-memory adapter for the same DirectIdentity class exercised separately under workerd.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DirectIdentity } from '../../relayer/src/direct-identity';
import { ORIGIN } from '../src/stream-test-harness';

const sha = text => createHash('sha256').update(text).digest('hex');

export function directRegistry(clientId) {
    const db = new DatabaseSync(':memory:');
    const statements = new Map();
    let alarm;
    const sql = { exec(query, ...args) {
        if (!statements.has(query)) statements.set(query, db.prepare(query));
        const rows = statements.get(query).all(...args);
        return { toArray: () => rows, one() { assert.equal(rows.length, 1); return rows[0]; } };
    } };
    const settings = { GOOGLE_CLIENT_ID: clientId, PASSKEY_RP_ID: new URL(ORIGIN).hostname };
    const registry = new DirectIdentity({ waitUntil() {}, storage: { sql,
        getAlarm: async () => alarm, setAlarm: async at => { alarm = at; } } }, settings);
    const add = db.prepare('INSERT INTO google(subject_hash, account) VALUES (?, ?)');
    return {
        binding: { ...settings, DIRECT_IDENTITY: { idFromName: name => name, get: () => registry } },
        // Pre-existing customers, not new enrollments. Match the original independent card fixture.
        enroll(issuer, sub) {
            const account = sha('synthetic-account|' + sub);
            add.run(sha('youtick-relayer-identity|' + issuer + '|' + sub), account);
            return sha('youtick.direct.v1|' + account);
        },
        close: () => db.close(),
    };
}
