// One protected testnet operation, independent of deploying the successor. No chain writes.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
    MARKET_V2, mediaAccountId, request, retry, SMOKE_DELAYS_MS, workersDevHost, wranglerRunner,
} from './v2-testnet-release.mjs';

const worker = 'youtick-livepeer-bridge-v2-testnet';
export const PREDECESSOR = Object.freeze({
    worker, get host() { return workersDevHost(worker); }, epoch: '2',
    // Closed deployment #25. A different deployment needs review before retirement.
    version: '9bfe60b3-4063-4c61-a0b4-dc696268c245',
});

const allowedBindings = new Set([
    'NEAR_RPC_URL', 'MEDIA_OPERATOR_TOKEN', 'MEDIA_OPERATOR_TOKEN_PREVIOUS', 'NEAR_OPERATOR_PRIVATE_KEY',
    'STREAM_API_TOKEN', 'STREAM_WEBHOOK_SECRET', 'STREAM_WEBHOOK_SECRET_PREVIOUS', 'STREAM_SIGNING_KEY_PEM',
    'LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN', 'LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN_PREVIOUS',
    'LIVEPEER_API_KEY', 'LIVEPEER_WEBHOOK_SECRET', 'LIVEPEER_JWT_PRIVATE_KEY', 'CREATOR_FEE_QUOTE_PRIVATE_KEY',
]);

function fail(code) { throw new Error('predecessor_' + code); }

// Never accept a URL, Worker name or binding value from a dispatch input or response.
async function api(auth, fetchImpl, path, remove) {
    if (auth.accountId !== mediaAccountId() || !auth.apiToken?.trim()) fail('account_invalid');
    const url = 'https://api.cloudflare.com/client/v4/accounts/' + auth.accountId + '/workers/scripts/' + worker + '/' + path;
    const headers = { Authorization: 'Bearer ' + auth.apiToken };
    const init = { method: 'GET', redirect: 'error', headers, signal: AbortSignal.timeout(15000) };
    if (remove) {
        init.method = 'PATCH';
        headers['Content-Type'] = 'application/merge-patch+json';
        init.body = JSON.stringify({ secrets: Object.fromEntries(remove.map(name => [name, null])) });
    }
    try {
        const response = await fetchImpl(url, init);
        const data = await response.json();
        if (response.ok && data?.success === true) return data.result;
    } catch { /* Redact provider diagnostics. */ }
    fail('unavailable_' + path);
}

async function current(auth, fetchImpl) {
    const payload = await api(auth, fetchImpl, 'deployments');
    const deployment = payload?.deployments?.[0];
    const versions = deployment?.versions;
    if (!Array.isArray(versions) || versions.length !== 1 || versions[0]?.percentage !== 100
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(versions[0].version_id)) fail('traffic_unproven');
    const health = await request(fetchImpl, 'https://' + PREDECESSOR.host + '/__health', { method: 'GET', cache: 'no-store' });
    const version = versions[0].version_id;
    if (health.body?.versionId !== version) fail('version_mismatch');
    const retired = health.status === 410 && health.body.service === 'retired-bridge' && health.body.stage === 'RETIRED';
    if (!retired && (version !== PREDECESSOR.version || health.status !== 200 || health.body.service !== 'stream-bridge'
        || health.body.marketBinding?.market !== MARKET_V2 || health.body.marketBinding?.network !== 'testnet'
        || health.body.stage !== 'DISABLED' || health.body.streamConfigured !== false
        || health.body.operatorMutationEnabled !== false || health.body.providerMutationEnabled !== false)) fail('not_closed');
    return { version, retired, deployedAt: deployment.created_on };
}

async function bindingNames(auth, fetchImpl) {
    const entries = await api(auth, fetchImpl, 'secrets');
    if (!Array.isArray(entries) || entries.some(item => !allowedBindings.has(item?.name))) fail('unexpected_bindings');
    return entries.map(item => item.name);
}

export async function verifyRetired(auth, fetchImpl, opening = false) {
    const state = await current(auth, fetchImpl);
    if (!state.retired) fail('not_retired');
    if ((await bindingNames(auth, fetchImpl)).length) fail('secrets_bound');
    const schedule = await api(auth, fetchImpl, 'schedules');
    if (!Array.isArray(schedule?.schedules) || schedule.schedules.length) fail('cron_unproven');
    // Drain previously signed requests before opening traffic, including after a rollback.
    if (opening && !(Date.now() - Date.parse(state.deployedAt) >= 300_000)) fail('draining');
    return state.version;
}

export async function retirePredecessor({ auth, sha, dir, run, fetchImpl, sleep, tokens, save }) {
    if (!/^[a-f0-9]{40}$/.test(sha)) fail('invalid_sha');
    const before = await current(auth, fetchImpl);
    const receipt = { schema: 'youtick.stream-retirement.v1', sha, worker, before: before.version, status: 'CHECKING' };
    await save(receipt);
    if (!before.retired) {
        await bindingNames(auth, fetchImpl);
        const { checkPredecessorQueues } = await import('./check-v2-testnet-queues.mjs');
        receipt.queues = await checkPredecessorQueues(tokens, fetchImpl);
        if (receipt.queues.status !== 'PASS') fail('queues_pending');
        if ((await current(auth, fetchImpl)).version !== before.version) fail('changed');
        receipt.status = 'RETIRING';
        await save(receipt);
        const event = await run(['deploy', join(dir, 'index.js'), '--no-bundle', '--config', join(dir, 'wrangler.toml'),
            '--name', worker, '--tag', sha, '--message', 'Retire testnet predecessor ' + sha]);
        if (event.worker_name !== worker || !event.version_id) fail('deploy_invalid');
        receipt.inertVersion = event.version_id;
        await save(receipt);
        await retry(async () => {
            const active = await current(auth, fetchImpl);
            if (!active.retired || active.version !== event.version_id) fail('inert_version_unproven');
        }, SMOKE_DELAYS_MS, sleep);
    }
    // Wrangler preserves secrets by default. A retry after installing the inert code only completes cleanup.
    const remove = await bindingNames(auth, fetchImpl);
    const active = await current(auth, fetchImpl);
    if (!active.retired || active.version !== (receipt.inertVersion ?? before.version)) fail('changed');
    receipt.status = 'DETACHING';
    await save(receipt);
    if (remove.length) await api(auth, fetchImpl, 'secrets-bulk', remove);
    // Secret edits can produce another version. Re-check both the actual endpoint and control plane.
    receipt.version = await retry(() => verifyRetired(auth, fetchImpl), SMOKE_DELAYS_MS, sleep);
    receipt.status = 'RETIRED';
    await save(receipt);
    return receipt;
}

async function main(env) {
    if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== '4rmus/youtick' || env.GITHUB_REF !== 'refs/heads/main'
        || env.RELEASE_MODE !== 'closed' || env.STREAM_ENABLED !== 'false'
        || env.CONFIRMATION !== 'RETIRE_V2_TESTNET_PREDECESSOR_' + PREDECESSOR.version) fail('confirmation_invalid');
    const auth = { accountId: env.CLOUDFLARE_ACCOUNT_ID, apiToken: env.CLOUDFLARE_API_TOKEN };
    const temp = await mkdtemp(join(tmpdir(), 'bridge-retire-'));
    try {
        const path = join(env.RUNNER_TEMP, 'v2-testnet-bridge-receipt.json');
        await retirePredecessor({
            auth, sha: env.GITHUB_SHA, dir: join(env.RUNNER_TEMP, 'release/retired'), tokens: env, fetchImpl: fetch,
            run: wranglerRunner(resolve('workers/stream-bridge/node_modules/.bin/wrangler'), auth, temp),
            sleep: ms => new Promise(done => setTimeout(done, ms)),
            save: receipt => writeFile(path, JSON.stringify(receipt, null, 2) + '\n'),
        });
    } finally {
        await rm(temp, { recursive: true, force: true });
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.env).catch(error => {
        console.error(/^(?:predecessor|payment|bridge|queue)_[a-z0-9_-]+$/.test(error.message) ? error.message : 'retirement_unproven');
        process.exitCode = 1;
    });
}
