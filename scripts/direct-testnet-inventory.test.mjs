import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkInventory } from './direct-testnet-inventory.mjs';
import { MEDIA_ACCOUNT } from './v2-testnet-release.mjs';

const flow = readFileSync(new URL('../.github/workflows/check-direct-testnet-resources.yml', import.meta.url), 'utf8');
const workflow = '4rmus/youtick/.github/workflows/check-direct-testnet-resources.yml@refs/heads/main';
const env = {
    GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW_REF: workflow, GITHUB_REPOSITORY: '4rmus/youtick',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'a'.repeat(40), SOURCE_SHA: 'a'.repeat(40), CI_RUN_ID: '1',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ATTEMPT: '1', CONFIRMATION: 'CHECK_DIRECT_01_RESOURCES',
    PRIMARY_ID: '1'.repeat(32), MEDIA_ID: MEDIA_ACCOUNT.accountId, PRIMARY_TOKEN: 'p'.repeat(40), MEDIA_TOKEN: 'm'.repeat(40),
    PREVIOUS_PAYMENTS: '11111111-1111-4111-a111-111111111111', PREVIOUS_CATALOG: '22222222-2222-4222-b222-222222222222',
};

test('only the dedicated first-attempt main dispatch can start inventory', async () => {
    let calls = 0;
    const request = async () => { calls++; };
    for (const [field, value] of Object.entries({
        GITHUB_ACTIONS: '', GITHUB_REPOSITORY: 'fork/youtick', GITHUB_REF: 'refs/heads/dev',
        GITHUB_WORKFLOW_REF: workflow.replace('check-direct-testnet-resources', 'setup-direct-testnet'),
        GITHUB_RUN_ATTEMPT: '2', GITHUB_EVENT_NAME: 'push', CONFIRMATION: 'DIRECT_01_PROVISION',
        SOURCE_SHA: 'b'.repeat(40), CI_RUN_ID: '../another',
    })) await assert.rejects(checkInventory({ ...env, [field]: value }, request), /direct_inventory_refused/);
    for (const bad of [{ MEDIA_TOKEN: env.PRIMARY_TOKEN }, { PRIMARY_TOKEN: '' }, { PRIMARY_ID: '../' },
        { PREVIOUS_CATALOG: '' }, { PREVIOUS_PAYMENTS: env.PREVIOUS_CATALOG }]) {
        const report = await checkInventory({ ...env, ...bad }, request);
        assert.equal(report.clear, false);
        assert.equal(report.failures[0].check, 'configuration');
    }
    assert.equal(calls, 0);
});

test('independent failures are actionable without private strings or identifiers', async () => {
    const requests = [];
    const report = await checkInventory(env, async (url, init) => {
        requests.push([init.method, init.body]);
        return Response.json({ success: false, errors: [{ code: 10000, message: url + 'private-marker' }] }, { status: 403 });
    });
    assert.deepEqual(requests, Array(4).fill(['GET', undefined]));
    assert.deepEqual(report.failures, ['primary_d1', 'media_d1', 'media_queues', 'media_subscriptions']
        .map(check => ({ check, reason: 'http', status: 403, code: 10000 })));
    assert.equal(report.clear, false);
    assert.ok(Object.values(report.resources).every(status => status === 'unknown'));
    for (const marker of [env.PRIMARY_ID, env.MEDIA_ID, env.PRIMARY_TOKEN, env.MEDIA_TOKEN, env.PREVIOUS_CATALOG,
        env.PREVIOUS_PAYMENTS, 'private-marker', 'cloudflare.com']) assert.ok(!JSON.stringify(report).includes(marker));
});

test('workflow confines provider credentials to inventory after main, CI and reviewer checks', () => {
    assert.match(flow, /\non:\n  workflow_dispatch:\n    inputs:/);
    assert.doesNotMatch(flow, /: write|continue-on-error|wrangler|upload-artifact|direct-testnet-release|npm ci/);
    for (const gate of ["github.repository == '4rmus/youtick'", "github.ref == 'refs/heads/main'", 'github.run_attempt == 1',
        'environment: v2-testnet', 'persist-credentials: false', 'commits/main', 'required_reviewers', '.event=="push"',
        '.head_sha==$sha', '.head_repository.full_name==$repo', '.path==".github/workflows/ci.yml"', '.conclusion=="success"']) {
        assert.ok(flow.includes(gate) && flow.indexOf(gate) < flow.indexOf('secrets.'), gate);
    }
    assert.deepEqual([...flow.matchAll(/secrets\.(\w+)/g)].map(match => match[1]), [
        'V2_CLOUDFLARE_ACCOUNT_ID', 'V2_CLOUDFLARE_API_TOKEN', 'V2_MEDIA_CLOUDFLARE_ACCOUNT_ID', 'V2_MEDIA_CLOUDFLARE_API_TOKEN',
    ]);
    assert.match(flow, /run: node scripts\/direct-testnet-inventory\.mjs\s*$/);
});

test('the actual shell gate refuses stale main, missing reviewers and unrelated CI', () => {
    const gate = flow.split('        run: |\n')[1].split('\n      - name:')[0];
    const fake = [
        'gh() {',
        '  case "$2" in',
        '    repos/4rmus/youtick/commits/main) echo "$CURRENT_MAIN" ;;',
        '    repos/4rmus/youtick/environments/v2-testnet) echo "$RULES" ;;',
        '    repos/4rmus/youtick/actions/runs/1) echo "$RUN" ;;',
        '    *) return 1 ;;',
        '  esac',
        '}',
    ].join('\n');
    const run = { event: 'push', head_branch: 'main', head_sha: env.SOURCE_SHA, head_repository: { full_name: env.GITHUB_REPOSITORY },
        path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success' };
    const inputs = { ...env, PATH: process.env.PATH, CURRENT_MAIN: env.SOURCE_SHA, RUN: JSON.stringify(run),
        RULES: JSON.stringify({ protection_rules: [{ type: 'required_reviewers', reviewers: [{}] }] }) };
    const status = change => spawnSync('bash', ['-c', fake + '\n' + gate], { env: { ...inputs, ...change } }).status;
    assert.equal(status({}), 0);
    for (const bad of [{ CURRENT_MAIN: 'b'.repeat(40) }, { GITHUB_SHA: 'b'.repeat(40) }, { CONFIRMATION: 'other' },
        { RULES: '{"protection_rules":[]}' }, { CI_RUN_ID: '2' }]) assert.notEqual(status(bad), 0);
    for (const field of Object.keys(run)) assert.notEqual(status({ RUN: JSON.stringify({ ...run, [field]: null }) }), 0, field);
});
