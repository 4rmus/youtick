// The protected job supplies one Cloudflare identity and one Worker's bindings per invocation.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { directResources } from './direct-testnet-resources.mjs';
import { checkWorkerVersion, assertEmptyDatabase } from './direct-testnet-remote.mjs';
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { checkDirectTestnet } from './check-direct-testnet.mjs';
import { retry, SMOKE_DELAYS_MS } from './v2-testnet-release.mjs';

function check(ok) {
    if (!ok) throw new Error('direct_smoke_failed');
}

export async function directSmoke(mode, send = fetch) {
    const { accounts, workers } = planDirectTestnet();
    const origin = workers.relayer.vars.ALLOWED_ORIGINS;
    if (mode === 'acceptance') {
        check((await checkDirectTestnet(send, 'isolated')).blockers.length === 0);
        return;
    }
    const login = mode === 'login';
    check(login || mode === 'closed' || mode === 'close');
    const read = (url, method = 'GET') => send(url, { method, redirect: 'error', credentials: 'omit',
        cache: 'no-store', signal: AbortSignal.timeout(10000), headers: { Origin: origin } });
    const [web, auth, legacy, payment, bridge, catalog] = await Promise.all([
        read(origin + '/tickets'), read(workers.relayer.origin + '/v1/identity/challenge', 'OPTIONS'),
        read(workers.relayer.origin + '/v1/ckd', 'OPTIONS'), read(workers.payments.origin + '/v1/card-orders', 'OPTIONS'),
        read(workers.bridge.origin + '/__health'), read(workers.catalog.origin + '/__health'),
    ]);
    if (login) {
        const csp = web.headers.get('Content-Security-Policy');
        check(web.status === 200 && csp?.includes('https://accounts.google.com/gsi/client')
            && !csp.includes('cleeng.com') && web.headers.get('Cross-Origin-Opener-Policy') === 'same-origin-allow-popups');
        check(auth.status === 204 && auth.headers.get('Access-Control-Allow-Origin') === origin);
    } else {
        check(web.status === 503 && await web.text() === 'Testnet closed');
        check(auth.status === 503 && (await auth.json()).error === 'relayer_disabled');
    }
    check(legacy.status === 503 && (await legacy.json()).error === (login ? 'route_disabled' : 'relayer_disabled'));
    check(payment.status === 503 && (await payment.json()).error === 'payment_service_disabled');
    const b = await bridge.json(), c = await catalog.json();
    check(bridge.status === 200 && b.stage === 'DISABLED' && b.marketBinding?.market === accounts.market
        && b.newUploadReady === false && b.playbackReady === false && b.directStreamEventsReady === false);
    check(catalog.status === 200 && c.stage === 'DISABLED' && c.contractId === accounts.market && c.ingestionEnabled === false);
}

export function runner(env) {
    const root = join(env.RUNNER_TEMP, 'packet');
    const binary = resolve('workers/stream-bridge/node_modules/.bin/wrangler');
    const dir = role => join(root, role);
    const config = role => join(dir(role), 'wrangler.json');
    function wrangler(role, account, args, keys) {
        const temp = mkdtempSync(join(env.RUNNER_TEMP, 'direct-run-'));
        try {
            const events = join(temp, 'events.ndjson');
            if (keys && Object.keys(keys).length) {
                const file = join(temp, 'bindings.json');
                writeFileSync(file, JSON.stringify(keys), { mode: 0o600, flag: 'wx' });
                args.push('--secrets-file', file);
            }
            execFileSync(binary, [...args, '--config', config(role)], {
                cwd: dir(role), stdio: 'ignore', timeout: 180000,
                env: { HOME: temp, PATH: process.env.PATH, CI: 'true', WRANGLER_SEND_METRICS: 'false',
                    WRANGLER_OUTPUT_FILE_PATH: events, CLOUDFLARE_ACCOUNT_ID: account.accountId,
                    CLOUDFLARE_API_TOKEN: account.apiToken },
            });
            if (args[0] !== 'deploy') return;
            const entries = readFileSync(events, 'utf8').trim().split('\n').map(row => JSON.parse(row));
            const deployed = entries.filter(e => e.type === 'deploy');
            check(deployed.length === 1);
            return deployed[0];
        } finally {
            rmSync(temp, { recursive: true, force: true });
        }
    }
    return {
        resources: directResources,
        reportFailure: failure => console.error('Direct resource check failed ' + JSON.stringify(failure)),
        prior: () => JSON.parse(readFileSync(join(root, 'previous', 'receipt.json'), 'utf8')),
        read: role => JSON.parse(readFileSync(config(role), 'utf8')),
        save: receipt => writeFileSync(join(env.RUNNER_TEMP, 'receipt.json'), JSON.stringify(receipt, null, 2), { mode: 0o600 }),
        checkVersion: (_, expected, account, name) => checkWorkerVersion(account, name, expected),
        empty: (_, account, id) => assertEmptyDatabase(account, id),
        migrate: (role, account, database) => wrangler(role, account, ['d1', 'migrations', 'apply', database, '--remote']),
        deploy(role, keys, account, name) {
            const bundleWeb = role === 'web' && ['login', 'acceptance'].includes(env.DIRECT_STAGE);
            const event = wrangler(role, account, ['deploy', ...(bundleWeb ? [] : ['--no-bundle']),
                '--name', name, '--tag', env.SOURCE_SHA, '--message', 'direct-01 ' + env.DIRECT_STAGE], keys);
            check(event.worker_name === name);
            return event.version_id;
        },
        smoke: mode => retry(() => directSmoke(mode), SMOKE_DELAYS_MS, sleep),
    };
}
