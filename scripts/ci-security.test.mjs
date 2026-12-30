import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import {
    BASE_SECRETS, BRIDGE, DEFAULT_OPERATOR_KEY_SET, OPERATOR_KEY_SETS, OPTIONAL_STREAM_SECRETS, RETIRED_SECRETS, STREAM_SECRETS, bridgeHost,
} from './v2-testnet-bridge-release.mjs';
import { MEDIA_ACCOUNT } from './v2-testnet-release.mjs';
test('every third-party GitHub Action is pinned to a full commit SHA', async () => {
    const workflows = await readdir(new URL('../.github/workflows/', import.meta.url));
    for (const workflow of workflows.filter(name => /\.ya?ml$/.test(name))) {
        const source = await readFile(new URL(`../.github/workflows/${workflow}`, import.meta.url), 'utf8');
        const uses = [...source.matchAll(/\buses:\s+([^\s#]+)@([^\s#]+)/g)];
        assert.ok(uses.length > 0, `${workflow} has no action references`);
        for (const [, action, ref] of uses) {
            assert.match(ref, /^[0-9a-f]{40}$/, `${action} in ${workflow} is not SHA-pinned`);
        }
    }
});

test('the public reproducible build has its own Docker client configuration', async () => {
    const source = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const step = source.split('      - name: Build ckd-gate reproducibly')[1].split('      - name:')[0];
    assert.ok(step.includes('DOCKER_CONFIG="${RUNNER_TEMP}/ckd-docker"'));
    assert.match(step, /export DOCKER_CONFIG[\s\S]+cargo near build reproducible-wasm/);
    assert.doesNotMatch(step, /continue-on-error|docker login|\|\| true/);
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

test('RustSec fails on warnings from both contract locks and the sandbox token', async () => {
    const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const audit = ci.slice(ci.indexOf('  rust-wasm-audit:'), ci.indexOf('  detect-changes:'));
    assert.match(audit, /cargo audit --deny warnings --file contracts\/market-v2\/tests\/mock-ft\/Cargo\.lock/);
    assert.match(audit, /cargo audit --deny warnings --json --file "contracts\/\$\{contract\}\/Cargo\.lock"/);
    assert.doesNotMatch(audit, /cargo audit .*\|\| true/);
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

test('only Market V2 and ckd-gate are built and attested for deployment', async () => {
    const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    assert.match(ci, /for contract in market-v2 ckd-gate;/);
    assert.match(ci, /Attest exact V2 runtime provenance/);
    assert.match(ci, /v2-runtime-candidate-/);
    // Routing changes to the relevant jobs does not itself build a gate artifact.
    const viewerSteps = workflowSteps(ci).filter(step => /viewer-gate/.test(step.text.replace('contracts/viewer-gate/*)', '')));
    assert.equal(viewerSteps.length, 4);
    for (const step of viewerSteps) assert.match(step.text, /if: vars\.VIEWER_GATE_EXPERIMENT == 'true'/);
    assert.match(ci.slice(ci.indexOf('  ci-gate:')), /- v2-runtime-artifact/);
    assert.doesNotMatch(ci, /contracts\/(nft-ticket|access-control)|market-runtime-artifact/);
    for (const name of ['deploy-public-testnet', 'bootstrap-public-testnet', 'public-testnet-market-code-update', 'preview-market-code-update',
        'operator-outbox-status', 'operator-outbox-archive-scan', 'retire-legacy-studio-jobs', 'retire-v1-reader', 'v2-legacy-bridge-status']) {
        await assert.rejects(readFile(new URL('../.github/workflows/' + name + '.yml', import.meta.url)), { code: 'ENOENT' });
    }
});

test('shared Stream paths select every consumer while docs stay scoped', async () => {
    const source = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const mapping = source.slice(source.indexOf('name: Map changed paths to CI jobs'));
    assert.match(mapping, /git diff --no-renames --name-only -z/);
    const start = mapping.indexOf('case "${path}" in');
    const end = mapping.indexOf('esac', start);
    assert.ok(start >= 0 && end > start);
    const shell = `web=false; bridge=false; contracts=false; protocol=false; docs=false
set_all() { web=true; bridge=true; contracts=true; protocol=true; docs=true; }
${mapping.slice(start, end + 4)}
printf '%s %s %s %s %s' "$web" "$bridge" "$contracts" "$protocol" "$docs"`;
    for (const [path, expected] of [
        // V2 media descriptors (OD19, M2-G1): no contract reads them, so the contract jobs stay off.
        ['protocol/paid-media-v1/stream-profile.json', 'true true true true false'],
        ['scripts/check-paid-media-v1.mjs', 'true true true true false'],
        ['scripts/check-paid-media-v1.test.mjs', 'true true true true false'],
        ['protocol/paid-media-v1-extra/x.json', 'true true true true true'],
        ['docs/testing.md', 'false false false false true'],
        ['.claude/rules/web.md', 'false false false false false'],
        ['AGENTS.md', 'false false false false false'],
        ['.agents/skills/youtick-stream/SKILL.md', 'false false false false false'],
        ['scripts/agent-guidance.test.mjs', 'false false false false false'],
        ['scripts/check-v2-testnet-queues.mjs', 'false false false false false'],
        ['scripts/check-v2-testnet-queues.test.mjs', 'false false false false false'],
        ['scripts/check-direct-testnet.mjs', 'false false false false false'],
        ['scripts/check-direct-testnet.test.mjs', 'false false false false false'],
        ['scripts/prepare-direct-testnet.mjs', 'false false false false false'],
        ['scripts/direct-testnet-web.mjs', 'false true true false false'],
        ['scripts/direct-testnet-web.test.mjs', 'false true true false false'],
        ['scripts/direct-testnet-databases.mjs', 'false true true false false'],
        ['scripts/direct-testnet-release.mjs', 'false true true false false'],
        ['workers/stream-bridge/scripts/direct-setup.mjs', 'false true true false false'],
        ['scripts/ci-security.test.mjs', 'false false false false false'],
        ['scripts/check-v2-testnet-queues-extra.mjs', 'true true true true true'],
        ['.github/workflows/check-v2-testnet-queues.yml', 'true true true true true'],
        ['contracts/viewer-gate/bootstrap-policy.json', 'false false true false false'],
        ['workers/relayer/recovery/install-viewer.mjs', 'false false true false false'],
        ['.github/workflows/bootstrap-viewer-testnet.yml', 'true true true true true'],
        ['.github/workflows/ci.yml', 'true true true true true'],
        ['read-model/schema.sql', 'true true true true true'],
    ]) {
        assert.equal(execFileSync('bash', ['-euo', 'pipefail', '-c', shell], {
            env: { ...process.env, path }, encoding: 'utf8',
        }), expected, path);
    }
});

test('the Protocol job checks Stream and Market V2', async () => {
    const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const protocol = ci.slice(ci.indexOf('\n  protocol:\n'), ci.indexOf('\n  docs:\n'));
    assert.match(protocol, /if: needs\.detect-changes\.outputs\.protocol == 'true'/);
    assert.deepEqual([...protocol.matchAll(/\n      - run: (.+)/g)].map((match) => match[1]), [
        'node scripts/check-paid-media-v1.mjs',
        'node --test scripts/check-paid-media-v1.test.mjs',
        'node scripts/check-youtick-market-v2.mjs',
    ]);
});

test('web CI builds without the retired wallet and Livepeer checks', async () => {
    const source = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const web = source.slice(source.indexOf('  web:'), source.indexOf('  stream-bridge:'));

    assert.doesNotMatch(web, /test:wallet-provenance|test:livepeer-canary|test:multi-creator-upload-canary/);
    assert.match(web, /npm run lint/);
    assert.match(web, /npm test -- --run/);
    assert.match(web, /npm run build/);
});

test('public site release workflows cannot enable retired media routes or receive Studio credentials', async () => {
    for (const file of ['deploy-preview.yml', 'promote-production.yml']) {
        const source = await readFile(new URL('../.github/workflows/' + file, import.meta.url), 'utf8');
        assert.doesNotMatch(source, /secrets\.(?:PREVIEW_|PRODUCTION_)?LIVEPEER_(?:API_KEY|WEBHOOK_SECRET|JWT_PRIVATE_KEY)/);
        for (const stage of ['PREVIEW', 'PRODUCTION']) {
            for (const flag of ['NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1', 'LIVEPEER_BRIDGE_ENABLED',
                'LIVEPEER_PROVIDER_MUTATIONS_ENABLED', 'LIVEPEER_OPERATOR_MUTATIONS_ENABLED']) {
                assert.ok(source.includes(stage + '_' + flag + ': "false"'), stage + '_' + flag);
            }
        }
    }
});

test('CI Gate requires parallel tooling tests and waits for the reusable CodeQL workflow', async () => {
    const [ci, codeql] = await Promise.all([
        readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'),
        readFile(new URL('../.github/workflows/codeql.yml', import.meta.url), 'utf8'),
    ]);
    const codeqlJob = ci.slice(ci.indexOf('  codeql:'), ci.indexOf('  ckd-gate-reproducible:'));
    const ciGate = ci.slice(ci.indexOf('  ci-gate:'));
    const tooling = ci.slice(ci.indexOf('\n  tooling:\n'), ci.indexOf('\n  ci-gate:\n'));

    assert.match(codeqlJob, /uses: \.\/\.github\/workflows\/codeql\.yml/);
    assert.match(codeqlJob, /security-events: write/);
    assert.match(ciGate, /\n      - codeql\n/);
    assert.match(ciGate, /\n      - tooling\n/);
    assert.doesNotMatch(tooling, /\n    needs:/);
    assert.match(tooling, /if: github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft/);
    for (const name of ['agent-guidance', 'check-v2-testnet-queues', 'check-direct-testnet', 'prepare-direct-testnet',
        'direct-testnet-databases', 'direct-testnet-web', 'ci-security', 'apply-market-read-model-d1',
        'fastnear-dev', 'fetch-neardata-market-block', 'rebuild-market-read-model', 'market-read-api']) {
        assert.ok(tooling.includes(`scripts/${name}.test.mjs`), name);
    }
    assert.match(codeql, /\n  workflow_call:\n/);
    assert.doesNotMatch(codeql, /\n  pull_request:\n|\n  push:\n/);
    assert.match(codeql, /\n  schedule:\n/);
});

test('a skipped tooling check cannot pass the gate even when optional jobs are skipped', async () => {
    const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const gate = ci.slice(ci.indexOf('\n  ci-gate:\n'));
    assert.ok(gate.includes('TOOLING: ${{ needs.tooling.result }}'));
    const script = gate.split('run: |\n')[1];
    const run = (TOOLING, RESULTS) => execFileSync('bash', ['-e', '-c', script], { env: { TOOLING, RESULTS } });
    run('success', 'success skipped');
    assert.throws(() => run('skipped', 'success skipped'));
    assert.throws(() => run('success', 'success failure'));
    assert.throws(() => run('success', 'cancelled success'));
});

test('pull request CI skips drafts, CodeQL and unchanged dependency audits, while main runs all', async () => {
    const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const job = (name, next) => ci.slice(ci.indexOf(`  ${name}:`), ci.indexOf(`  ${next}:`));

    assert.match(ci, /\n  pull_request:\n    types: \[opened, synchronize, reopened, ready_for_review\]\n/);
    assert.match(job('detect-changes', 'web'), /if: github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft/);
    assert.match(job('ci-gate', 'never'), /if: always\(\) && \(github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft\)/);
    assert.match(job('codeql', 'ckd-gate-reproducible'), /if: github\.event_name != 'pull_request'\n/);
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
        ['contracts/test-deps/chrono/lib.rs', 'pull_request', 'false true'],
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
    const contracts = ci.slice(ci.indexOf('  contracts:'), ci.indexOf('  v2-runtime-artifact:'));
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
    for (const workflow of [deploy, promote]) {
        assert.match(workflow, /PREVIEW_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL: \$\{\{ vars\.PREVIEW_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL \}\}/);
        assert.match(workflow, /PREVIEW_NEXT_PUBLIC_MARKET_READ_MODEL_URL: \$\{\{ vars\.PREVIEW_NEXT_PUBLIC_MARKET_READ_MODEL_URL \}\}/);
        assert.match(workflow, /PRODUCTION_NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL: "false"/);
    }
});

test('the Stream Bridge template is closed without pilot queues or database bindings', async () => {
    const source = await readFile(new URL('../workers/stream-bridge/wrangler.toml', import.meta.url), 'utf8');
    assert.match(source, /MEDIA_WEBHOOK_QUEUE_ENABLED = "false"/);
    assert.doesNotMatch(source, /\[\[queues\.|\[\[d1_databases\]\]|youtick-livepeer-events/);
});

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
    // No release may supply the retired Studio secrets.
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
    const preflightInput = /\n      stream_webhook_secret_preflight:\n        description: .*provider.*\n        type: choice\n        default: (\w+)\n        options: \[([^\]]+)\]\n/.exec(bridge);
    assert.equal(preflightInput?.[1], 'compare');
    assert.deepEqual(preflightInput[2].split(', '), ['compare', 'provider']);
    assert.match(bridge, /\[\[ "\$SECRET_PREFLIGHT" =~ \^\(compare\|provider\)\$ \]\]/);
    assert.match(bridge, /stream_enabled:\$stream, stream_webhook_secret_preflight:\$preflight, ci_run_id:\$run\}/);
    assert.match(bridge, /\.stream_enabled == \$stream and \.stream_webhook_secret_preflight == \$preflight' manifest\.json/);
    assert.match(deploy, /\n          STREAM_WEBHOOK_SECRET_PREFLIGHT: \$\{\{ inputs\.stream_webhook_secret_preflight \}\}\n/);
    assert.doesNotMatch(bridge, /V2_STREAM_WEBHOOK_SECRET_PREFLIGHT/);
    const summary = steps.find((entry) => entry.name === 'Summarize the exact packet for environment approval').text;
    assert.ok(summary.includes('vars: bridgeVars({ streamEnabled, mode: process.env.RELEASE_MODE })'));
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
        ['Retire only the pinned predecessor', 'Preflight keys on chain, deploy the Bridge and smoke it']);
    const retire = bridgeSteps.find(entry => entry.name === 'Retire only the pinned predecessor').text;
    assert.match(retire, /if: inputs.operation == 'retire-predecessor'/);
    assert.doesNotMatch(retire, /PRIVATE_KEY|V2_STREAM_/);
    assert.match(bridge, /\.operation == \$operation/);
    assert.match(bridge, /\[\[ "\$REQUESTED_SHA" == "\$GITHUB_SHA" \]\]/);
    assert.doesNotMatch(bridge, /ahead\|identical/);
    const bridgeDeploy = bridgeSteps.find((entry) => entry.name === 'Preflight keys on chain, deploy the Bridge and smoke it').text;
    assert.match(bridgeDeploy, /if: inputs.operation == 'deploy'/);
    assert.doesNotMatch(bridgeDeploy, /V2_LIVEPEER_(?:API|JWT|WEBHOOK)|REFUND_ADMIN_TOKEN/);
    assert.ok(bridge.includes('[[ "$CONFIRMATION" == TRANSFER_V2_TESTNET_STREAM_261215 ]]'));
    assert.ok(bridge.includes('[[ "$RELEASE_MODE" == closed && "$STREAM_ENABLED" == true && "$SECRET_PREFLIGHT" == provider ]]'));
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

test('testnet card checkout defaults to Sandbox only for acceptance and respects explicit off', async () => {
    const workflow = await readFile(new URL('../.github/workflows/deploy-v2-testnet.yml', import.meta.url), 'utf8');
    const defaultCard = workflow.match(/\n      card_path:\n(?:        .+\n)*?        default: '?(\w+)'?\n/)[1];
    const authorize = workflowSteps(workflow).find(step => step.name === 'Authorize exact main source and CI before checkout').text;
    const guard = authorize.slice(authorize.indexOf('[[ "$RELEASE_MODE"'), authorize.indexOf('[[ "$CONFIRMATION"'));
    const resolve = (mode, card = defaultCard, privateLogin = 'false', sha = 'current') => execFileSync('bash', ['--noprofile', '--norc', '-eu', '-c', guard + 'echo "$CARD_PATH"'], {
        env: { RELEASE_MODE: mode, CARD_PATH: card, PRIVATE_LOGIN: privateLogin, REQUESTED_SHA: sha, GITHUB_SHA: 'current' }, encoding: 'utf8',
    }).trim();
    assert.equal(resolve('acceptance', 'auto', 'true'), 'sandbox');
    for (const mode of ['closed', 'preview', 'acceptance']) assert.throws(() => resolve(mode, 'off', 'true'));
    assert.throws(() => resolve('acceptance', 'auto', 'typo'));
    assert.throws(() => resolve('acceptance', 'sandbox', 'true', 'previous'));
    assert.equal(resolve('closed', 'off', 'false', 'previous'), 'off');
    assert.match(workflow, /if: inputs\.private_login\n +env:[\s\S]*?git\/ref\/heads\/main/);
    assert.match(workflow, /private_login:\n +description: .+\n +type: boolean\n +default: false/);
    assert.match(workflow, /\.private_login == \$private/);
    assert.doesNotMatch(workflow, /PRIVATE_TICKET_KEY_V1/);
    assert.match(workflow, /TICKET_PIN: .+vars\.V2_PRIVATE_TICKET_FINGERPRINT/);
    assert.match(workflow, /PRIVATE_TICKET_FINGERPRINT: .+inputs\.private_login && vars\.V2_PRIVATE_TICKET_FINGERPRINT/);
    assert.equal(resolve('acceptance'), 'sandbox');
    assert.equal(resolve('acceptance', 'sandbox'), 'sandbox');
    assert.equal(resolve('acceptance', 'off'), 'off');
    assert.throws(() => resolve('acceptance', 'production'));
    assert.throws(() => resolve('production', 'auto'));
    for (const mode of ['closed', 'preview']) {
        assert.equal(resolve(mode), 'off');
        assert.equal(resolve(mode, 'off'), 'off');
        assert.throws(() => resolve(mode, 'sandbox'));
    }

    // Use the same decision for the manifest, approval, verification, credentials and deployment.
    assert.equal(workflow.match(/inputs\.card_path/g)?.length, 1);
    assert.match(authorize, /printf 'card_path=%s\\n' "\$CARD_PATH" >> "\$GITHUB_OUTPUT"/);
    assert.match(workflow, /card_path: \$\{\{ steps\.authorize\.outputs\.card_path \}\}/);
    assert.equal(workflow.match(/CARD_PATH: \$\{\{ steps\.authorize\.outputs\.card_path \}\}/g)?.length, 2);
    assert.equal(workflow.match(/CARD_PATH: \$\{\{ needs\.prepare\.outputs\.card_path \}\}/g)?.length, 2);
    assert.equal(workflow.match(/needs\.prepare\.outputs\.card_path == 'sandbox' && secrets\.V2_/g)?.length, 5);
    assert.ok(workflow.includes("CARD_EARNINGS_TOKEN: ${{ needs.prepare.outputs.card_path == 'sandbox' && secrets.V2_CARD_EARNINGS_TOKEN || '' }}"));
    assert.ok(workflow.includes("CARD_PAYOUT_REVIEWER_ID: ${{ needs.prepare.outputs.card_path == 'sandbox' && vars.V2_CARD_PAYOUT_REVIEWER_ID || '' }}"));
    const bridge = await readFile(new URL('../.github/workflows/deploy-v2-testnet-bridge.yml', import.meta.url), 'utf8');
    assert.ok(bridge.includes("CARD_EARNINGS_TOKEN: ${{ inputs.mode == 'acceptance' && secrets.V2_CARD_EARNINGS_TOKEN || '' }}"));
    assert.doesNotMatch(bridge, /CARD_PAYOUT_REVIEWER_ID/);
    assert.match(workflow, /\.card_path == \$card/);
});

test('Preview access is an explicit protected testnet mode, never the default', async () => {
    for (const file of ['deploy-v2-testnet.yml', 'deploy-v2-testnet-bridge.yml']) {
        const source = await readFile(new URL('../.github/workflows/' + file, import.meta.url), 'utf8');
        assert.ok(source.includes('default: closed\n        options: [closed, acceptance, preview]'));
        assert.ok(source.includes('"$RELEASE_MODE" =~ ^(closed|acceptance|preview)$'));
        assert.ok(source.includes('.mode == $mode'));
        assert.ok(source.includes("if: inputs.mode == 'preview'\n        run: node scripts/preview-v2.mjs --auth-only"));
    }
});
