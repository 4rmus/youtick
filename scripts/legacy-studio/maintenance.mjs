import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { JOBS } from './retire.mjs';

const account = '06b7f27620c16d08f6fdff3748712a59';
const namespace = '00a3503bb60440e78a75267144279fc0';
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

// This namespace is small. Never infer deletion from an incomplete listing.
async function remaining() {
    const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/durable_objects/namespaces/${namespace}/objects`;
    const response = await fetch(url, {
        headers: { Authorization: 'Bearer ' + process.env.CLOUDFLARE_API_TOKEN },
        redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    const { success, result, result_info } = await response.json();
    if (!response.ok || !success || !result?.length || result_info?.cursor
        || result.some(item => !/^[0-9a-f]{64}$/.test(item.id) || typeof item.hasStoredData !== 'boolean')
        || new Set(result.map(item => item.id)).size !== result.length) throw Error('unverified_listing');
    return result.filter(item => JOBS.has(item.id) && item.hasStoredData).length;
}

if (process.argv[2] === 'clean') {
    if (active() !== original || !await healthy(original) || await remaining() !== 2) throw Error('legacy_target_changed');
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
    for (let i = 0; i < 20; i++) {
        await delay(60_000);
        const count = await remaining();
        console.log('Target instances with stored data:', count);
        if (count === 0) break;
        if (i === 19) throw Error('retirement_unconfirmed');
    }
} else if (process.argv[2] === 'restore') {
    const version = active();
    if (version === readFileSync('candidate-id', 'utf8')) await switchTo(original);
    else if (version !== original) throw Error('concurrent_deployment');
    if (!await healthy(original) || await remaining() !== 0) throw Error('verify_legacy_jobs');
    console.log('Original Worker restored. Neither target retains data.');
} else throw Error('invalid_action');
