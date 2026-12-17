import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkQueues, summary } from './check-v2-testnet-queues.mjs';

const market = 'v2-market-261215.youtick-dev-v3.testnet';
const bridge = 'https://youtick-livepeer-bridge-v2-testnet.kocoinci.workers.dev/v1/operations/queue-status';
const payment = 'https://pay-v2-testnet.youtick.net/internal/queue-status';
const env = { OPERATOR_TOKEN: 'a'.repeat(40), REFUND_ADMIN_TOKEN: 'b'.repeat(40) };
const clear = { activeUploads: 0, unpublished: 0, unconfirmed: 0, invalid: 0, paid: 0, void_pending: 0 };

function services(changes = {}) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push(url);
        assert.equal(init.method, 'GET');
        assert.equal(init.redirect, 'error');
        assert.ok(init.signal);
        assert.equal(init.headers.Authorization, 'Bearer ' + (url === bridge ? env.OPERATOR_TOKEN : env.REFUND_ADMIN_TOKEN));
        const data = url === bridge ? { market, epoch: '2', activeUploads: 0, unpublished: 0, unconfirmed: 0, invalid: 0 }
            : { market, paid: 0, void_pending: 0 };
        return Response.json({ ...data, ...changes[url], privateField: 'must-never-appear' });
    };
    return { fetchImpl, calls };
}

test('checks only the closed testnet services and exports only the owner report fields', async () => {
    const fake = services();
    const report = await checkQueues(env, fake.fetchImpl);
    assert.deepEqual(fake.calls, [bridge, payment]);
    assert.deepEqual(report, { schema: 'youtick.closed-queues.v1', network: 'testnet', target: '261215',
        market, epoch: '2', status: 'PASS', counts: clear, checked: report.checked });
    assert.ok(Number.isFinite(Date.parse(report.checked)));
    assert.match(summary(report), /PASS/);
    assert.doesNotMatch(JSON.stringify(report) + summary(report), /must-never-appear|a{40}|b{40}/);
});

test('any recorded work blocks the owner step', async () => {
    for (const key of Object.keys(clear)) {
        const url = ['paid', 'void_pending'].includes(key) ? payment : bridge;
        const fake = services({ [url]: key === 'invalid' ? { unconfirmed: 1, invalid: 1 } : { [key]: 1 } });
        const report = await checkQueues(env, fake.fetchImpl);
        assert.equal(report.status, 'BLOCKED');
        assert.equal(report.counts[key], 1);
        assert.match(summary(report), /BLOCKED/);
    }
});

test('only allowlisted inspection labels are shown and a successful transaction still blocks', async () => {
    const row = 'mark_watched BROADCAST SUCCESS';
    const fake = inspections => services({ [bridge]: { unconfirmed: 1, inspections } }).fetchImpl;
    const report = await checkQueues(env, fake([row]));
    assert.equal(report.status, 'BLOCKED');
    assert.match(summary(report), /mark_watched BROADCAST SUCCESS/);
    for (const bad of [[row + '\n::error::private'], ['private'], [row, row], [{}], [null], row]) {
        await assert.rejects(checkQueues(env, fake(bad)), /^Error: bridge_invalid$/);
    }
});

test('rejects the wrong deployment, malformed counts, redirects, denials and outages', async () => {
    for (const changes of [{ [bridge]: { epoch: '1' } }, { [payment]: { market: 'another.testnet' } },
        { [bridge]: { market: 'another.testnet' } }, { [bridge]: { invalid: 2 } }, { [bridge]: { activeUploads: undefined } },
        { [bridge]: { unpublished: -1 } }, { [payment]: { paid: false } }, { [payment]: { void_pending: '0' } }]) {
        await assert.rejects(checkQueues(env, services(changes).fetchImpl), /invalid/);
    }
    for (const status of [302, 401, 403, 404, 429, 503]) {
        await assert.rejects(checkQueues(env, async () => new Response('private', { status })), new RegExp('bridge_http_' + status));
    }
    await assert.rejects(checkQueues(env, async () => { throw new Error('private'); }), /^Error: bridge_unavailable$/);
    await assert.rejects(checkQueues(env, async () => new Response('private')), /^Error: bridge_unavailable$/);
    const fake = services();
    for (const bad of [{}, { OPERATOR_TOKEN: env.OPERATOR_TOKEN }, { ...env, OPERATOR_TOKEN: env.REFUND_ADMIN_TOKEN }]) {
        await assert.rejects(checkQueues(bad, fake.fetchImpl), /configuration/);
    }
    assert.deepEqual(fake.calls, []);
});

test('only protected manual main runs get the two operator credentials', async () => {
    const yaml = await readFile(new URL('../.github/workflows/check-v2-testnet-queues.yml', import.meta.url), 'utf8');
    assert.match(yaml, /on:\n  workflow_dispatch:\s*\npermissions:/);
    assert.match(yaml, /github.ref == 'refs\/heads\/main'/);
    assert.match(yaml, /environment: v2-testnet/);
    assert.match(yaml, /required_reviewers/);
    assert.match(yaml, /actions: read/);
    assert.match(yaml, /contents: read/);
    assert.match(yaml, /persist-credentials: false/);
    assert.deepEqual([...yaml.matchAll(/secrets\.(\w+)/g)].map(m => m[1]), ['V2_LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN', 'V2_REFUND_ADMIN_TOKEN']);
    assert.doesNotMatch(yaml, /: write|pull_request|wrangler|npm install|inputs\.|continue-on-error/);
});

test('a blocked CLI reports the exact counters in the failed step without publishing a signing report', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'testnet-queue-check-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const data = { market, epoch: '2', ...clear, paid: 2, invalid: 1, unconfirmed: 1, extra: 'private-field' };
    const mock = `globalThis.fetch = async () => Response.json(${JSON.stringify(data)})`;
    const run = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock),
        fileURLToPath(new URL('./check-v2-testnet-queues.mjs', import.meta.url))], {
        encoding: 'utf8', env: { ...env, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, 'summary.md') },
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /::error::BLOCKED - unconfirmed=1, invalid=1, paid=2/);
    assert.doesNotMatch(run.stdout + run.stderr, /private-field|a{40}|b{40}/);
    assert.match(await readFile(join(dir, 'summary.md'), 'utf8'), /BLOCKED/);
    await assert.rejects(readFile(join(dir, 'queue-check.json')), { code: 'ENOENT' });
});

test('incident preview is read only, a matching digest permits exactly one conditional POST', async () => {
    const { reconcile } = await import('./reconcile-v2-testnet-outbox.mjs');
    const digest = 'a1'.repeat(32);
    const outcomes = ['WATCH_CONFIRMED', 'RETIRED_MARKET', 'SALES_CLOSED', 'RETIRED_MARKET'];
    const calls = [];
    const rpc = async (url, init) => {
        assert.equal(url, bridge.replace('queue-status', 'operator-reconciliation'));
        assert.equal(init.redirect, 'error');
        assert.equal(init.headers.Authorization, 'Bearer ' + env.OPERATOR_TOKEN);
        calls.push([init.method, init.headers['If-Match']]);
        return Response.json(init.method === 'GET' ? { status: 'READY', digest, outcomes, private: 'hidden' }
            : { status: 'APPLIED', digest, count: 4, private: 'hidden' });
    };
    assert.deepEqual(await reconcile(env.OPERATOR_TOKEN, '', rpc), { status: 'READY', outcomes, digest });
    assert.deepEqual(await reconcile(env.OPERATOR_TOKEN, digest, rpc), { status: 'APPLIED', digest, count: 4 });
    await assert.rejects(reconcile(env.OPERATOR_TOKEN, 'wrong', rpc));
    assert.deepEqual(calls, [['GET', undefined], ['POST', '"' + digest + '"']]);
    const unknown = ['WATCH_CONFIRMED', 'UNKNOWN', 'UNKNOWN', 'RETIRED_MARKET'];
    const blocked = async () => Response.json({ status: 'BLOCKED', outcomes: unknown, private: 'hidden' }, { status: 409 });
    assert.deepEqual(await reconcile(env.OPERATOR_TOKEN, '', blocked), { status: 'BLOCKED', outcomes: unknown });
    for (const bad of [{ status: 'READY', outcomes: unknown, digest }, { status: 'APPLIED', digest: '0'.repeat(64), count: 4 },
        { status: 'READY', outcomes: ['private'], digest }, { status: 'APPLIED', digest, count: 1 }]) {
        await assert.rejects(reconcile(env.OPERATOR_TOKEN, bad.status === 'READY' ? '' : digest, async () => Response.json(bad)));
    }
    const yaml = await readFile(new URL('../.github/workflows/reconcile-v2-testnet-outbox.yml', import.meta.url), 'utf8');
    assert.match(yaml, /workflow_dispatch:/);
    assert.match(yaml, /github.ref == 'refs\/heads\/main'/);
    assert.match(yaml, /environment: v2-testnet/);
    assert.match(yaml, /required_reviewers/);
    assert.match(yaml, /group: v2-testnet-bridge/);
    assert.deepEqual([...yaml.matchAll(/secrets\.(\w+)/g)].map(m => m[1]), ['V2_LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN']);
    assert.doesNotMatch(yaml, /: write|pull_request|wrangler|npm install|continue-on-error/);
});
