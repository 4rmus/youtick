import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import retired, { LivepeerControl } from '../workers/stream-bridge/retired/index.js';
import { MARKET_V2, mediaAccountId } from './v2-testnet-release.mjs';
import { PREDECESSOR, retirePredecessor, verifyRetired } from './v2-testnet-bridge-retirement.mjs';

const inert = '11111111-4444-4444-bbbb-111111111111';
const detached = '22222222-4444-4444-bbbb-222222222222';
const tokens = { OPERATOR_TOKEN: 'o'.repeat(40), REFUND_ADMIN_TOKEN: 'r'.repeat(40) };
const auth = { accountId: mediaAccountId(), apiToken: 'test-media' };
const state = overrides => ({
    version: PREDECESSOR.version, epoch: '2', activeUploads: 0, paid: 0, percentage: 100,
    names: ['NEAR_OPERATOR_PRIVATE_KEY', 'MEDIA_OPERATOR_TOKEN', 'LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN', 'STREAM_API_TOKEN'],
    created: '2020-01-01T00:00:00Z', ...overrides,
});

function fixture(overrides) {
    const old = state(overrides);
    const writes = [];
    const receipts = [];
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push(url);
        const retired = old.version === inert || old.version === detached;
        if (url === 'https://' + PREDECESSOR.host + '/__health') {
            assert.equal(init.headers?.Authorization, undefined);
            return Response.json(retired
                ? { versionId: old.version, service: 'retired-bridge', stage: 'RETIRED' }
                : { versionId: old.version, service: 'stream-bridge', stage: old.stage ?? 'DISABLED',
                    marketBinding: { network: 'testnet', market: MARKET_V2 }, streamConfigured: false,
                    providerMutationEnabled: false, operatorMutationEnabled: false }, { status: retired ? 410 : 200 });
        }
        if (url === 'https://' + PREDECESSOR.host + '/v1/operations/queue-status') {
            assert.equal(init.headers.Authorization, 'Bearer ' + tokens.OPERATOR_TOKEN);
            return Response.json({ market: MARKET_V2, epoch: old.epoch, activeUploads: old.activeUploads,
                unpublished: 0, unconfirmed: 0, invalid: 0 });
        }
        if (url === 'https://pay-v2-testnet.youtick.net/internal/queue-status') {
            assert.equal(init.headers.Authorization, 'Bearer ' + tokens.REFUND_ADMIN_TOKEN);
            return Response.json({ market: MARKET_V2, paid: old.paid, void_pending: 0 });
        }
        const base = 'https://api.cloudflare.com/client/v4/accounts/' + auth.accountId + '/workers/scripts/' + PREDECESSOR.worker + '/';
        assert.ok(url.startsWith(base));
        assert.equal(init.headers.Authorization, 'Bearer ' + auth.apiToken);
        assert.equal(init.redirect, 'error');
        const ok = result => Response.json({ success: true, result });
        if (init.method === 'PATCH' && url === base + 'secrets-bulk') {
            assert.equal(retired, true);
            assert.equal(init.headers['Content-Type'], 'application/merge-patch+json');
            assert.deepEqual(JSON.parse(init.body), { secrets: Object.fromEntries(old.names.map(name => [name, null])) });
            writes.push('detach');
            if (old.failDetach) return Response.json({ success: false, errors: ['private'] }, { status: 403 });
            old.names = [];
            old.version = detached;
            return ok({});
        }
        assert.equal(init.method, 'GET');
        switch (url.slice(base.length)) {
            case 'secrets': return ok(old.names.map(name => ({ name })));
            case 'deployments': return ok({ deployments: [{ created_on: old.created,
                versions: [{ version_id: old.version, percentage: old.percentage }] }] });
            case 'schedules': return ok({ schedules: old.schedules ?? [] });
            default: assert.fail('unexpected API');
        }
    };
    const run = async args => {
        assert.equal(args[args.indexOf('--name') + 1], PREDECESSOR.worker);
        assert.ok(args.includes('--no-bundle') && !args.includes('--secrets-file'));
        assert.equal(old.version, PREDECESSOR.version);
        writes.push('retire');
        old.version = inert;
        return { worker_name: PREDECESSOR.worker, version_id: inert };
    };
    return { calls, writes, receipts, old, fetchImpl, retire: () => retirePredecessor({
        auth, sha: 'a'.repeat(40), dir: '/release/retired', tokens, run, fetchImpl, sleep: async () => {},
        save: async receipt => receipts.push(structuredClone(receipt)),
    }) };
}

test('retirement only defers pending alarms and closes every application route', async () => {
    const fail = new Proxy({}, { get() { throw new Error('storage touched'); } });
    const alarms = [];
    const object = new LivepeerControl({ storage: { setAlarm: at => alarms.push(at) } }, fail);
    const start = Date.now();
    await object.alarm();
    assert.equal(alarms.length, 1);
    assert.ok(alarms[0] >= start + 60_000 && alarms[0] <= Date.now() + 300_000);
    await retired.scheduled({}, fail);
    for (const path of ['/v1/operations/queue-status', '/v1/stream-webhooks', '/v1/upload-intents', '/v3/playback-tokens']) {
        const req = new Request('https://example.invalid' + path, { method: 'POST' });
        assert.equal((await retired.fetch(req, fail)).status, 410);
        assert.equal((await object.fetch(req)).status, 410);
    }
    const health = await retired.fetch(new Request('https://example.invalid/__health'), { CF_VERSION_METADATA: { id: inert } });
    assert.equal(health.status, 410);
    assert.equal((await health.json()).versionId, inert);
    const config = readFileSync(new URL('../workers/stream-bridge/retired/wrangler.toml', import.meta.url), 'utf8');
    assert.ok(config.startsWith('#') && config.includes('name = "' + PREDECESSOR.worker + '"'));
    assert.match(config, /crons = \[\]/);
    assert.match(config, /tag = "v1"\nnew_sqlite_classes = \["LivepeerControl"\]/);
    assert.doesNotMatch(config, /deleted_classes|transferred_classes|renamed_classes|\[vars\]|d1_databases|queues/);
});

test('pins #25, checks the original epoch and payments, stops code before key removal and verifies the resulting version', async () => {
    const f = fixture();
    const receipt = await f.retire();
    assert.deepEqual(f.writes, ['retire', 'detach']);
    assert.equal(receipt.queues.epoch, '2');
    assert.equal(receipt.inertVersion, inert);
    assert.equal(receipt.version, detached);
    assert.equal(receipt.status, 'RETIRED');
    assert.ok(!f.calls.some(url => url.includes('youtick-stream-bridge')));
    assert.doesNotMatch(JSON.stringify(f.receipts), /test-media|o{40}|r{40}|PRIVATE_KEY/);
    await f.retire();
    assert.deepEqual(f.writes, ['retire', 'detach']);
});

test('ambiguous, enabled or busy predecessors cannot be retired', async () => {
    for (const overrides of [{ version: '33333333-4444-4444-bbbb-333333333333' }, { stage: 'ENABLED' },
        { paid: 1 }, { epoch: '3' }, { activeUploads: 1 }, { percentage: 99 }, { names: ['UNREVIEWED'] }]) {
        const f = fixture(overrides);
        await assert.rejects(f.retire(), /not_closed|queues_pending|bridge_invalid|traffic_unproven|unexpected_bindings/);
        assert.deepEqual(f.writes, []);
    }
});

test('interrupted retirement remains blocked, retries only detachment and honors the drain period', async () => {
    const f = fixture({ failDetach: true });
    await assert.rejects(f.retire(), /^Error: predecessor_unavailable_secrets-bulk$/);
    await assert.rejects(verifyRetired(auth, f.fetchImpl), /secrets_bound/);
    f.old.failDetach = false;
    f.old.created = new Date().toISOString();
    await f.retire();
    assert.deepEqual(f.writes, ['retire', 'detach', 'detach']);
    await assert.rejects(verifyRetired(auth, f.fetchImpl, true), /draining/);
    f.old.schedules = [{ cron: '*/15 * * * *' }];
    await assert.rejects(verifyRetired(auth, f.fetchImpl), /cron_unproven/);
});
