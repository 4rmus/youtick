import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkAccounts, planDirectTestnet, prepareLocal } from './prepare-direct-testnet.mjs';
import { COMPONENTS, MARKET_V2, PARENT, PAYMENTS_D1_NAME, READ_MODEL_D1_NAME } from './v2-testnet-release.mjs';
import target from '../protocol/youtick-market-v2/direct-testnet.json' with { type: 'json' };

test('a closed plan isolates the five roles, workers, destinations and both databases', () => {
    const plan = planDirectTestnet();
    assert.equal(plan.scope, 'LOCAL_PREPARATION_ONLY');
    const { accounts, workers, signing, databases, web } = plan;
    assert.equal(new Set(Object.values(accounts)).size, 5);
    assert.equal(new Set(Object.values(workers).map(w => w.name)).size, 5);
    assert.equal(workers.recovery.public, false);
    assert.equal(workers.relayer.services.PRIVATE_TICKET_RECOVERY, workers.recovery.name);
    assert.equal(workers.bridge.database, databases.catalog);
    assert.equal(workers.catalog.database, databases.catalog);
    assert.equal(workers.payments.database, databases.payments);
    assert.notEqual(databases.catalog, databases.payments);
    assert.equal(workers.payments.vars.CARD_PAYOUTS_ENABLED, 'false');
    assert.equal(workers.relayer.vars.RELAYER_MUTATIONS_ENABLED, 'false');
    assert.equal(workers.catalog.vars.READ_MODEL_INGESTION_ENABLED, 'false');
    assert.equal(workers.bridge.vars.MEDIA_PROVIDER_MUTATIONS_ENABLED, 'false');
    assert.equal(web.NEXT_PUBLIC_MARKET_V2_CONTRACT_ID, accounts.market);
    assert.equal(web.NEXT_PUBLIC_PAYMENT_SERVICE_URL, target.paymentOrigin);
    for (const role of ['relayer', 'payments', 'bridge']) {
        assert.equal(signing[role].receiver, accounts.market);
        assert.equal(signing[role].account, accounts[role]);
        assert.equal(signing[role].allowance, 'finite-positive-required');
        assert.equal(signing[role].deposit, '0');
        assert.ok(!signing[role].methods.includes('withdraw_creator_balance'));
    }
    assert.deepEqual(signing.relayer.methods.slice().sort(), ['activate_card_upload', 'add_device', 'revoke_device']);
    assert.equal(signing.payments.methods.length, 4);
    assert.equal(signing.bridge.methods.length, 4);
    const text = JSON.stringify(plan);
    for (const old of [MARKET_V2, ...Object.values(COMPONENTS).map(c => '"' + c.worker + '"'), PAYMENTS_D1_NAME, READ_MODEL_D1_NAME]) {
        assert.ok(!text.includes(old));
    }
    assert.doesNotMatch(text, /PRIVATE_KEY|API_TOKEN|NEAR_AUTH_CLIENT|CKD_GATE|FullAccess|REGISTERED_SECRET/);
});

test('refuses an old or ambiguous target rather than retargeting any component', () => {
    for (const changes of [{ market: MARKET_V2 }, { tax: target.bridge }, { payments: 'payments.near' },
        { paymentOrigin: 'https://pay-v2-testnet.youtick.net' }, { relayerOrigin: target.paymentOrigin },
        { webOrigin: 'https://youtick.net' }, { paymentOrigin: target.paymentOrigin + '/extra' },
        { PRIVATE_KEY: 'REGISTERED_SECRET' }]) {
        assert.throws(() => planDirectTestnet({ ...target, ...changes }));
    }
});

test('the offline command never reopens an existing rehearsal directory', t => {
    const parent = mkdtempSync(join(tmpdir(), 'yt-prepare-'));
    t.after(() => rmSync(parent, { recursive: true }));
    const directory = join(parent, 'fresh');
    const result = prepareLocal(directory);
    assert.equal(result.databases.payments.rows, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'plan.json'), 'utf8')), planDirectTestnet());
    assert.throws(() => prepareLocal(directory), { code: 'EEXIST' });
});

function mock(change = {}) {
    const block_hash = 'a'.repeat(44);
    const accounts = [];
    return { accounts, fetch: async (url, init) => {
        assert.equal(url, 'https://test.rpc.fastnear.com/');
        assert.equal(init.redirect, 'error');
        assert.equal(init.credentials, 'omit');
        const { id, method, params } = JSON.parse(init.body);
        const reply = fields => Response.json({ jsonrpc: '2.0', id, ...fields });
        if (method === 'status') return reply({ result: { chain_id: change.network ?? 'testnet' } });
        if (method === 'EXPERIMENTAL_protocol_config') {
            assert.deepEqual(params, { block_id: block_hash });
            return reply({ result: { protocol_version: change.funding.protocol ?? 89,
                runtime_config: { storage_amount_per_byte: change.funding.price ?? '10000000000000000000' } } });
        }
        assert.equal(method, 'query');
        assert.equal(params.request_type, 'view_account');
        if (params.account_id === PARENT) {
            assert.equal(params.finality, 'final');
            return reply({ result: { block_hash, block_height: 1234, locked: '0', storage_usage: 100, ...change.funding } });
        }
        assert.equal(params.block_id, block_hash);
        accounts.push(params.account_id);
        if (params.account_id === change.collision) return reply({ result: { block_hash, block_height: 1234 } });
        if (change.offline) throw Error('sensitive-provider-error');
        return reply({ error: { cause: { name: 'UNKNOWN_ACCOUNT', info: {
            requested_account_id: params.account_id, block_hash, ...change.info,
        } } } });
    } };
}

test('only a pinned absence for every role permits further planning', async () => {
    const fixture = mock();
    const clean = await checkAccounts(fixture.fetch);
    assert.equal(clean.blockHeight, 1234);
    assert.deepEqual(clean.blockers, []);
    assert.deepEqual(fixture.accounts.sort(), Object.values(planDirectTestnet().accounts).sort());
    const used = await checkAccounts(mock({ collision: target.tax }).fetch);
    assert.deepEqual(used.blockers, ['tax']);
    assert.equal(used.roles.tax, 'occupied');
    for (const change of [{ network: 'mainnet' }, { info: { block_hash: 'wrong' } },
        { info: { requested_account_id: MARKET_V2 } }, { offline: true }]) {
        const report = await checkAccounts(mock(change).fetch);
        assert.ok(report.blockers.length > 0);
        assert.ok(!JSON.stringify(report).includes('sensitive-provider-error'));
    }
});

test('the parent ceiling includes all five balances and setup fees without floating point', () => {
    const { budget } = planDirectTestnet();
    const unit = 10n ** 24n;
    assert.equal(budget.parent, PARENT);
    assert.equal(budget.limitYocto, String(14n * unit));
    assert.equal(budget.maxFeesYocto, String(105n * unit / 100n));
    assert.deepEqual(Object.keys(budget.fundingYocto).sort(), Object.keys(planDirectTestnet().accounts).sort());
    assert.equal(Object.values(budget.fundingYocto).reduce((sum, value) => sum + BigInt(value),
        BigInt(budget.maxFeesYocto)), 14n * unit);
});

test('the funding check reserves parent storage and distinguishes a one-yocto shortfall', async () => {
    const unit = 10n ** 24n;
    const available = async (extra, change = {}) => {
        const fixture = mock({ funding: { amount: String(14n * unit + 100n * 10n ** 19n + extra), ...change } });
        const report = await checkAccounts(fixture.fetch, { funding: true });
        assert.ok(!JSON.stringify(report).includes('"amount"'));
        return report;
    };
    const exact = await available(0n);
    assert.equal(exact.scope, 'PUBLIC_NAMES_AND_FUNDING_ONLY');
    assert.deepEqual(exact.blockers, []);
    assert.equal(exact.parentFunding, 'sufficient');
    assert.equal((await available(-1n)).parentFunding, 'insufficient');
    assert.deepEqual((await available(-1n)).blockers, ['parent_funding']);
    for (const change of [{ locked: '1' }, { storage_usage: -1 }, { amount: '1e30' },
        { amount: '9'.repeat(40) }, { protocol: 90 }, { price: '0' }, { price: '10000000000000000001' }]) {
        const report = await available(0n, change);
        assert.equal(report.parentFunding, 'unknown');
        assert.ok(report.blockers.includes('parent_funding'));
    }
});
