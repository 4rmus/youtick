import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    BASE_SECRETS, BRIDGE, DEFAULT_OPERATOR_KEY_SET, OPERATOR_KEY_SETS, OPTIONAL_STREAM_SECRETS, RETIRED_SECRETS, STREAM_SECRETS, bridgeHost,
} from './v2-testnet-bridge-release.mjs';
import { MEDIA_ACCOUNT } from './v2-testnet-release.mjs';
import { legacyBridgeStatus } from './v2-legacy-bridge-status.mjs';
import { JOBS, retireStudioJob, studioObjectStatus, studioStatus } from './legacy-studio/retire.mjs';

const workflows = [
    'ci.yml',
    'codeql.yml',
    'deploy-preview.yml',
    'retire-v1-reader.yml',
    'deploy-public-testnet.yml',
    'deploy-v2-testnet.yml',
    'deploy-v2-testnet-bridge.yml',
    'v2-legacy-bridge-status.yml',
    'retire-legacy-studio-jobs.yml',
    'bootstrap-v2-testnet.yml',
    'bootstrap-public-testnet.yml',
    'preview-market-code-update.yml',
    'promote-production.yml',
];

test('Studio cleanup only runs manually in the default testnet account and restores the original version', async () => {
    const source = await readFile(new URL('../.github/workflows/retire-legacy-studio-jobs.yml', import.meta.url), 'utf8');
    assert.match(source, /if: github.ref == 'refs\/heads\/main' && \(inputs.confirmation == 'RETIRE_TWO_LEGACY_STUDIO_JOBS' \|\| inputs.confirmation == 'INSPECT_LEGACY_V2_OUTBOX' \|\| inputs.confirmation == 'CLOSE_RETIRED_V2_SERVICES'\)/);
    assert.match(source, /'RETIRE_TWO_LEGACY_STUDIO_JOBS' && 'clean' \|\| inputs.confirmation == 'CLOSE_RETIRED_V2_SERVICES' && 'close' \|\| 'inspect'/);
    assert.match(source, /always\(\).*hashFiles\('legacy\/closed-id'\) == ''/);
    assert.match(source, /success\(\).*'CLOSE_RETIRED_V2_SERVICES'.*hashFiles\('legacy\/closed-id'\) != ''/);
    assert.doesNotMatch(source, /V2_MEDIA_|\bd1 (execute|migrations)|wrangler delete/);
    assert.match(source, /prepare.mjs "\$ACTION"/);
    assert.match(source, /maintenance.mjs "\$ACTION"/);
    assert.match(source, /environment:\n      name: v2-testnet/);
    assert.match(source, /required_reviewers/);
    assert.match(source, /ref: f0a73bf3de969e0524c1d98fb0c30c3312b6f4ce/);
    assert.match(source, /if: always\(\).*candidate-id[\s\S]+maintenance.mjs restore/);
    assert.deepEqual(new Set([...source.matchAll(/secrets\.(\w+)/g)].map(m => m[1])),
        new Set(['V2_CLOUDFLARE_ACCOUNT_ID', 'V2_CLOUDFLARE_API_TOKEN', 'V2_LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN']));
    assert.equal(source.match(/secrets.V2_LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN/g).length, 1);
    assert.doesNotMatch(source, /wrangler deploy (?!--dry-run)|\b(push|schedule|pull_request):/);
});

test('Studio status checks both exact objects and counts any remaining alarm or data without revealing contents', async () => {
    const market = 'v2-market-261007.youtick-dev-v3.testnet';
    const names = new Map([...JOBS].map(([key, id]) => [`job:testnet:${market}:${id}:1`, key]));
    const [first, second] = JOBS.keys();
    const data = new Map([[first, new Map([['job:v1', 'private details']])], [second, new Map()]]);
    const alarms = new Map([[second, 100]]);
    const binding = {
        idFromName: name => names.get(name),
        get: id => ({ fetch: async url => {
            assert.equal(url, 'https://object/internal/studio-status');
            return Response.json(await studioObjectStatus({ id, storage: {
                list: ({ limit }) => { assert.equal(limit, 1); return data.get(id); },
                getAlarm: () => alarms.get(id) ?? null,
            } }));
        } }),
    };
    const env = { LIVEPEER_CONTROL: binding, CF_VERSION_METADATA: { id: 'temporary' } };
    assert.deepEqual(await studioStatus(env), { version: 'temporary', remaining: 2 });
    alarms.clear();
    assert.equal((await studioStatus(env)).remaining, 1);
    data.get(first).clear();
    assert.equal((await studioStatus(env)).remaining, 0);
    await assert.rejects(studioObjectStatus({ id: 'operator' }), /unexpected_job/);
    binding.get = () => ({ fetch: async () => Response.json({}) });
    await assert.rejects(studioStatus(env), /invalid_job_status/);
    binding.idFromName = () => 'wrong';
    await assert.rejects(studioStatus(env), /unexpected_namespace/);
});

test('only the two matching retired Studio objects can erase their own storage', async () => {
    const market = 'v2-market-261007.youtick-dev-v3.testnet';
    assert.equal(JOBS.size, 2);
    for (const [key, id] of JOBS) {
        const actions = [];
        const job = { jobId: id, generation: 1, network: 'testnet', contractId: market,
            profileId: 'paid-media-livepeer-v1', profileConfigSha256: 'profile', state: 'ONCHAIN_PUBLISHED',
            publication: { job_id: id, asset_id_hash: 'asset' } };
        const final = { publication_id: id, generation: 1, profile_id: job.profileId, availability: 'TAKEDOWN',
            profile_config_sha256: job.profileConfigSha256, asset_id_hash: 'asset' };
        const records = new Map([['job:v1', job], ['reconcile:v1', {}]]);
        const state = {
            id: { toString: () => key, equals: name => name === `job:testnet:${market}:${id}:1` },
            blockConcurrencyWhile: fn => fn(),
            storage: { list: () => records, setAlarm: () => actions.push('defer'),
                deleteAlarm: () => actions.push('cancel'), deleteAll: () => actions.push('erase') },
        };
        const env = { NEAR_NETWORK: 'testnet', MARKET_PROTOCOL: 'v2', VIDEO_ENVIRONMENT: 'v2-testnet',
            MARKET_CONTRACT_ID: market, LIVEPEER_CONTROL: { idFromName: name => name } };
        const run = async (overrides = {}, read = () => final) => {
            await retireStudioJob(state, { ...env, ...overrides }, read, Date.now() + 60_000);
            return actions.splice(0);
        };
        assert.equal(await retireStudioJob(state, env, () => final, 0), false);
        assert.equal(await retireStudioJob({ id: 'operator' }, env, () => final, Infinity), false);
        assert.deepEqual(await run({ NEAR_NETWORK: 'mainnet' }), []);
        assert.deepEqual(await run({ LIVEPEER_CONTROL: { idFromName: () => 'other namespace' } }), []);
        assert.deepEqual(await run({}, () => { throw Error('RPC'); }), ['defer']);
        for (const change of [{ availability: 'ACTIVE' }, { profile_id: 'paid-media-v1' },
            { publication_id: 'different' }, { generation: 2 }, { asset_id_hash: 'other' }]) {
            assert.deepEqual(await run({}, () => ({ ...final, ...change })), ['defer']);
        }
        records.set('job:v1', { ...job, state: 'FINALIZE_RETRY' });
        assert.deepEqual(await run(), ['defer']);
        records.set('job:v1', job);
        records.set('outbox:' + id + ':suspend-sales', { state: 'PENDING' });
        assert.deepEqual(await run(), ['defer']);
        records.delete('outbox:' + id + ':suspend-sales');
        assert.deepEqual(await run(), ['cancel', 'erase']);
    }
});

test('legacy V2 inspection is manual, main-only and limited to the protected operator credential', async () => {
    const source = await readFile(new URL('../.github/workflows/v2-legacy-bridge-status.yml', import.meta.url), 'utf8');
    assert.match(source, /\non:\n  workflow_dispatch:\s+permissions:\n  contents: read\n  actions: read\s+jobs:/);
    assert.match(source, /if: github.ref == 'refs\/heads\/main'/);
    assert.match(source, /environment:\n      name: v2-testnet\n/);
    assert.match(source, /required_reviewers/);
    assert.deepEqual([...source.matchAll(/secrets\.(\w+)/g)].map(m => m[1]), ['V2_LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN']);
    assert.doesNotMatch(source, /wrangler|upload-artifact|workflow_call|repository_dispatch/);
});

test('legacy V2 status sends only fixed GETs and reports counts without reservation details', async () => {
    const origin = 'https://bridge-v2-testnet.youtick.net';
    const token = 'a'.repeat(40);
    const health = { service: 'livepeer-bridge', status: 'ok', stage: 'ENABLED',
        versionId: 'f47cb1f9-1127-488d-9b35-1be55724ae77',
        compactUpload: { network: 'testnet', market: 'v2-market-261007.youtick-dev-v3.testnet' } };
    const outbox = { schema: 'youtick.livepeer-operator-outbox-status.v1', totalRecords: 4,
        confirmedRecords: 4, invalidRecords: 0, scanActive: false };
    const admission = { schema: 'youtick.livepeer-admission-status.v1', status: 'OPEN', reservations: {} };
    const calls = [];
    const probe = () => legacyBridgeStatus(token, async (url, init) => {
        calls.push([url, init.method, init.redirect, init.headers?.Authorization]);
        return Response.json([health, outbox, admission][(calls.length - 1) % 3]);
    });
    assert.deepEqual(await probe(), { totalRecords: 4, confirmedRecords: 4, invalidRecords: 0,
        scanActive: false, reservations: 0, clear: true });
    assert.deepEqual(calls, [
        [origin + '/__health', 'GET', 'error', undefined],
        [origin + '/v1/operations/operator-outbox-status', 'GET', 'error', 'Bearer ' + token],
        [origin + '/v1/operations/admission-status', 'GET', 'error', 'Bearer ' + token],
    ]);
    outbox.confirmedRecords = 3;
    outbox.invalidRecords = 1;
    assert.equal((await probe()).clear, false);
    outbox.invalidRecords = 0;
    assert.equal((await probe()).clear, false);
    outbox.confirmedRecords = 4;
    outbox.scanActive = true;
    assert.equal((await probe()).clear, false);
    outbox.scanActive = false;
    outbox.totalRecords = outbox.confirmedRecords = 256;
    assert.equal((await probe()).clear, false);
    outbox.totalRecords = outbox.confirmedRecords = 4;
    admission.reservations = { privateJob: { creator: 'privateCreator' } };
    const busy = await probe();
    assert.equal(busy.clear, false);
    assert.equal(busy.reservations, 1);
    assert.doesNotMatch(JSON.stringify(busy), /private/);
    admission.reservations = [];
    await assert.rejects(probe, /invalid_status/);
    admission.reservations = {};
    outbox.invalidRecords = 1;
    await assert.rejects(probe, /invalid_status/);
    outbox.invalidRecords = 0;
    outbox.totalRecords = '4';
    await assert.rejects(probe, /invalid_status/);
    await assert.rejects(() => legacyBridgeStatus(token, async (_, init) => init.headers.Authorization
        ? new Response('private', { status: 403 }) : Response.json(health)), /^Error: outbox_unavailable$/);
    health.versionId = 'wrong';
    calls.length = 0;
    await assert.rejects(() => legacyBridgeStatus('', () => calls.push('unexpected')), /operator_token_invalid/);
    assert.equal(calls.length, 0);
    await assert.rejects(probe, /wrong_bridge/);
    assert.equal(calls.length, 1);
    await assert.rejects(() => legacyBridgeStatus(token, async () => { throw Error('private'); }), /health_unavailable/);
});

test('every third-party GitHub Action is pinned to a full commit SHA', async () => {
    for (const workflow of workflows) {
        const source = await readFile(new URL(`../.github/workflows/${workflow}`, import.meta.url), 'utf8');
        const uses = [...source.matchAll(/\buses:\s+([^\s#]+)@([^\s#]+)/g)];
        assert.ok(uses.length > 0, `${workflow} has no action references`);
        for (const [, action, ref] of uses) {
            assert.match(ref, /^[0-9a-f]{40}$/, `${action} in ${workflow} is not SHA-pinned`);
        }
    }
});

test('release provenance and runtime SBOM attestations stay mandatory', async () => {
    const source = await readFile(
        new URL('../.github/workflows/deploy-preview.yml', import.meta.url),
        'utf8',
    );
    const assemble = source.slice(source.indexOf('  assemble:'));

    assert.match(assemble, /attestations: write/);
    assert.match(assemble, /id-token: write/);
    assert.match(source, /npm sbom --omit=dev --sbom-format=spdx/);
    assert.match(assemble, /subject-checksums: \$\{\{ runner\.temp \}\}\/release\/SHA256SUMS/);
    assert.match(assemble, /sbom-path: \$\{\{ runner\.temp \}\}\/components\/preview\/web\.spdx\.json/);
    assert.match(assemble, /sbom-path: \$\{\{ runner\.temp \}\}\/components\/bridge\/bridge\.spdx\.json/);
});

test('normal-WASM contract SBOM artifacts stay mandatory', async () => {
    const source = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const audit = source.slice(
        source.indexOf('  rust-wasm-audit:'),
        source.indexOf('  detect-changes:'),
    );
    assert.match(audit, /cargo metadata/);
    assert.match(audit, /--filter-platform wasm32-unknown-unknown/);
    assert.match(audit, /generate-contract-spdx\.mjs/);
    assert.match(audit, /name: contract-sbom-\$\{\{ github\.sha \}\}/);
    assert.match(audit, /retention-days: 30/);
});

test('testnet Market code update stays exact-main, one-shot and protected', async () => {
    const [ci, workflow, helper, policy] = await Promise.all([
        readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'),
        readFile(new URL('../.github/workflows/preview-market-code-update.yml', import.meta.url), 'utf8'),
        readFile(new URL('../workers/livepeer-bridge/scripts/market-code-update.mjs', import.meta.url), 'utf8'),
        readFile(new URL('../workers/livepeer-bridge/scripts/market-code-update-policy.json', import.meta.url), 'utf8'),
    ]);
    const triggers = workflow.slice(workflow.indexOf('on:'), workflow.indexOf('concurrency:'));

    assert.match(triggers, /\n  workflow_dispatch:\n/);
    assert.doesNotMatch(triggers, /\n  (?:pull_request|push|workflow_run|workflow_call|repository_dispatch|schedule):/);
    assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
    assert.match(workflow, /concurrency:\n  group: deploy-preview/);
    assert.match(workflow, /name: Preview/);
    assert.match(workflow, /UPDATE_EXISTING_TESTNET_MARKET_CODE/);
    assert.match(workflow, /\.event == "push"/);
    assert.match(workflow, /\.head_branch == "main"/);
    assert.match(workflow, /\.head_sha == \$sha/);
    assert.match(workflow, /market-contract-\$\{REQUESTED_SHA\}/);
    assert.match(workflow, /sha256sum contracts\/nft-ticket\/Cargo\.lock/);
    assert.match(workflow, /--signer-workflow "\$\{GITHUB_REPOSITORY\}\/\.github\/workflows\/ci\.yml"/);
    assert.match(workflow, /--source-digest "\$\{REQUESTED_SHA\}"/);
    assert.match(workflow, /PREVIEW_MARKET_DEPLOY_PRIVATE_KEY/);
    assert.match(workflow, /NEAR_RPC_URL: \$\{\{ secrets\.NEAR_RPC_URL \}\}/);
    assert.equal((workflow.match(/ref: main/g) ?? []).length, 2);
    assert.match(workflow, /\.stage == "DISABLED"/);
    assert.match(workflow, /\.providerMutationEnabled == false/);
    assert.match(workflow, /\.newUploadReady == false/);
    assert.match(workflow, /\.sponsoredUploadQuoteReady == false/);
    assert.match(workflow, /\.sponsoredUploadRelayReady == false/);
    assert.match(workflow, /if: always\(\)\n        with:\n          name: preview-market-code-update/);
    assert.match(workflow, /if-no-files-found: ignore/);
    assert.doesNotMatch(workflow, /PREVIEW_NEAR_OPERATOR_PRIVATE_KEY|SPONSOR_RELAYER|QUOTE_PRIVATE_KEY/);
    assert.doesNotMatch(triggers, /account|target|rpc|method|init|migrate/i);

    assert.match(ci, /name: market-runtime-candidate-\$\{\{ github\.sha \}\}/);
    assert.match(ci, /name: market-contract-\$\{\{ github\.sha \}\}/);
    assert.match(ci, /workers\/livepeer-bridge\/scripts\/market-code-update\*\)\n\s+bridge=true\n\s+contracts=true\n\s+;;/);
    assert.ok(
        ci.indexOf('workers/livepeer-bridge/scripts/market-code-update*)')
            < ci.indexOf('workers/livepeer-bridge/*)'),
        'Market update paths must precede the general Bridge path rule',
    );
    assert.match(ci, /workers\/livepeer-bridge\/scripts\/v2-testnet-bootstrap\*\)\n(?:\s+#.*\n)?\s+bridge=true\n\s+contracts=true\n\s+;;/);
    assert.ok(
        ci.indexOf('workers/livepeer-bridge/scripts/v2-testnet-bootstrap*)')
            < ci.indexOf('workers/livepeer-bridge/*)'),
        'V2 bootstrap paths must precede the general Bridge path rule',
    );
    assert.match(ci, /github\.event_name == 'push'/);
    assert.match(ci, /github\.ref == 'refs\/heads\/main'/);
    assert.match(ci, /Attest exact Market runtime provenance/);
    assert.match(ci, /name: Retain exact Market runtime artifact\n/);
    assert.match(ci, /retention-days: 30/);
    assert.match(ci.slice(ci.indexOf('  ci-gate:')), /\n      - market-runtime-artifact\n/);

    assert.match(helper, /actions: \[actions\.deployContract\(wasmBytes\)\]/);
    assert.match(helper, /receiverId: targetContractId/);
    assert.match(helper, /new JsonRpcProvider\(\{ url: rpcUrl \}, \{ retries: 1 \}\)/);
    assert.match(helper, /createSignedTransaction/);
    assert.match(helper, /encodeTransaction\(signedTransaction\)/);
    assert.match(helper, /sendTransactionUntil\(signedTransaction, 'FINAL'\)/);
    assert.doesNotMatch(helper, /signAndSendTransaction/);
    assert.match(helper, /broadcast_error_code/);
    assert.match(helper, /provider_error_code/);
    const providerClassifier = helper.slice(
        helper.indexOf('function safeProviderErrorCode'),
        helper.indexOf('async function query'),
    );
    assert.match(providerClassifier, /rpc_http_/);
    assert.doesNotMatch(providerClassifier, /\.message/);
    assert.doesNotMatch(helper, /actions\.(?:functionCall|transfer|addKey|deleteKey|createAccount|deleteAccount)/);
    assert.match(helper, /market_code_update_state_changed/);
    assert.match(helper, /market_code_update_reconcile_required/);
    assert.match(helper, /request_type: 'view_code'/);
    assert.match(helper, /market_code_update_deploy_key_set_mismatch/);
    assert.match(helper, /permission\.allowance === expected\.allowance/);
    assert.match(helper, /market_code_update_reserve_insufficient/);
    assert.match(helper, /status: 'POSTCHECK_FAILED'/);
    assert.doesNotMatch(helper, /https:\/\/rpc\.testnet\.near\.org/);

    const parsedPolicy = JSON.parse(policy);
    assert.equal(parsedPolicy.target_contract_id, 'lp-arch-market-v2-260809.youtick-dev-v3.testnet');
    assert.equal(parsedPolicy.expected_governance.new_purchases_paused, true);
    assert.equal(parsedPolicy.expected_access_state.market_contract_id, parsedPolicy.target_contract_id);
    assert.match(parsedPolicy.max_deploy_cost_yocto, /^[1-9][0-9]*$/);
    assert.match(parsedPolicy.expected_bridge_key.allowance, /^[1-9][0-9]*$/);
    assert.equal(Object.hasOwn(parsedPolicy, 'rpc_url'), false);
});

test('Access artifacts retain same-run provenance and reject altered or incomplete bytes', async () => {
    const source = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const shellStep = (name) => source.split(`- name: ${name}\n`)[1]
        .split(/\n      - /)[0].split('run: |\n')[1].replace(/^          /gm, '').trim();
    const packageStep = shellStep('Package exact Access runtime artifact');
    const verifyStep = shellStep('Verify same-run Access runtime candidate');
    const directory = await mkdtemp(join(tmpdir(), 'access-runtime-'));
    const env = {
        ...process.env, RUNNER_TEMP: directory, GITHUB_WORKSPACE: directory,
        GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1',
    };
    const run = (script, overrides = {}) => execFileSync('bash', ['-euo', 'pipefail', '-c', script], {
        cwd: directory, env: { ...env, ...overrides }, stdio: 'pipe',
    });
    try {
        const contract = join(directory, 'contracts/access-control');
        await mkdir(join(contract, 'target/near'), { recursive: true });
        await writeFile(join(contract, 'target/near/youtick_access_control.wasm'), '\0asm');
        await writeFile(join(contract, 'target/near/youtick_access_control_abi.json'), '{}');
        await writeFile(join(contract, 'Cargo.lock'), '# test lockfile\n');
        run(packageStep);
        run(verifyStep);
        assert.throws(() => run(verifyStep, { GITHUB_SHA: 'b'.repeat(40) }));
        assert.throws(() => run(verifyStep, { GITHUB_RUN_ID: '124' }));
        assert.throws(() => run(verifyStep, { GITHUB_RUN_ATTEMPT: '2' }));
        await writeFile(join(directory, 'access-runtime/youtick_access_control.wasm'), 'changed');
        assert.throws(() => run(verifyStep));
        run(packageStep);
        await rm(join(directory, 'access-runtime/youtick_access_control_abi.json'));
        assert.throws(() => run(verifyStep));
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
    const retained = source.slice(source.indexOf('\n  market-runtime-artifact:'), source.indexOf('\n  protocol:'));
    assert.match(retained, /github\.event_name == 'push'/);
    assert.match(retained, /github\.ref == 'refs\/heads\/main'/);
    assert.match(retained, /needs\.contracts\.result == 'success'/);
    assert.match(retained, /name: access-runtime-candidate-\$\{\{ github\.sha \}\}/);
    assert.match(retained, /subject-checksums: \$\{\{ runner\.temp \}\}\/access-runtime\/SHA256SUMS/);
    assert.match(retained, /name: access-contract-\$\{\{ github\.sha \}\}[\s\S]*retention-days: 30/);
    assert.ok(retained.indexOf('Verify same-run Access') < retained.indexOf('Attest exact Access'));
});

test('fresh public-testnet bootstrap is reviewed, durable before send and never auto-rerun', async () => {
    const [source, helper] = await Promise.all([
        readFile(new URL('../.github/workflows/bootstrap-public-testnet.yml', import.meta.url), 'utf8'),
        readFile(new URL('../workers/livepeer-bridge/scripts/public-testnet-bootstrap.mjs', import.meta.url), 'utf8'),
    ]);
    const triggers = source.slice(source.indexOf('\non:'), source.indexOf('\nconcurrency:'));
    assert.match(triggers, /workflow_dispatch:/);
    assert.doesNotMatch(triggers, /\n  (?:push|pull_request|schedule|workflow_run|workflow_call):/);
    assert.match(source, /group: public-testnet-video\n  cancel-in-progress: false/);
    assert.equal((source.match(/github\.run_attempt == 1/g) ?? []).length, 2);
    assert.match(source, /environment:\n      name: public-testnet/);
    assert.match(source, /--source-digest "\$SOURCE_SHA"/);
    assert.match(source, /--source-ref refs\/heads\/main --deny-self-hosted-runners/);
    assert.match(source, /verificationResult\.signature\.certificate\.runInvocationURI/);
    assert.match(source, /metadata\['digest'\]/);
    assert.match(source, /set\(z\.namelist\(\)\) == names/);
    assert.match(source, /select\(\.name == \$name\)\] \| length == 0/);
    assert.match(source, /PUBLIC_DEPLOY" == false && "\$PREVIEW_DEPLOY" == false/);
    assert.ok(source.indexOf('Verify artifacts before accessing the parent secret') < source.indexOf('secrets.PUBLIC_TESTNET_BOOTSTRAP_PARENT_PRIVATE_KEY'));
    assert.ok(source.indexOf('Persist public transaction hashes before any broadcast') < source.indexOf('Send each transaction once'));
    const uploadPaths = [...source.matchAll(/\n          path: ([^\n]+)/g)].map((m) => m[1]);
    assert.equal(uploadPaths.length, 4);
    assert.ok(uploadPaths.every((p) => !/parent\.json|signed\//.test(p)));
    assert.equal((helper.match(/await rpc\('send_tx'/g) ?? []).length, 1);
    assert.match(helper, /await rpc\('tx', \{ tx_hash: txHash, sender_account_id: parent/);
    assert.match(helper, /signer\.signTransaction\(tx\)/);
    assert.match(helper, /baseEncode\(txHash\)/);
    assert.doesNotMatch(helper, /runMarketCodeUpdate|sendTransactionUntil|signAndSendTransaction/);
});

test('shared compact paths select every consumer while docs stay scoped', async () => {
    const source = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const mapping = source.slice(source.indexOf('name: Map changed paths to CI jobs'));
    const start = mapping.indexOf('case "${path}" in');
    const end = mapping.indexOf('esac', start);
    assert.ok(start >= 0 && end > start);
    const shell = `web=false; bridge=false; contracts=false; protocol=false; docs=false
set_all() { web=true; bridge=true; contracts=true; protocol=true; docs=true; }
${mapping.slice(start, end + 4)}
printf '%s %s %s %s %s' "$web" "$bridge" "$contracts" "$protocol" "$docs"`;
    for (const [path, expected] of [
        ['protocol/paid-media-livepeer-v1/compact-upload.ts', 'true true true true false'],
        ['protocol/paid-media-livepeer-v1/compact-upload-vectors.json', 'true true true true false'],
        // V2 media descriptors (OD19, M2-G1): no contract reads them, so the contract jobs stay off.
        ['protocol/paid-media-v1/stream-profile.json', 'true true false true false'],
        ['scripts/check-paid-media-v1.mjs', 'true true false true false'],
        ['scripts/check-paid-media-v1.test.mjs', 'true true false true false'],
        ['protocol/paid-media-v1-extra/x.json', 'true true true true true'],
        ['docs/testing.md', 'false false false false true'],
        ['.claude/rules/web.md', 'false false false false false'],
        ['AGENTS.md', 'false false false false false'],
        ['.github/workflows/ci.yml', 'true true true true true'],
        ['read-model/schema.sql', 'true true true true true'],
    ]) {
        assert.equal(execFileSync('bash', ['-euo', 'pipefail', '-c', shell], {
            env: { ...process.env, path }, encoding: 'utf8',
        }), expected, path);
    }
});

test('the Protocol job checks both media descriptor directories', async () => {
    const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const protocol = ci.slice(ci.indexOf('\n  protocol:\n'), ci.indexOf('\n  docs:\n'));
    assert.match(protocol, /if: needs\.detect-changes\.outputs\.protocol == 'true'/);
    // V1 stays frozen and checked; the V2 descriptor checker and its own tests run beside it.
    assert.deepEqual([...protocol.matchAll(/\n      - run: (.+)/g)].map((match) => match[1]), [
        'node scripts/check-paid-media-livepeer-v1.mjs',
        'node scripts/check-paid-media-v1.mjs',
        'node --test scripts/check-paid-media-v1.test.mjs',
        'node scripts/check-youtick-market-v2.mjs',
    ]);
});

test('web CI builds without the retired wallet and Livepeer checks', async () => {
    const source = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const web = source.slice(source.indexOf('  web:'), source.indexOf('  livepeer-bridge:'));

    assert.doesNotMatch(web, /test:wallet-provenance|test:livepeer-canary|test:multi-creator-upload-canary/);
    assert.match(web, /npm run lint/);
    assert.match(web, /npm test -- --run/);
    assert.match(web, /npm run build/);
});

test('Preview operator mutations follow only the sponsored canary gate', async () => {
    const source = await readFile(
        new URL('../.github/workflows/deploy-preview.yml', import.meta.url),
        'utf8',
    );

    assert.match(
        source,
        /PREVIEW_LIVEPEER_OPERATOR_MUTATIONS_ENABLED: \$\{\{ vars\.PREVIEW_SPONSORED_UPLOAD_CANARY_ENABLED == 'true' && 'true' \|\| 'false' \}\}/,
    );
    assert.match(source, /PRODUCTION_LIVEPEER_OPERATOR_MUTATIONS_ENABLED: "false"/);
});

test('required CI Gate waits for the reusable CodeQL workflow', async () => {
    const [ci, codeql] = await Promise.all([
        readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'),
        readFile(new URL('../.github/workflows/codeql.yml', import.meta.url), 'utf8'),
    ]);
    const codeqlJob = ci.slice(ci.indexOf('  codeql:'), ci.indexOf('  ci-gate:'));
    const ciGate = ci.slice(ci.indexOf('  ci-gate:'));

    assert.match(codeqlJob, /uses: \.\/\.github\/workflows\/codeql\.yml/);
    assert.match(codeqlJob, /security-events: write/);
    assert.match(ciGate, /\n      - codeql\n/);
    assert.match(ciGate, /scripts\/apply-market-read-model-d1\.test\.mjs/);
    assert.match(ciGate, /scripts\/fastnear-dev\.test\.mjs/);
    assert.match(ciGate, /scripts\/fetch-neardata-market-block\.test\.mjs/);
    assert.match(ciGate, /scripts\/rebuild-market-read-model\.test\.mjs/);
    assert.match(ciGate, /scripts\/market-read-api\.test\.mjs/);
    assert.match(codeql, /\n  workflow_call:\n/);
    assert.doesNotMatch(codeql, /\n  pull_request:\n|\n  push:\n/);
    assert.match(codeql, /\n  schedule:\n/);
});

test('pull request CI skips drafts, CodeQL and unchanged dependency audits, while main runs all', async () => {
    const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const job = (name, next) => ci.slice(ci.indexOf(`  ${name}:`), ci.indexOf(`  ${next}:`));

    assert.match(ci, /\n  pull_request:\n    types: \[opened, synchronize, reopened, ready_for_review\]\n/);
    assert.match(job('detect-changes', 'web'), /if: github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft/);
    assert.match(job('ci-gate', 'never'), /if: always\(\) && \(github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft\)/);
    assert.match(job('codeql', 'ci-gate'), /if: github\.event_name != 'pull_request'/);
    assert.match(job('dependency-audit', 'rust-wasm-audit'), /if: needs\.detect-changes\.outputs\.npm_deps == 'true'/);
    assert.match(job('rust-wasm-audit', 'detect-changes'), /if: needs\.detect-changes\.outputs\.rust_deps == 'true'/);

    const mapping = ci.slice(ci.indexOf('name: Map changed paths to CI jobs'));
    const start = mapping.indexOf('case "${path}" in', mapping.indexOf('esac'));
    const end = mapping.indexOf('esac', start);
    const force = mapping.slice(mapping.indexOf('if [[ "${GITHUB_EVENT_NAME}"'), mapping.indexOf('fi', mapping.indexOf('if [[ "${GITHUB_EVENT_NAME}"')) + 2);
    const shell = `npm_deps=false; rust_deps=false
${mapping.slice(start, end + 4)}
${force}
printf '%s %s' "$npm_deps" "$rust_deps"`;
    for (const [path, event, expected] of [
        ['apps/web/package-lock.json', 'pull_request', 'true false'],
        ['contracts/market-v2/Cargo.lock', 'pull_request', 'false true'],
        ['apps/web/components/Foo.tsx', 'pull_request', 'false false'],
        ['apps/web/components/Foo.tsx', 'push', 'true true'],
    ]) {
        assert.equal(execFileSync('bash', ['-euo', 'pipefail', '-c', shell], {
            env: { ...process.env, path, GITHUB_EVENT_NAME: event }, encoding: 'utf8',
        }), expected, `${event} ${path}`);
    }
});

test('only the contract tests job reuses a cached target directory', async () => {
    const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const contracts = ci.slice(ci.indexOf('  contracts:'), ci.indexOf('  market-runtime-artifact:'));
    const cacheStep = contracts.slice(contracts.indexOf('- name: Cache contract test builds'));

    assert.match(cacheStep, /^- name: Cache contract test builds\n        if: matrix\.task == 'tests'\n/);
    assert.equal((contracts.match(/contracts\/\*\/target\n/g) ?? []).length, 1);
});

test('testnet read model binding stays dark with only the finality probe cron', async () => {
    const source = await readFile(new URL('../read-model/wrangler.toml', import.meta.url), 'utf8');

    assert.match(source, /name = "youtick-market-read-model-testnet"/);
    assert.match(source, /compatibility_flags = \["nodejs_compat"\]/);
    assert.match(source, /workers_dev = false/);
    assert.match(source, /preview_urls = false/);
    assert.match(source, /\[triggers\]\ncrons = \["\* \* \* \* \*"\]/);
    assert.match(source, /\[observability\]\nenabled = true\nhead_sampling_rate = 1/);
    assert.match(source, /READ_MODEL_ENABLED = "false"/);
    assert.match(source, /READ_MODEL_INGESTION_ENABLED = "false"/);
    assert.match(source, /READ_MODEL_BACKFILL_ENABLED = "false"/);
    assert.match(source, /READ_MODEL_BACKFILL_CONTINUE_ENABLED = "false"/);
    assert.match(source, /binding = "MARKET_READ_MODEL"/);
    assert.match(source, /database_name = "youtick-market-read-model-v1-testnet"/);
    assert.match(source, /database_id = "50b1e14f-2b06-444b-98cf-b828f11277ef"/);
    assert.match(source, /migrations_dir = "d1"/);
    assert.doesNotMatch(source, /\bqueues\b|READ_MODEL_NEAR_RPC_URL/);
});

test('the retired V1 Preview reader keeps its original binding with every access path disabled', async () => {
    const [config, deploy, promote] = await Promise.all([
        readFile(new URL('../read-model/wrangler.preview.toml', import.meta.url), 'utf8'),
        readFile(new URL('../.github/workflows/deploy-preview.yml', import.meta.url), 'utf8'),
        readFile(new URL('../.github/workflows/promote-production.yml', import.meta.url), 'utf8'),
    ]);

    assert.match(config, /name = "youtick-market-read-model-preview"/);
    assert.match(config, /workers_dev = false/);
    assert.match(config, /preview_urls = false/);
    assert.match(config, /routes = \[\{ pattern = "read-preview\.youtick\.net", custom_domain = true \}\]/);
    assert.match(config, /READ_MODEL_ENABLED = "false"/);
    assert.match(config, /READ_MODEL_INGESTION_ENABLED = "false"/);
    assert.match(config, /READ_MODEL_BACKFILL_ENABLED = "false"/);
    assert.match(config, /READ_MODEL_BACKFILL_CONTINUE_ENABLED = "false"/);
    assert.match(config, /READ_MODEL_WEB_ORIGIN = "https:\/\/preview\.youtick\.net"/);
    assert.match(config, /database_id = "50b1e14f-2b06-444b-98cf-b828f11277ef"/);
    assert.doesNotMatch(config, /\[triggers\]|\bqueues\b|READ_MODEL_NEAR_RPC_URL/);
    const retire = await readFile(new URL('../.github/workflows/retire-v1-reader.yml', import.meta.url), 'utf8');
    assert.match(retire, /if: github.ref == 'refs\/heads\/main'/);
    assert.match(retire, /inputs.confirmation == 'RETIRE_V1_PREVIEW_CATALOG'/);
    assert.match(retire, /required_reviewers/);
    assert.match(retire, /head_sha=\$GITHUB_SHA&status=success/);
    assert.match(retire, /read_model_disabled/);
    assert.deepEqual([...retire.matchAll(/secrets\.(\w+)/g)].map(m => m[1]), ['CLOUDFLARE_API_TOKEN']);
    assert.match(retire, /environment:\n      name: Preview/);
    assert.match(retire, /--config read-model\/wrangler.preview.toml/);
    assert.doesNotMatch(retire, /\b(?:push|pull_request|schedule):|wrangler deploy|\bd1 (execute|migrations)|V2_MEDIA_/);
    for (const workflow of [deploy, promote]) {
        assert.match(workflow, /PREVIEW_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL: \$\{\{ vars\.PREVIEW_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL \}\}/);
        assert.match(workflow, /PREVIEW_NEXT_PUBLIC_MARKET_READ_MODEL_URL: \$\{\{ vars\.PREVIEW_NEXT_PUBLIC_MARKET_READ_MODEL_URL \}\}/);
        assert.match(workflow, /PRODUCTION_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL: "false"/);
    }
});

test('testnet Livepeer Queue binding stays closed with the pilot policy', async () => {
    const source = await readFile(new URL('../workers/livepeer-bridge/wrangler.toml', import.meta.url), 'utf8');

    assert.match(source, /LIVEPEER_WEBHOOK_QUEUE_ENABLED = "false"/);
    assert.match(source, /\[\[queues\.producers\]\]\nbinding = "LIVEPEER_EVENTS"\nqueue = "youtick-livepeer-events-testnet"/);
    assert.match(source, /\[\[queues\.consumers\]\]\nqueue = "youtick-livepeer-events-testnet"/);
    assert.match(source, /max_batch_size = 10/);
    assert.match(source, /max_batch_timeout = 5/);
    assert.match(source, /max_retries = 3/);
    assert.match(source, /max_concurrency = 1/);
    assert.match(source, /dead_letter_queue = "youtick-livepeer-events-dlq-testnet"/);
    assert.equal((source.match(/\[\[queues\.producers\]\]/g) ?? []).length, 1);
    assert.equal((source.match(/\[\[queues\.consumers\]\]/g) ?? []).length, 1);
});

test('Preview operator outbox status workflow is protected and GET-only', async () => {
    const source = await readFile(
        new URL('../.github/workflows/operator-outbox-status.yml', import.meta.url),
        'utf8',
    );

    assert.match(source, /\n  workflow_dispatch:\n/);
    assert.match(source, /\npermissions: \{\}\n/);
    assert.match(source, /if: github\.ref == 'refs\/heads\/main'/);
    assert.match(source, /name: Preview/);
    assert.match(source, /\$\{\{ secrets\.PREVIEW_LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN \}\}/);
    assert.match(source, /\$\{#OPERATOR_TOKEN\}/);
    assert.match(source, /--request GET/);
    assert.match(source, /\/v1\/operations\/operator-outbox-status/);
    assert.match(source, /youtick\.livepeer-operator-outbox-status\.v1/);
    assert.match(source, /GITHUB_STEP_SUMMARY/);
    assert.doesNotMatch(source, /^\s+-?\s*uses:/m);
    assert.doesNotMatch(source, /--request POST|operator-outbox-archive-scan|wrangler|gh api/);
    assert.doesNotMatch(source, /set -x|echo .*OPERATOR_TOKEN|printenv/);
    assert.doesNotMatch(source, /\\\$\{/);
});

test('Preview operator archive scan workflow is exact-one and single-POST', async () => {
    const source = await readFile(
        new URL('../.github/workflows/operator-outbox-archive-scan.yml', import.meta.url),
        'utf8',
    );

    assert.match(source, /\n  workflow_dispatch:\n/);
    assert.match(source, /\npermissions: \{\}\n/);
    assert.match(source, /if: github\.ref == 'refs\/heads\/main'/);
    assert.match(source, /name: Preview/);
    assert.match(source, /\$\{\{ secrets\.PREVIEW_LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN \}\}/);
    assert.match(source, /\/v1\/operations\/operator-outbox-status/);
    assert.match(source, /\/v1\/operations\/operator-outbox-archive-scan/);
    assert.match(source, /\.totalRecords == 1/);
    assert.match(source, /\.invalidRecords == 0/);
    assert.match(source, /\.confirmedRecords == 1/);
    assert.match(source, /\.pendingRecords == 1/);
    assert.match(source, /\.retryRecords == 0/);
    assert.match(source, /\.committedRecords == 0/);
    assert.match(source, /\.uncommittedRecords == 1/);
    assert.match(source, /\.eligibleRecords == 1/);
    assert.match(source, /\.scanActive == false/);
    assert.match(source, /operator_outbox_archive_scan_http_\$\{scan_http\}/);
    assert.match(source, /"youtick\.livepeer-operator-outbox-archive-scan-start\.v1"/);
    assert.equal((source.match(/--request GET/g) ?? []).length, 1);
    assert.equal((source.match(/--request POST/g) ?? []).length, 1);
    assert.equal((source.match(/^\s+curl \\/gm) ?? []).length, 2);
    assert.equal((source.match(/--retry 0/g) ?? []).length, 2);
    assert.doesNotMatch(source, /^\s+-?\s*uses:/m);
    assert.doesNotMatch(source, /--request (?:PUT|PATCH|DELETE)|--data|--form|--upload-file/);
    assert.doesNotMatch(source, /wrangler|gh api|set -x|echo .*OPERATOR_TOKEN|printenv/);
    assert.doesNotMatch(source, /\b(?:for|while)\b/);
    assert.doesNotMatch(source, /\\\$\{/);
});


test('public testnet builds a reviewed isolated artifact before its protected deploy', async () => {
    const source = await readFile(new URL('../.github/workflows/deploy-public-testnet.yml', import.meta.url), 'utf8');
    const prepare = source.slice(source.indexOf('  prepare:'), source.indexOf('  deploy:'));
    const deploy = source.slice(source.indexOf('  deploy:'));
    assert.match(source, /workflow_dispatch:/);
    assert.doesNotMatch(source, /workflow_run:|pull_request_target:/);
    assert.match(source, /default: closed/);
    assert.match(source, /cancel-in-progress: false/);
    assert.match(prepare, /github.ref == 'refs\/heads\/main'/);
    assert.match(prepare, /\.head_sha == \$sha/);
    assert.match(prepare, /\.event == "push"/);
    assert.match(prepare, /\.conclusion == "success"/);
    assert.match(prepare, /compare\/\$\{REQUESTED_SHA\}\.\.\.main/);
    assert.match(prepare, /--environment public-testnet/);
    assert.match(prepare, /--mode "\$RELEASE_MODE"/);
    assert.match(prepare, /npm sbom --omit=dev --sbom-format=spdx/);
    assert.match(prepare, /sbom-path:/);
    assert.doesNotMatch(prepare, /secrets\./);
    assert.match(deploy, /vars.DEPLOY_PUBLIC_TESTNET_ENABLED == 'true'/);
    assert.match(deploy, /name: public-testnet/);
    assert.match(deploy, /required_reviewers/);
    assert.match(deploy, /gh attestation verify/);
    assert.match(deploy, /attestations: read/);
    assert.doesNotMatch(deploy, /attestations: write|id-token: write/);
    assert.match(deploy, /--signer-workflow/);
    assert.match(deploy, /reviewed_mode_mismatch/);
    assert.match(deploy, /cloudflare-release.mjs deploy public-testnet/);
    assert.doesNotMatch(deploy, /secrets\.(PREVIEW_|PRODUCTION_)|near .*call|d1 execute|workflow run/);
});


test('public Market code update is manual, exact-target and isolated from Preview', async () => {
    const workflow = await readFile(new URL('../.github/workflows/public-testnet-market-code-update.yml', import.meta.url), 'utf8');
    assert.match(workflow, /workflow_dispatch:/);
    assert.doesNotMatch(workflow, /workflow_run:|pull_request_target:|workflow_call:/);
    assert.match(workflow, /group: public-testnet-video/);
    assert.match(workflow, /name: public-testnet/);
    assert.match(workflow, /github.run_attempt == 1/);
    assert.match(workflow, /UPDATE_EXISTING_PUBLIC_TESTNET_MARKET_CODE/);
    assert.match(workflow, /--arg name "public-testnet-market-contract-\$\{REQUESTED_SHA\}"/);
    assert.match(workflow, /--target public-testnet/);
    assert.match(workflow, /PUBLIC_TESTNET_MARKET_DEPLOY_PRIVATE_KEY/);
    assert.match(workflow, /secrets.PUBLIC_TESTNET_NEAR_RPC_URL/);
    assert.match(workflow, /EXPECTED_POLICY_SHA256/);
    assert.match(workflow, /required_reviewers/);
    assert.match(workflow, /deployment_branch_policy.protected_branches/);
    assert.match(workflow, /--source-digest/);
    assert.match(workflow, /\.head_sha == \$sha/);
    assert.match(workflow, /\.event == "push"/);
    assert.match(workflow, /\.stage == "DISABLED"/);
    assert.match(workflow, /\.playbackReady == false/);
    assert.match(workflow, /\.webhookQueueReady == false/);
    assert.match(workflow, /\.operatorMutationEnabled == false/);
    assert.doesNotMatch(workflow, /PREVIEW_|PRODUCTION_|PARENT_PRIVATE_KEY|SPONSOR_RELAYER_PRIVATE_KEY|QUOTE_PRIVATE_KEY|bootstrap-public-testnet|new_public_testnet/);
    assert.equal((workflow.match(/market-code-update.mjs deploy /g) ?? []).length, 1);
    const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    assert.match(ci, /artifact --target public-testnet/);
    assert.match(ci, /verify-artifact --target public-testnet/);
    assert.match(ci, /name: public-testnet-market-contract-\$\{\{ github.sha \}\}/);
    assert.match(ci, /subject-checksums: .*public-testnet-market-runtime\/SHA256SUMS/);
    assert.match(ci, /name: market-contract-\$\{\{ github.sha \}\}/);
});

test('public-testnet pilot alerts are scheduled, closed by default, least-privilege and read-only', async () => {
    const workflow = await readFile(new URL('../.github/workflows/pilot-alerts.yml', import.meta.url), 'utf8');
    const script = await readFile(new URL('./pilot-alerts.mjs', import.meta.url), 'utf8');

    assert.match(workflow, /\n  schedule:\n    - cron: "\*\/5 \* \* \* \*"\n  workflow_dispatch:\n/);
    assert.match(workflow, /\npermissions: \{\}\n/);
    assert.match(workflow, /if: github\.ref == 'refs\/heads\/main' && vars\.PILOT_ALERTS_ENABLED == 'true'/);
    assert.match(workflow, /name: public-testnet/);
    assert.match(workflow, /    permissions:\n      contents: read\n/);
    assert.match(workflow, /uses: actions\/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6\n        with:\n          persist-credentials: false/);
    assert.deepEqual([...workflow.matchAll(/secrets\.([A-Z_]+)/g)].map(([, name]) => name).sort(), [
        'OPS_ALERT_CHAT_WEBHOOK_URL', 'PUBLIC_TESTNET_CLOUDFLARE_ACCOUNT_ID', 'PUBLIC_TESTNET_CLOUDFLARE_MONITOR_TOKEN',
    ]);
    assert.equal((workflow.match(/^\s+-?\s*uses:/gm) ?? []).length, 1);
    assert.doesNotMatch(workflow, /CLOUDFLARE_API_TOKEN|wrangler|gh api|set -x|printenv|echo .*(TOKEN|WEBHOOK)/);

    // The evaluator reads Cloudflare and writes only to the Chat channel.
    assert.deepEqual([...new Set(script.match(/https:\/\/[a-z0-9.-]+/g))], ['https://api.cloudflare.com']);
    assert.ok(script.includes(String.raw`/^https:\/\/chat\.googleapis\.com\/v1\/spaces\/[A-Za-z0-9_-]+\/messages\?[^\s#]+$/`));
    assert.deepEqual([...script.matchAll(/`\/accounts\/\$\{context\.accountId\}([^`?]*)/g)].map(([, path]) => path).sort(), [
        '/queues', '/workers/observability/telemetry/query',
    ]);
    assert.doesNotMatch(script, /query: '\s*mutation|method: '(PUT|PATCH|DELETE)'/);
    assert.match(script, /query: 'query DlqBacklog\(/);
    assert.equal((script.match(/method: 'POST'/g) ?? []).length, 3);
});

/** The steps of a workflow job as `{ name, text }`, split on the six-space step indentation. */
function workflowSteps(source) {
    return source.split(/\n(?=      - )/).slice(1).map((text) => ({ name: /^      - (?:name: (.+)|uses: (\S+))/.exec(text)?.slice(1).find(Boolean), text }));
}

test('V2 testnet Bridge is Stream-only (OD19): V2_STREAM_* secrets, no Studio trio, the Stream flag bound into the attested packet', async () => {
    const bridge = await readFile(new URL('../.github/workflows/deploy-v2-testnet-bridge.yml', import.meta.url), 'utf8');
    const steps = workflowSteps(bridge);
    const deploy = steps.find((entry) => entry.name === 'Preflight keys on chain, deploy the Bridge and smoke it').text;
    // Every secret the release can deploy is mapped from its V2_ name, and nothing else is.
    const mapped = [...deploy.matchAll(/\n          ([A-Z0-9_]+): \$\{\{ secrets\.([A-Z0-9_]+) \}\}/g)].map((match) => [match[1], match[2]]);
    const workerSecrets = mapped.filter(([name]) => !name.startsWith('CLOUDFLARE_'));
    assert.deepEqual(workerSecrets.map(([name]) => name).sort(), [...BASE_SECRETS, ...STREAM_SECRETS, ...OPTIONAL_STREAM_SECRETS].sort());
    for (const name of [...STREAM_SECRETS, ...OPTIONAL_STREAM_SECRETS]) {
        assert.deepEqual(workerSecrets.find(([env]) => env === name), [name, `V2_${name}`], name);
    }
    // The Studio trio is gone from the V2 Bridge workflow entirely; V1 workflows keep their own names.
    for (const name of RETIRED_SECRETS) {
        assert.doesNotMatch(bridge, new RegExp(`\\b${name}\\b`), name);
        assert.doesNotMatch(bridge, new RegExp(`V2_${name}`), name);
    }
    // The per-release Stream flag is a reviewed choice input, checked, attested in the manifest and passed to every step that needs it.
    const input = /\n      stream_enabled:\n        description: .+\n        type: choice\n        default: '(\w+)'\n        options: \[([^\]]+)\]\n/.exec(bridge);
    assert.equal(input?.[1], 'false');
    assert.deepEqual(input[2].split(', '), ["'false'", "'true'"]);
    assert.match(bridge, /\[\[ "\$STREAM_ENABLED" =~ \^\(true\|false\)\$ \]\]/);
    assert.equal((bridge.match(/MEDIA_PROVIDER_STREAM_ENABLED: \$\{\{ inputs\.stream_enabled \}\}/g) ?? []).length, 3);
    assert.match(deploy, /\n          MEDIA_PROVIDER_STREAM_ENABLED: \$\{\{ inputs\.stream_enabled \}\}\n/);
    // The prepare job (no environment) never sees a Stream secret.
    const prepare = bridge.slice(bridge.indexOf('\n  prepare:\n'), bridge.indexOf('\n  deploy:\n'));
    assert.ok(prepare.length > 0);
    assert.doesNotMatch(prepare, /V2_STREAM_|secrets\.V2_/);
    // The secret-preflight override is a reviewed choice input, checked, attested in the manifest and
    // re-checked at deploy; never a repository variable or a secret.
    const preflightInput = /\n      stream_webhook_secret_preflight:\n        description: .*M0-P4.*\n        type: choice\n        default: (\w+)\n        options: \[([^\]]+)\]\n/.exec(bridge);
    assert.equal(preflightInput?.[1], 'compare');
    assert.deepEqual(preflightInput[2].split(', '), ['compare', 'skip']);
    assert.match(bridge, /\[\[ "\$SECRET_PREFLIGHT" =~ \^\(compare\|skip\)\$ \]\]/);
    assert.match(bridge, /stream_enabled:\$stream, stream_webhook_secret_preflight:\$preflight, ci_run_id:\$run\}/);
    assert.match(bridge, /\.stream_enabled == \$stream and \.stream_webhook_secret_preflight == \$preflight' manifest\.json/);
    assert.match(deploy, /\n          STREAM_WEBHOOK_SECRET_PREFLIGHT: \$\{\{ inputs\.stream_webhook_secret_preflight \}\}\n/);
    assert.doesNotMatch(bridge, /V2_STREAM_WEBHOOK_SECRET_PREFLIGHT/);
    const summary = steps.find((entry) => entry.name === 'Summarize the exact packet for environment approval').text;
    assert.ok(summary.includes('vars: bridgeVars({ streamEnabled })'));
    assert.doesNotMatch(summary, /FIXED_VARS/);
});

test('V2 testnet media account (M1.5): the Bridge and the read model use V2_MEDIA_CLOUDFLARE_*, nothing else does', async () => {
    const [bridge, workers] = await Promise.all([
        readFile(new URL('../.github/workflows/deploy-v2-testnet-bridge.yml', import.meta.url), 'utf8'),
        readFile(new URL('../.github/workflows/deploy-v2-testnet.yml', import.meta.url), 'utf8'),
    ]);
    // The Bridge deploys only with the media pair, in its deploy step. It is no longer in the youtick.net
    // zone and cannot affect the root origin, so the Bridge workflow does not fingerprint it.
    const bridgeSteps = workflowSteps(bridge);
    assert.deepEqual(bridgeSteps.filter((entry) => entry.text.includes('V2_MEDIA_')).map((entry) => entry.name),
        ['Preflight keys on chain, deploy the Bridge and smoke it']);
    const bridgeDeploy = bridgeSteps.find((entry) => entry.name === 'Preflight keys on chain, deploy the Bridge and smoke it').text;
    assert.match(bridgeDeploy, /\n          CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.V2_MEDIA_CLOUDFLARE_ACCOUNT_ID \}\}\n/);
    assert.match(bridgeDeploy, /\n          CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.V2_MEDIA_CLOUDFLARE_API_TOKEN \}\}\n/);
    // The operator key set the preflight accepts is a reviewed input, bound into the attested manifest.
    const keySetInput = /\n      operator_key_set:\n        description: .+\n        type: choice\n        default: (\S+)\n        options: \[([^\]]+)\]\n/.exec(bridge);
    assert.equal(keySetInput?.[1], DEFAULT_OPERATOR_KEY_SET);
    assert.deepEqual(keySetInput[2].split(', '), [...OPERATOR_KEY_SETS]);
    assert.match(bridgeDeploy, /\n          OPERATOR_KEY_SET: \$\{\{ inputs\.operator_key_set \}\}\n/);
    assert.match(bridge, /operator_key_set:\$keyset, stream_enabled:\$stream, stream_webhook_secret_preflight:\$preflight, ci_run_id:\$run\}/);
    assert.match(bridge, /\.operator_key_set == \$keyset and \.stream_enabled == \$stream and /);
    assert.doesNotMatch(bridge, /V2_CLOUDFLARE_/);
    assert.doesNotMatch(bridge, /release-smoke\.mjs/);
    assert.match(bridge, /READ_MODEL_D1_ID: \$\{\{ vars\.V2_READ_MODEL_D1_ID \}\}/);
    // environment.url comes from the prepare job, which derives it with bridgeHost(): no literal host.
    assert.match(bridge, /\n    environment:\n      name: v2-testnet\n      url: \$\{\{ needs\.prepare\.outputs\.health_url \}\}\n/);
    assert.match(bridge, /\n      health_url: \$\{\{ steps\.summary\.outputs\.health_url \}\}\n/);
    const summary = bridgeSteps.find((entry) => entry.name === 'Summarize the exact packet for environment approval').text;
    assert.match(summary, /\n        id: summary\n/);
    assert.ok(summary.includes('appendFileSync(process.env.GITHUB_OUTPUT, `health_url=https://${bridgeHost()}/__health\\n`);'));
    assert.doesNotMatch(bridge, /[a-z0-9>-]\.workers\.dev/);
    // The committed subdomain is either the exact sentinel or a valid one that bridgeHost() resolves.
    if (MEDIA_ACCOUNT.workersSubdomain === '<register-on-the-media-account>') {
        assert.throws(() => bridgeHost(), /media_account_unconfigured/);
    } else {
        assert.equal(bridgeHost(), `${BRIDGE.worker}.${MEDIA_ACCOUNT.workersSubdomain}.workers.dev`);
    }

    // The Workers workflow: only the read-model D1 step and the release step see the media pair.
    const steps = workflowSteps(workers);
    assert.deepEqual(steps.filter((step) => step.text.includes('V2_MEDIA_')).map((step) => step.name), [
        'Apply the V2 read-model D1 migrations', 'Preflight keys on chain, deploy the three Workers and smoke them',
    ]);
    const step = (name) => steps.find((entry) => entry.name === name).text;
    const readModelD1 = step('Apply the V2 read-model D1 migrations');
    assert.match(readModelD1, /CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.V2_MEDIA_CLOUDFLARE_ACCOUNT_ID \}\}/);
    assert.match(readModelD1, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.V2_MEDIA_CLOUDFLARE_API_TOKEN \}\}/);
    assert.doesNotMatch(readModelD1, /V2_CLOUDFLARE_/);
    const payments = step('Apply the V2 payments D1 migrations (refund request inbox, card orders)');
    assert.match(payments, /CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.V2_CLOUDFLARE_ACCOUNT_ID \}\}/);
    assert.doesNotMatch(payments, /V2_MEDIA_/);
    const release = step('Preflight keys on chain, deploy the three Workers and smoke them');
    assert.match(release, /\n          CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.V2_CLOUDFLARE_ACCOUNT_ID \}\}/);
    assert.match(release, /\n          CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.V2_CLOUDFLARE_API_TOKEN \}\}/);
    assert.match(release, /\n          MEDIA_CLOUDFLARE_ACCOUNT_ID: \$\{\{ secrets\.V2_MEDIA_CLOUDFLARE_ACCOUNT_ID \}\}/);
    assert.match(release, /\n          MEDIA_CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.V2_MEDIA_CLOUDFLARE_API_TOKEN \}\}/);
    // The relayer's custom domain stays the environment URL, and the root origin is still fingerprinted around the deploy.
    assert.match(workers, /\n      url: https:\/\/relayer-v2-testnet\.youtick\.net\n/);
    assert.deepEqual(steps.filter((entry) => /release-smoke\.mjs/.test(entry.text)).map((entry) => entry.name),
        ['Fingerprint unrelated root origin', 'Verify unrelated root origin']);
});

test('production promote proves the root unchanged unless the promoted web serves it', async () => {
    const source = await readFile(new URL('../.github/workflows/promote-production.yml', import.meta.url), 'utf8');
    const before = source.indexOf('node scripts/release-smoke.mjs fingerprint https://youtick.net > "${RUNNER_TEMP}/root-before.json"');
    const deploy = source.indexOf('node scripts/cloudflare-release.mjs deploy production');
    const after = source.indexOf('node scripts/release-smoke.mjs fingerprint https://youtick.net > "${RUNNER_TEMP}/root-after.json"');
    assert.ok(before > 0 && before < deploy && deploy < after);
    const proof = source.slice(after);
    // The receipt decides: a missing or malformed rootHosts field fails the step instead of skipping the comparison.
    assert.match(proof, /root_attached="\$\(jq -r '\.rootHosts\.attached \| if type == "array" then index\("youtick\.net"\) != null else error\("rootHosts missing"\) end' \\\n\s+"\$\{RUNNER_TEMP\}\/production-deployment\.json"\)"/);
    assert.match(proof, /case "\$\{root_attached\}" in\n\s+false\)\n\s+node scripts\/release-smoke\.mjs compare \\\n\s+"\$\{RUNNER_TEMP\}\/root-before\.json" \\\n\s+"\$\{RUNNER_TEMP\}\/root-after\.json"\n\s+;;\n\s+true\)\n[^\n]+\n\s+;;\n\s+\*\)\n\s+exit 1\n\s+;;\n\s+esac/);
    assert.doesNotMatch(source, /stayed unchanged/);
});

test('legacy diagnosis reports only whitelisted labels and reads only a verified watch ticket', async () => {
    const { inspectException } = await import('./legacy-studio/inspect.mjs');
    const ticketId = 'a'.repeat(64);
    const idempotencyKey = ticketId + ':mark-watched';
    const record = { schema: 'youtick.livepeer-operator-outbox.v1', idempotencyKey, method: 'mark_watched',
        state: 'BROADCAST', createdAtMs: 1, payloadSha256: 'digest', signedTxBase64: 'private' };
    const stored = new Map([['confirmed', {}], ['outbox:' + idempotencyKey, record]]);
    let reads = 0;
    const probe = status => inspectException(stored, key => key === 'confirmed', async input => {
        assert.deepEqual(input, { ticketId, idempotencyKey, payloadSha256: 'digest' });
    }, async id => { reads++; assert.equal(id, ticketId); return status; });
    assert.deepEqual(await probe('watched_in_escrow'), { kind: 'mark_watched', state: 'BROADCAST', ticket: 'watched_in_escrow' });
    assert.equal((await probe('private')).ticket, 'unverified');
    record.payloadSha256 = 'mismatch';
    assert.deepEqual(await probe(), { kind: 'malformed' });
    record.method = 'release_expired';
    assert.deepEqual(await probe(), { kind: 'release_expired', state: 'BROADCAST' });
    record.method = 'private';
    assert.deepEqual(await probe(), { kind: 'unknown', state: 'BROADCAST' });
    record.state = 'private';
    assert.deepEqual(await probe(), { kind: 'malformed' });
    stored.set('other', {});
    assert.deepEqual(await probe(), { kind: 'multiple' });
    stored.clear();
    assert.deepEqual(await probe(), { kind: 'none' });
    assert.equal(reads, 2);
});

test('retirement preserves the one refunded watch and refuses any other unresolved work', async () => {
    const { verifyRetirement } = await import('./legacy-studio/inspect.mjs');
    const report = { totalRecords: 5, confirmedRecords: 4, invalidRecords: 1, scanActive: false,
        kind: 'mark_watched', state: 'BROADCAST', ticket: 'refunded' };
    const admission = { schema: 'youtick.livepeer-admission-status.v1', status: 'OPEN', reservations: {} };
    verifyRetirement(report, admission);
    for (const changes of [{ totalRecords: 6 }, { confirmedRecords: 3 }, { invalidRecords: 2 }, { scanActive: true },
        { kind: 'release_expired' }, { state: 'SIGNED' }, { ticket: 'purchased' }, { ticket: 'unverified' }]) {
        assert.throws(() => verifyRetirement({ ...report, ...changes }, admission));
    }
    for (const reservations of [{ active: {} }, null, [], undefined]) {
        assert.throws(() => verifyRetirement(report, { ...admission, reservations }));
    }
});

test('retirement waits for the operator object version only while the original counters are intact', async () => {
    const { matchingInspection } = await import('./legacy-studio/inspect.mjs');
    const status = { schema: 'youtick.livepeer-operator-outbox-status.v1',
        totalRecords: 5, confirmedRecords: 4, invalidRecords: 1, scanActive: false };
    const target = { ...status, inspection: { version: 'target' } };
    const responses = [status, { ...status, inspection: { version: 'old' } }, target];
    let waits = 0;
    const pause = async () => { waits++; };
    assert.equal(await matchingInspection('target', () => responses.shift(), pause), target);
    assert.equal(waits, 2);
    for (const change of [{ scanActive: true }, { totalRecords: 6 }, { confirmedRecords: 2 },
        { invalidRecords: 0 }, { schema: 'other' }]) {
        await assert.rejects(matchingInspection('target', () => ({ ...status, ...change }), pause), /inspection_snapshot_changed/);
    }
    assert.equal(waits, 2);
    await assert.rejects(matchingInspection('target', () => status, pause), /inspection_version_missing/);
    await assert.rejects(matchingInspection('target', () => ({ ...status, inspection: { version: 'old' } }), pause), /inspection_version_mismatch/);
    assert.equal(waits, 2 + 2 * 7);
    let elapsed = 0;
    const afterDeferral = () => elapsed > 300_000 ? target : status;
    assert.equal(await matchingInspection('target', afterDeferral, async ms => { elapsed += ms; }), target);
    assert.equal(elapsed, 360_000);
});
