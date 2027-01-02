import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DIRECT_GOOGLE_CLIENT_ID, directWorkerConfigs } from './direct-testnet-workers.mjs';
import { directWebConfig } from './direct-testnet-bundle.mjs';
import { base58Encode, MEDIA_ACCOUNT, nearPublicKey } from './v2-testnet-release.mjs';
import { STREAM } from './v2-testnet-bridge-release.mjs';
import { releaseDirect, verifyDispatch, metadata } from './direct-testnet-release.mjs';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const root = '52'.repeat(32);
const settings = {
    googleClientId: DIRECT_GOOGLE_CLIENT_ID, streamCustomerCode: STREAM.customerCode,
    ticketFingerprint: createHash('sha256').update(Buffer.from(root, 'hex')).digest('hex'),
    streamSigningKeyId: '3'.repeat(32), startBlockHeight: '1234', creatorIds: ['b'.repeat(64)], cleengPublisherId: '123',
    streamSigningPublicKey: Buffer.from(rsa.publicKey.export({ type: 'spki', format: 'pem' })).toString('base64'),
};
const resources = {
    payments: '11111111-1111-4111-a111-111111111111', catalog: '22222222-2222-4222-b222-222222222222',
    queue: 'a'.repeat(32), dlq: 'b'.repeat(32), subscription: 'c'.repeat(32),
};
const version = '12345678-1234-4321-a000-123456789abc';
const roles = ['recovery', 'relayer', 'payments', 'catalog', 'bridge', 'web'];
function fixture(stage) {
    const pins = {};
    const env = {
        GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REPOSITORY: '4rmus/youtick', GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ATTEMPT: '1',
        GITHUB_RUN_ID: '334', SOURCE_SHA: 'a'.repeat(40), CI_RUN_ID: '99', DIRECT_STAGE: stage,
        CONFIRMATION: 'DIRECT_01_' + stage.toUpperCase(),
        DIRECT_RESOURCES: JSON.stringify(resources), DIRECT_SETTINGS: JSON.stringify(settings),
        DIRECT_VERSIONS: JSON.stringify(Object.fromEntries(roles.map(k => [k, version]))),
        PREVIOUS_RUN: '333', PRIMARY_ID: '1'.repeat(32), PRIMARY_TOKEN: 'p'.repeat(40), MEDIA_ID: MEDIA_ACCOUNT.accountId, MEDIA_TOKEN: 'm'.repeat(40),
        PREVIOUS_PAYMENTS: '33333333-1111-4111-a111-111111111111', PREVIOUS_CATALOG: '44444444-2222-4222-b222-222222222222',
        PRIVATE_TICKET_KEY_V1: root, NEAR_RPC_URL: 'https://rpc.test.example',
        CARD_REFERENCE_SECRET: '77'.repeat(32), CARD_EARNINGS_TOKEN: 'e'.repeat(40),
        CLEENG_PUBLISHER_TOKEN: 'c'.repeat(40), CLEENG_WEBHOOK_SECRET: 'whsec_' + 'w'.repeat(40),
        MEDIA_OPERATOR_TOKEN: 'o'.repeat(40), STREAM_API_TOKEN: 's'.repeat(40),
        STREAM_SIGNING_KEY_PEM: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    };
    for (const [key, field] of Object.entries({ relayer: 'RELAYER_PRIVATE_KEY', payments: 'PAYMENT_OPERATOR_PRIVATE_KEY',
        bridge: 'NEAR_OPERATOR_PRIVATE_KEY', vat: 'VAT_SIGNER_PRIVATE_KEY' })) {
        const pair = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
        env[field] = 'ed25519:' + base58Encode(Buffer.concat([pair.d, pair.x].map(s => Buffer.from(s, 'base64url'))));
        pins[key] = nearPublicKey(env[field]);
    }
    env.DIRECT_PINS = JSON.stringify(pins);
    if (stage === 'closed' || stage === 'reconcile') env.DIRECT_VERSIONS = '';
    if (stage === 'provision') env.DIRECT_RESOURCES = '';
    const configs = ['provision','plan','reconcile'].includes(stage) ? {} :
        directWorkerConfigs({ mode: stage === 'close' ? 'closed' : stage, resources, settings });
    const ops = [];
    const packet = metadata(env);
    const prior = { schema: 'youtick.direct-01.receipt.v1', sha: env.SOURCE_SHA, run: env.PREVIOUS_RUN,
        mode: { closed: 'provision', login: 'closed', acceptance: 'login' }[stage],
        stage: stage === 'closed' ? 'provisioned_disabled' : 'verified', resources: { ...resources },
        versions: JSON.parse(env.DIRECT_VERSIONS || '{}'), pins: createHash('sha256').update(env.DIRECT_PINS).digest('hex'),
        identity: settings.ticketFingerprint };
    const runner = {
        prior: () => prior,
        read: role => role === 'web' ? directWebConfig(stage) : configs[role].config,
        resources: async ({mode, active}) => { ops.push(mode + (active === true ? '-active' : '')); return resources; },
        checkVersion: async (role, expected) => ops.push('check-' + role + (expected ? '-present' : '-absent')),
        empty: async role => ops.push('empty-' + role),
        migrate: async role => ops.push('migrate-' + role),
        deploy: async (role, keys) => {
            assert.deepEqual(Object.keys(keys).sort(), (configs[role]?.secretNames ?? []).slice().sort());
            ops.push('deploy-' + role);
            return version;
        },
        smoke: async () => ops.push('smoke'),
        save: data => {
            const report = JSON.stringify(data);
            for (const key of ['PRIVATE_TICKET_KEY_V1', 'PRIMARY_TOKEN', 'STREAM_SIGNING_KEY_PEM', 'NEAR_RPC_URL']) {
                assert.ok(!report.includes(env[key]));
            }
        },
    };
    return { env, runner, packet, ops, prior, run: () => releaseDirect(env, packet, runner) };
}

test('no dispatch from a fork, a branch, a stale build or a manual retry', () => {
    const { env } = fixture('closed');
    for (const change of [{ GITHUB_REF: 'refs/heads/topic' }, { GITHUB_EVENT_NAME: 'push' },
        { GITHUB_RUN_ATTEMPT: '2' }, { SOURCE_SHA: 'd'.repeat(40) }, { GITHUB_REPOSITORY: 'other/youtick' },
        { CI_RUN_ID: '0' }, { CONFIRMATION: 'DIRECT_01_ACCEPTANCE' }]) {
        assert.throws(() => verifyDispatch({ ...env, ...change }));
    }
});

test('provision is create-only and closed checks both empty databases before migration', async () => {
    const fresh = fixture('provision');
    await fresh.run();
    assert.deepEqual(fresh.ops, ['provision']);
    const closed = fixture('closed');
    await closed.run();
    assert.ok(closed.ops.includes('check-web-absent'));
    assert.ok(closed.ops.indexOf('empty-payments') < closed.ops.indexOf('migrate-catalog'));
    assert.ok(closed.ops.indexOf('empty-catalog') < closed.ops.indexOf('migrate-payments'));
    assert.ok(!closed.ops.includes('enable'));
    const used = fixture('closed');
    used.runner.empty = async () => { throw new Error('occupied'); };
    await assert.rejects(used.run);
    assert.ok(!used.ops.some(x => /migrate|deploy/.test(x)));
});

function reconciliation() {
    const f = fixture('reconcile');
    f.env.PREVIOUS_RUN = '53049366078';
    Object.assign(f.packet, metadata(f.env));
    Object.assign(f.prior, {
        sha: '5826dfb0ae62aee5be16146f4bb7bb37b456bbf8', run: f.env.PREVIOUS_RUN,
        mode: 'provision', stage: 'reconcile_provisioning',
        created: { ...resources }, failure: { stage: 'postcheck', check: 'queue', reason: 'identity' },
    });
    delete f.prior.resources;
    delete f.prior.identity;
    f.runner.save = receipt => { f.receipt = structuredClone(receipt); };
    return f;
}

test('reconciliation verifies only, and closed requires its new same-revision receipt', async () => {
    const f = reconciliation();
    await f.run();
    assert.deepEqual(f.ops, ['verify', ...roles.map(role => 'check-' + role + '-absent'), 'empty-payments', 'empty-catalog']);
    assert.equal(f.receipt.mode, 'reconcile');
    assert.equal(f.receipt.stage, 'reconciled_disabled');
    assert.equal(f.receipt.sourceRun, f.env.PREVIOUS_RUN);
    assert.deepEqual(f.receipt.resources, resources);
    assert.deepEqual(f.receipt.versions, {});
    const next = fixture('closed');
    const previous = { ...f.receipt, pins: next.prior.pins, run: next.env.PREVIOUS_RUN };
    for (const change of [{ stage: 'provisioned_disabled' }, { mode: 'provision' }, { sha: f.prior.sha },
        { stage: 'reconcile_provisioning' }, { sourceRun: '9' }, { resources: {} }, { versions: { web: version } }]) {
        next.runner.prior = () => ({ ...previous, ...change });
        await assert.rejects(next.run);
        assert.deepEqual(next.ops, []);
    }
    next.runner.prior = () => previous;
    await next.run();
    assert.ok(next.ops.indexOf('verify') < next.ops.indexOf('migrate-payments'));
    assert.ok(next.ops.includes('deploy-web'));
});

test('reconciliation refuses any other failed provision or partial, changed or occupied resources', async () => {
    for (const change of [{ sha: 'f'.repeat(40) }, { run: '2' }, { pins: 'a'.repeat(64) }, { mode: 'closed' },
        { schema: 'other' }, { stage: 'verified' }, { versions: { web: version } }, { created: {} },
        { created: { ...resources, queue: 'e'.repeat(32) } }, { failure: { stage: 'queue', check: 'create_queue', reason: 'transport' } }]) {
        const f = reconciliation();
        Object.assign(f.prior, change);
        await assert.rejects(f.run);
        assert.deepEqual(f.ops, []);
    }
    for (const [op, stage] of [['resources', 'reconcile_resources'], ['checkVersion', 'checking_absent_recovery'], ['empty', 'checking_empty_payments']]) {
        const f = reconciliation();
        f.runner[op] = async () => { throw new Error('unverified'); };
        await assert.rejects(f.run);
        assert.equal(f.receipt.stage, stage);
        assert.ok(!f.ops.some(x => /migrate|deploy|enable|disable|provision/.test(x)));
    }
});

test('the workflow gates the one failed run and its exact receipt separately from ordinary predecessors', () => {
    const flow = readFileSync(new URL('../.github/workflows/setup-direct-testnet.yml', import.meta.url), 'utf8');
    const step = flow.split('      - name: Verify the previous stage')[1].split('      - name: Inspect the Market')[0];
    assert.ok(step.includes("inputs.stage == 'reconcile'"));
    assert.ok(flow.includes("inputs.stage != 'provision' && inputs.stage != 'reconcile'"));
    const gate = step.split('        run: |\n')[1];
    const fake = [
        'gh() { case "$1" in api) echo "$RUN" ;; run) mkdir -p "$RUNNER_TEMP/packet/previous"; echo synthetic > "$RUNNER_TEMP/packet/previous/receipt.json" ;; *) return 1 ;; esac; }',
        'sha256sum() { echo "$DIGEST  $1"; }',
    ].join('\n');
    const source = '5826dfb0ae62aee5be16146f4bb7bb37b456bbf8';
    const current = 'a'.repeat(40);
    const inputs = { PATH: process.env.PATH, GITHUB_REPOSITORY: '4rmus/youtick', GITHUB_RUN_ID: '987',
        SOURCE_SHA: current, PREVIOUS_RUN: '53049366078', DIRECT_STAGE: 'reconcile',
        DIGEST: '91d02f55fdf84c5393c5c76b0f31cb21156b67fff1366f5c75bd76e8bdd5674d' };
    const run = { id: 53049366078, head_sha: source, head_branch: 'main', head_repository: { full_name: inputs.GITHUB_REPOSITORY },
        path: '.github/workflows/setup-direct-testnet.yml', event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', run_attempt: 1 };
    const status = (env, change = {}) => spawnSync('bash', ['-c', fake + '\nRUNNER_TEMP=$(mktemp -d) || exit 1\ntrap \'rm -rf "$RUNNER_TEMP"\' EXIT\n' + gate],
        { env: { ...inputs, RUN: JSON.stringify({ ...run, ...change }), ...env } }).status;
    assert.equal(status({}), 0);
    for (const env of [{ DIRECT_STAGE: 'closed' }, { PREVIOUS_RUN: '323' }, { DIGEST: 'wrong' }]) assert.notEqual(status(env), 0);
    for (const field of Object.keys(run)) assert.notEqual(status({}, { [field]: null }), 0, field);
    assert.equal(status({ DIRECT_STAGE: 'closed' }, { head_sha: current, conclusion: 'success' }), 0);
    assert.notEqual(status({ DIRECT_STAGE: 'closed' }, { head_sha: current }), 0);
    assert.notEqual(status({ DIRECT_STAGE: 'closed' }, { conclusion: 'success' }), 0);
});

test('login stays separate and only acceptance activates a verified native consumer before Web opens', async () => {
    const login = fixture('login');
    await login.run();
    assert.ok(!login.ops.includes('enable'));
    const release = fixture('acceptance');
    await release.run();
    const { ops } = release;
    assert.ok(ops.indexOf('deploy-bridge') < ops.indexOf('enable'));
    assert.ok(ops.indexOf('enable') < ops.indexOf('verify-active'));
    assert.ok(ops.indexOf('verify-active') < ops.indexOf('deploy-web'));
    assert.equal(ops.at(-1), 'smoke');
    assert.ok(!ops.some(x => x.startsWith('migrate')));
    const close = fixture('close');
    await close.run();
    assert.ok(close.ops.includes('disable'));
    assert.ok(close.ops.indexOf('deploy-web') < close.ops.indexOf('deploy-relayer'));
});

test('wrong secret, stale packet, redirected binding and version drift fail before any writes', async () => {
    for (const corrupt of [
        f => { f.env.PRIVATE_TICKET_KEY_V1 = '01'.repeat(32); },
        f => { f.env.NEAR_OPERATOR_PRIVATE_KEY = f.env.RELAYER_PRIVATE_KEY; },
        f => { f.env.CLEENG_PUBLISHER_TOKEN = f.env.CARD_EARNINGS_TOKEN; },
        f => { f.env.STREAM_SIGNING_KEY_PEM = 'invalid'; },
        f => { f.packet.sha = '3'.repeat(40); },
        f => { f.env.DIRECT_SETTINGS += ' '; },
        f => { f.runner.read = () => ({ name: 'youtick-web' }); },
        f => { f.runner.checkVersion = async () => { throw new Error('drift'); }; },
    ]) {
        const f = fixture('acceptance');
        corrupt(f);
        await assert.rejects(f.run);
        assert.ok(!f.ops.some(x => /migrate|deploy|enable|disable/.test(x)));
    }
});

test('an ambiguous activation stops before Web without repeating the mutation', async () => {
    const f = fixture('acceptance');
    const base = f.runner.resources;
    f.runner.resources = async input => {
        await base(input);
        if (input.mode === 'enable') throw new Error('ambiguous');
    };
    await assert.rejects(f.run);
    assert.equal(f.ops.filter(x => x === 'enable').length, 1);
    assert.ok(!f.ops.includes('deploy-web'));
});

test('only protected, matching main and CI artifacts are eligible', () => {
    const flow = readFileSync(new URL('../.github/workflows/setup-direct-testnet.yml', import.meta.url), 'utf8');
    const gate = readFileSync(new URL('./direct-testnet-gate.sh', import.meta.url), 'utf8');
    assert.match(gate, /required_reviewers/);
    assert.match(gate, /\.event=="push"/);
    assert.match(gate, /ci\.yml/);
    assert.match(gate, /runDetails.metadata.invocationId/);
    assert.ok(flow.includes('environment: v2-testnet'));
    assert.ok(!flow.split('  apply:')[0].includes('secrets.'));
    assert.ok(!flow.includes('V2_PARENT') && !flow.includes('STREAM_WEBHOOK_SECRET'));
    assert.match(flow, /gh attestation verify/);
    assert.match(flow, /direct-testnet-gate.sh recheck/);
    assert.ok(!flow.includes('continue-on-error'));
});


test('no stage can skip an approved predecessor or swap its resources, identity or version set', async () => {
    for (const change of [
        { run: '445' }, { sha: 'f'.repeat(40) }, { mode: 'closed' }, { stage: 'deploying_web' },
        { resources: { ...resources, queue: 'a'.repeat(31) + '2' } }, { versions: {} },
        { pins: '0'.repeat(64) }, { identity: 'c'.repeat(64) },
    ]) {
        const f = fixture('acceptance');
        Object.assign(f.prior, change);
        await assert.rejects(f.run);
        assert.deepEqual(f.ops, []);
    }
});

test('a partial migration cannot open the site and the next initial check stops on the existing schema', async () => {
    const f = fixture('closed');
    f.runner.migrate = async role => { f.ops.push('attempt-' + role); if (role === 'catalog') throw new Error(); };
    await assert.rejects(f.run);
    f.runner.empty = async () => { throw new Error(); };
    await assert.rejects(f.run);
    assert.deepEqual(f.ops.filter(s => s.startsWith('attempt-')), ['attempt-payments', 'attempt-catalog']);
    assert.ok(!f.ops.some(s => s.startsWith('deploy-')));
});

test('emergency close attempts every other role even when one version or deployment fails', async () => {
    for (const op of ['deploy', 'checkVersion']) {
        const f = fixture('close');
        let last;
        f.runner.save = receipt => { last = receipt; };
        const invoke = f.runner[op];
        f.runner[op] = async (role, ...args) => {
            if (role === 'payments') throw new Error('unknown');
            return invoke(role, ...args);
        };
        await assert.rejects(f.run);
        assert.deepEqual(last.unresolved, ['payments']);
        assert.equal(last.stage, 'reconcile_close');
        assert.ok(roles.every(role => role === 'payments' || f.ops.includes('deploy-' + role)));
        assert.ok(f.ops.includes('disable'));
    }
});

test('closed and login probes reject an active card path, wrong Market or public Web fallback', async () => {
    const { directSmoke } = await import('./direct-testnet-runner.mjs');
    const { planDirectTestnet } = await import('./prepare-direct-testnet.mjs');
    const { accounts, workers } = planDirectTestnet();
    const app = workers.relayer.vars.ALLOWED_ORIGINS;
    function smoke(mode, change = '') {
        const login = mode === 'login';
        return directSmoke(mode, async (url, init) => {
            assert.equal(init.credentials, 'omit');
            assert.equal(init.redirect, 'error');
            assert.ok(['OPTIONS', 'GET'].includes(init.method));
            const error = code => Response.json({ error: code }, { status: 503 });
            if (url === app + '/tickets') {
                if (change === 'site') return new Response('live');
                return login ? new Response('', { headers: {
                    'Content-Security-Policy': 'script-src https://accounts.google.com/gsi/client',
                    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
                } }) : new Response('Testnet closed', { status: 503 });
            }
            if (url.startsWith(workers.relayer.origin + '/')) {
                if (!login) return error('relayer_disabled');
                if (url.endsWith('/v1/ckd') && change !== 'legacy') return error('route_disabled');
                return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': app } });
            }
            if (url.startsWith(workers.payments.origin + '/')) return change === 'sale' ? new Response('') : error('payment_service_disabled');
            if (url === workers.bridge.origin + '/__health') return Response.json({
                stage: 'DISABLED', marketBinding: { market: change === 'market' ? 'other.testnet' : accounts.market },
                newUploadReady: false, playbackReady: false, directStreamEventsReady: change === 'events',
            });
            assert.equal(url, workers.catalog.origin + '/__health');
            return Response.json({ stage: 'DISABLED', contractId: accounts.market, ingestionEnabled: false });
        });
    }
    for (const mode of ['login', 'closed', 'close']) {
        await smoke(mode);
        for (const change of ['sale', 'market', 'site', 'events']) await assert.rejects(smoke(mode, change));
    }
    await assert.rejects(smoke('login', 'legacy'));
});

test('provision retains the failing list and numeric Cloudflare error in the receipt, without response data', async () => {
    const { directResources } = await import('./direct-testnet-resources.mjs');
    const f = fixture('provision');
    let receipt;
    f.runner.save = data => { receipt = structuredClone(data); };
    let reported;
    f.runner.reportFailure = failure => { reported = failure; };
    f.runner.resources = options => directResources({ ...options, fetchImpl: async () =>
        Response.json({ success: false, errors: [{ code: 10000, message: 'private-marker' }] }, { status: 403 }) });
    await assert.rejects(f.run, /direct_provisioning_incomplete/);
    assert.equal(receipt.stage, 'reconcile_provisioning');
    assert.deepEqual(reported, receipt.failure);
    assert.deepEqual(receipt.created, {});
    assert.deepEqual(receipt.failure, { stage: 'preflight', check: 'primary_d1', reason: 'http', status: 403, code: 10000 });
    assert.doesNotMatch(JSON.stringify(receipt), /private-marker/);
});

test('untrusted error properties never enter a public receipt', async () => {
    const f = fixture('provision');
    let receipt;
    f.runner.save = data => { receipt = structuredClone(data); };
    f.runner.resources = () => { throw Object.assign(new Error('private-marker'), {
        failure: { reason: 'private-marker' }, created: { payments: 'private-marker' },
    }); };
    await assert.rejects(f.run);
    assert.deepEqual(receipt.created, {});
    assert.equal(receipt.failure.reason, 'unexpected');
    assert.doesNotMatch(JSON.stringify(receipt), /private-marker/);
});

test('failed resource verification records the exact check before any migration or deployment', async () => {
    const { directResources } = await import('./direct-testnet-resources.mjs');
    const f = fixture('closed');
    let receipt;
    f.runner.save = data => { receipt = structuredClone(data); };
    f.runner.resources = options => directResources({ ...options, fetchImpl: async () => new Response('private-marker') });
    await assert.rejects(f.run, /direct_resources_incomplete/);
    assert.equal(receipt.stage, 'reconcile_resources');
    assert.deepEqual(receipt.failure, { stage: 'preflight', check: 'primary_d1', reason: 'invalid_json', status: 200 });
    assert.ok(!('created' in receipt));
    assert.ok(!f.ops.some(op => /^(deploy|migrate)-/.test(op)));
});

const accepted = '53207584713';
const acceptedSha = '8f3232d779b7b978f64711b329b1f55e6d025a02';
function updateFixture() {
    const f = fixture('acceptance');
    Object.assign(f.env, { PREVIOUS_RUN: accepted, CONFIRMATION: 'DIRECT_01_ACCEPTANCE_UPDATE' });
    for (const key of ['RELAYER_PRIVATE_KEY', 'PRIVATE_TICKET_KEY_V1', 'PAYMENT_OPERATOR_PRIVATE_KEY', 'VAT_SIGNER_PRIVATE_KEY',
        'CARD_REFERENCE_SECRET', 'CLEENG_PUBLISHER_TOKEN', 'CLEENG_WEBHOOK_SECRET', 'NEAR_RPC_URL', 'NEAR_OPERATOR_PRIVATE_KEY',
        'CARD_EARNINGS_TOKEN', 'MEDIA_OPERATOR_TOKEN', 'STREAM_API_TOKEN', 'STREAM_SIGNING_KEY_PEM']) f.env[key] = '';
    Object.assign(f.prior, { mode: 'acceptance', sha: acceptedSha, run: accepted });
    Object.assign(f.packet, metadata(f.env));
    f.runner.save = value => { f.receipt = structuredClone(value); };
    const deploy = f.runner.deploy;
    f.runner.deploy = async (...args) => {
        await deploy(...args);
        return version.replace(/^1/, '3');
    };
    return f;
}

test('the pinned active trial updates only Web and retains all six verified versions', async () => {
    const f = updateFixture();
    await f.run();
    assert.deepEqual(f.ops.filter(x => !x.startsWith('check-')),
        ['verify-active', 'deploy-web', 'verify-active', 'smoke']);
    assert.deepEqual(f.packet.update, ['web']);
    for (const role of roles) {
        const check = f.ops.indexOf('check-' + role + '-present');
        assert.ok(check >= 0 && check < f.ops.indexOf('deploy-web'));
        assert.ok(f.ops.lastIndexOf('check-' + role + '-present') > f.ops.indexOf('deploy-web'));
    }
    assert.equal(f.receipt.stage, 'verified');
    assert.equal(f.receipt.sourceRun, accepted);
    assert.deepEqual(f.receipt.versions, { ...f.prior.versions, web: version.replace(/^1/, '3') });
});

test('updates require distinct confirmation, the exact predecessor and a stable active deployment', async () => {
    for (const change of [{ PREVIOUS_RUN: '222' }, { DIRECT_STAGE: 'login' }, { CONFIRMATION: 'DIRECT_01_ACCEPTANCE' }]) {
        assert.throws(() => verifyDispatch({ ...updateFixture().env, ...change }));
    }
    for (const change of [{ sha: 'a'.repeat(40) }, { run: '222' }, { mode: 'login' }, { stage: 'checking_public_routes' },
        { pins: 'a'.repeat(64) }, { identity: 'b'.repeat(64) }, { resources: {} }, { versions: {} }]) {
        const f = updateFixture();
        Object.assign(f.prior, change);
        await assert.rejects(f.run);
        assert.deepEqual(f.ops, []);
    }
    for (const breakCheck of [
        f => { f.runner.resources = async () => { throw new Error('disabled'); }; },
        f => { f.runner.checkVersion = async role => { if (role === 'payments') throw new Error('drift'); }; },
        f => { f.runner.checkVersion = async role => { if (role === 'bridge') throw new Error('drift'); }; },
        f => { f.packet.update = ['bridge', 'web']; },
        f => { f.env.DIRECT_SETTINGS += ' '; },
    ]) {
        const f = updateFixture();
        breakCheck(f);
        await assert.rejects(f.run);
        assert.ok(!f.ops.some(x => /migrate|deploy|enable|disable/.test(x)));
    }
});

test('failed Web confirmation retains all other versions and never retries', async () => {
    const f = updateFixture();
    f.runner.checkVersion = async (role, id) => {
        if (role === 'web' && id !== version) throw new Error('unconfirmed');
    };
    await assert.rejects(f.run);
    assert.deepEqual(f.ops.filter(x => x.startsWith('deploy-')), ['deploy-web']);
    assert.equal(f.receipt.stage, 'checking_web');
    assert.deepEqual(f.receipt.versions, { ...f.prior.versions, web: version.replace(/^1/, '3') });
});

test('the protected update pins the previous successful receipt, parent and unchanged public settings', () => {
    const flow = readFileSync(new URL('../.github/workflows/setup-direct-testnet.yml', import.meta.url), 'utf8');
    const step = flow.split('      - name: Verify the previous stage')[1].split('      - name: Inspect the Market')[0];
    const gate = step.split('        run: |\n')[1];
    const fake = [
        'gh() { case "$2" in */commits/*) echo "$PARENT" ;; */actions/runs/*) echo "$RUN" ;; download) mkdir -p "$RUNNER_TEMP/packet/previous"; echo synthetic > "$RUNNER_TEMP/packet/previous/receipt.json" ;; *) return 1 ;; esac; }',
        'sha256sum() { if [[ $# == 0 ]]; then cat >/dev/null; echo "$SETTINGS_DIGEST  -"; else echo "$DIGEST  $1"; fi; }',
    ].join('\n');
    const inputs = { PATH: process.env.PATH, GITHUB_REPOSITORY: '4rmus/youtick', GITHUB_RUN_ID: '987',
        SOURCE_SHA: 'a'.repeat(40), PREVIOUS_RUN: accepted, DIRECT_STAGE: 'acceptance', DIRECT_SETTINGS: 'public',
        CONFIRMATION: 'DIRECT_01_ACCEPTANCE_UPDATE', PARENT: JSON.stringify({ parents: [{ sha: acceptedSha }] }),
        DIGEST: '69e9b2c2a8924c0db1fb737369dc0e8e182f7646b8695019e0a7132bcc497010',
        SETTINGS_DIGEST: '0f88f3c63050ee7d0523f60ecf1bafa544655364c7c60730f6dd68e1c8f1007b' };
    const run = { id: Number(accepted), head_sha: acceptedSha, head_branch: 'main', head_repository: { full_name: inputs.GITHUB_REPOSITORY },
        path: '.github/workflows/setup-direct-testnet.yml', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', run_attempt: 1 };
    const status = (env, change = {}) => spawnSync('bash', ['-c', fake + '\nRUNNER_TEMP=$(mktemp -d) || exit 1\ntrap \'rm -rf "$RUNNER_TEMP"\' EXIT\n' + gate],
        { env: { ...inputs, RUN: JSON.stringify({ ...run, ...change }), ...env } }).status;
    assert.equal(status({}), 0);
    for (const change of [{ PREVIOUS_RUN: '123' }, { DIRECT_STAGE: 'login' }, { CONFIRMATION: 'DIRECT_01_ACCEPTANCE' }, { DIGEST: 'bad' },
        { SETTINGS_DIGEST: 'bad' }, { PARENT: '{"parents":[]}' }]) assert.notEqual(status(change), 0, JSON.stringify(change));
    for (const field of Object.keys(run)) assert.notEqual(status({}, { [field]: null }), 0, field);
});

test('the Web update excludes all service secrets from the protected operation', () => {
    const flow = readFileSync(new URL('../.github/workflows/setup-direct-testnet.yml', import.meta.url), 'utf8');
    const serviceBindings = flow.split('      - name: Apply only the approved direct-01 stage')[1].split('        run:')[0]
        .split('\n').filter(line => /secrets\.(DIRECT_01_|V2_NEAR_RPC_URL)/.test(line));
    assert.equal(serviceBindings.length, 13);
    for (const line of serviceBindings) assert.ok(line.includes("inputs.confirmation != 'DIRECT_01_ACCEPTANCE_UPDATE' &&"));
});

test('a lost Web deployment response leaves its version unresolved without a second write', async () => {
    const f = updateFixture();
    f.runner.deploy = async role => { f.ops.push('deploy-' + role); throw new Error('unknown'); };
    await assert.rejects(f.run);
    assert.deepEqual(f.ops.filter(x => x.startsWith('deploy-')), ['deploy-web']);
    assert.equal(f.receipt.stage, 'deploying_web');
    const expected = { ...f.prior.versions };
    delete expected.web;
    assert.deepEqual(f.receipt.versions, expected);
});
