import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JOBS } from './retire.mjs';

const account = '06b7f27620c16d08f6fdff3748712a59';
const operator = process.env.OPERATOR_TOKEN;
delete process.env.OPERATOR_TOKEN;
const worker = 'youtick-livepeer-bridge-v2-testnet';
const original = 'f47cb1f9-1127-488d-9b35-1be55724ae77';
if (process.env.CLOUDFLARE_ACCOUNT_ID !== account || !process.env.CLOUDFLARE_API_TOKEN
    || process.env.GITHUB_REF !== 'refs/heads/main') throw Error('wrong_environment');

function wrangler(...args) {
    return execFileSync('workers/livepeer-bridge/node_modules/.bin/wrangler', [
        ...args, '--name', worker, '--config', 'legacy.toml',
    ], { encoding: 'utf8', timeout: 90_000 });
}

function active() {
    const { versions } = JSON.parse(wrangler('deployments', 'status', '--json'));
    if (versions.length !== 1 || versions[0].percentage !== 100) throw Error('split_traffic');
    return versions[0].version_id;
}

async function healthy(version) {
    const response = await fetch('https://bridge-v2-testnet.youtick.net/__health', {
        redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    const data = await response.json();
    return response.ok && data.versionId === version && data.stage === 'ENABLED'
        && data.compactUpload?.network === 'testnet' && data.compactUpload.market === 'v2-market-261007.youtick-dev-v3.testnet'
        && data.controlPlaneReady === true && data.playbackReady === true && data.newUploadReady === true;
}

async function switchTo(version) {
    wrangler('versions', 'deploy', version + '@100', '--yes', '--message', 'Legacy Studio job retirement');
    for (let i = 0; i < 12; i++) {
        if (await healthy(version).catch(() => false) && active() === version) return;
        await delay(5000);
    }
    throw Error('version_not_verified');
}

// Read both objects through the pinned temporary version. Never infer absence from a list.
async function remaining(candidate) {
    const response = await fetch('https://bridge-v2-testnet.youtick.net/v1/operations/studio-status', {
        headers: { Authorization: 'Bearer ' + operator },
        redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw Error('job_probe_http_' + response.status);
    const { version, remaining: count } = await response.json();
    if (version !== candidate || !Number.isInteger(count) || count < 0 || count > JOBS.size) throw Error('unverified_jobs');
    return count;
}

async function inspect(candidate) {
    const response = await fetch('https://bridge-v2-testnet.youtick.net/v1/operations/operator-outbox-status', {
        headers: { Authorization: 'Bearer ' + operator },
        redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw Error('inspection_unavailable');
    const { inspection, totalRecords, confirmedRecords, invalidRecords, scanActive } = await response.json();
    if (inspection?.version !== candidate || typeof scanActive !== 'boolean'
        || ![totalRecords, confirmedRecords, invalidRecords].every(n => Number.isSafeInteger(n) && n >= 0)
        || totalRecords >= 256 || confirmedRecords + invalidRecords > totalRecords) throw Error('unverified_inspection');
    const { kind, state, ticket } = inspection;
    if (!['none', 'multiple', 'malformed', 'unknown', 'mark_watched', 'release_expired',
        'finalize_livepeer_publication', 'suspend_livepeer_sales'].includes(kind)
        || ![undefined, 'PENDING', 'RESERVED', 'SIGNED', 'BROADCAST', 'CONFIRMED'].includes(state)
        || ![undefined, 'purchased', 'watched', 'watched_in_escrow', 'released', 'voided', 'refunded', 'unverified'].includes(ticket)) {
        throw Error('unexpected_label');
    }
    console.log(JSON.stringify({ totalRecords, confirmedRecords, invalidRecords, scanActive, kind, state, ticket }));
}

if (['clean', 'inspect'].includes(process.argv[2])) {
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(operator ?? '')) throw Error('missing_operator_authorization');
    if (active() !== original || !await healthy(original)) throw Error('legacy_target_changed');
    process.env.WRANGLER_OUTPUT_FILE_PATH = process.cwd() + '/upload.ndjson';
    wrangler('versions', 'upload', 'bundle/index.js', '--no-bundle');
    delete process.env.WRANGLER_OUTPUT_FILE_PATH;
    const events = readFileSync('upload.ndjson', 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const uploads = events.filter(event => event.type === 'version-upload' && event.worker_name === worker);
    const candidate = uploads[0]?.version_id;
    if (uploads.length !== 1 || !/^[0-9a-f-]{36}$/.test(candidate) || candidate === original
        || active() !== original) throw Error('unexpected_version');
    writeFileSync('candidate-id', candidate, { flag: 'wx' });
    await switchTo(candidate);
    if (process.argv[2] === 'inspect') await inspect(candidate);
    else for (let i = 0; i <= 20; i++) {
        if (i > 0) await delay(60_000);
        const count = await remaining(candidate);
        console.log('Target instances with stored data or an alarm:', count);
        if (count === 0) break;
        if (i === 20) throw Error('retirement_unconfirmed');
    }
} else if (process.argv[2] === 'restore') {
    const version = active();
    if (version === readFileSync('candidate-id', 'utf8')) await switchTo(original);
    else if (version !== original) throw Error('concurrent_deployment');
    if (!await healthy(original)) throw Error('original_not_healthy');
    console.log('Original Worker restored.');
} else throw Error('invalid_action');
