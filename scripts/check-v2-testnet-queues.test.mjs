import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
