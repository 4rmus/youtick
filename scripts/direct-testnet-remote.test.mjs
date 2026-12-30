import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { checkWorkerVersion, assertEmptyDatabase } from './direct-testnet-remote.mjs';
import { directWebWorker } from './direct-testnet-web.mjs';
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { MEDIA_ACCOUNT } from './v2-testnet-release.mjs';

const account = { accountId: '1'.repeat(32), apiToken: 'synthetic-provider-value' };
const media = { ...account, accountId: MEDIA_ACCOUNT.accountId };
const { workers } = planDirectTestnet();
const web = directWebWorker().name;
const id = '11111111-1111-4111-a111-111111111111';
const previous = '22222222-2222-4222-a222-222222222222';
const active = { version_id: id, percentage: 100 };
const missing = { success: false, errors: [{ code: 10007 }], result: null };
const success = result => Response.json({ result, success: true, errors: [] });
const root = owner => 'https://api.cloudflare.com/client/v4/accounts/' + owner.accountId;
const denied = error => {
    assert.doesNotMatch(String(error) + JSON.stringify(error), /synthetic-provider-value/);
    return true;
};

test('only the reviewed Worker names, roles and current deployment can match a version pin', async () => {
    for (const name of [web, ...Object.values(workers).map(worker => worker.name)]) {
        const owner = [workers.bridge.name, workers.catalog.name].includes(name) ? media : account;
        const request = async (url, init) => {
            assert.equal(url, root(owner) + '/workers/scripts/' + name + '/deployments');
            assert.equal(init.method, 'GET');
            assert.equal(init.credentials, 'omit');
            assert.equal(init.redirect, 'error');
            assert.equal(init.cache, 'no-store');
            assert.ok(init.signal);
            return success({ deployments: [{ versions: [active] }, { versions: [{ ...active, version_id: previous }] }] });
        };
        assert.equal(await checkWorkerVersion(owner, name, id, request), id);
        await assert.rejects(checkWorkerVersion(owner, name, previous, request), denied);
        await assert.rejects(checkWorkerVersion(owner, name, null, request), denied);
    }
    let calls = 0;
    const unexpected = async () => { calls++; throw new Error(); };
    for (const [owner, name, pin] of [[account, 'youtick-web', id], [account, web + '/other', null], [media, web, id],
        [account, workers.bridge.name, null], [account, web, ''], [account, web, undefined], [account, web, '../'],
        [{ ...account, accountId: '0'.repeat(32) }, web, id]]) {
        await assert.rejects(checkWorkerVersion(owner, name, pin, unexpected), denied);
    }
    assert.equal(calls, 0);
});

test('initial provisioning requires one explicit missing Worker error, even for empty deployments', async () => {
    const response = (body, status = 404) => async () => Response.json(body, { status });
    assert.equal(await checkWorkerVersion(account, web, null, response(missing)), null);
    await assert.rejects(checkWorkerVersion(account, web, id, response(missing)), denied);
    for (const fetchImpl of [response(missing, 403), response(missing, 500), response({ ...missing, success: true }),
        response({ ...missing, errors: [{ code: 10090 }] }), response({ ...missing, errors: [{ code: '10007' }] }),
        response({ ...missing, errors: [{ code: 10007 }, { code: 10000 }] }), response({ ...missing, result: {} }),
        async () => success({ deployments: [] }), async () => { throw new Error(account.apiToken); }]) {
        await assert.rejects(checkWorkerVersion(account, web, null, fetchImpl), denied);
    }
});

test('rejects split traffic, invalid success envelopes and malformed deployment responses', async () => {
    for (const versions of [null, [], [active, { version_id: previous, percentage: 0 }], [{ ...active, percentage: '100' }],
        [{ ...active, percentage: 90 }, { version_id: previous, percentage: 10 }], [null]]) {
        await assert.rejects(checkWorkerVersion(account, web, id, async () => success({ deployments: [{ versions }] })), denied);
    }
    await assert.rejects(checkWorkerVersion(account, web, id, async () => Response.json({
        success: true, result: { deployments: [{ versions: [active] }] }, errors: [{ message: account.apiToken }],
    })), denied);
});

test('checks only the D1 schema and refuses pre-existing tables, migrations and views', async () => {
    const db = new DatabaseSync(':memory:');
    try {
        const query = async (url, init) => {
            assert.equal(url, root(account) + '/d1/database/' + id + '/query');
            assert.equal(init.method, 'POST');
            assert.equal(init.credentials, 'omit');
            assert.equal(init.redirect, 'error');
            const { sql } = JSON.parse(init.body);
            assert.match(sql, /^SELECT [^;]+ FROM sqlite_schema WHERE [^;]+$/);
            return success([{ success: true, results: db.prepare(sql).all(), meta: { changes: 0, rows_written: 0 } }]);
        };
        await assertEmptyDatabase(account, id, query);
        db.exec('CREATE TABLE _cf_KV(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');
        await assertEmptyDatabase(account, id, query);
        for (const ddl of ['TABLE d1_migrations(id INTEGER)', 'TABLE orders(id INTEGER)', 'TABLE _cf_other(id INTEGER)',
            'VIEW old_view AS SELECT 1']) {
            db.exec('BEGIN; CREATE ' + ddl);
            await assert.rejects(assertEmptyDatabase(account, id, query), denied);
            db.exec('ROLLBACK');
        }
    } finally { db.close(); }
});

test('D1 rejects malformed, ambiguous and error responses and invalid identifiers', async () => {
    for (const fetchImpl of [async () => { throw new Error(account.apiToken); }, async () => success([]),
        async () => success([{ success: true, results: [] }]), async () => success([{ success: false, results: [{ n: 0 }] }]),
        async () => success([{ success: true, results: [{ n: 0 }], meta: { rows_written: 2 } }]),
        async () => success([{ success: true, results: [{ n: 0 }] }, { success: true, results: [{ n: 0 }] }])]) {
        await assert.rejects(assertEmptyDatabase(account, id, fetchImpl), denied);
    }
    let calls = 0;
    for (const value of ['../malformed', '50b1e14f-2b06-444b-98cf-b828f11277ef', '00000000-0000-0000-0000-000000000000']) {
        await assert.rejects(assertEmptyDatabase(account, value, async () => { calls++; }), denied);
    }
    assert.equal(calls, 0);
});
