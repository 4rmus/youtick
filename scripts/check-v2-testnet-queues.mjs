// Protected, read-only check. The report is also consumed by the testnet owner's signing tool.
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { COMPONENTS, MARKET_V2, componentHost } from './v2-testnet-release.mjs';
import { PREDECESSOR } from './v2-testnet-bridge-retirement.mjs';
import { bridgeHost, FIXED_VARS } from './v2-testnet-bridge-release.mjs';

async function read(fetchImpl, name, url, token, fields, epoch) {
    let response, data;
    try {
        response = await fetchImpl(url, {
            method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000),
            headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        });
        if (response.status === 200) data = await response.json();
    } catch {
        throw new Error(name + '_unavailable');
    }
    if (response.status !== 200) throw new Error(name + '_http_' + response.status);
    if (data?.market !== MARKET_V2 || (name === 'bridge' && data.epoch !== epoch)
        || !fields.every(key => Number.isSafeInteger(data[key]) && data[key] >= 0)) {
        throw new Error(name + '_invalid');
    }
    const counts = Object.fromEntries(fields.map(key => [key, data[key]]));
    if (name === 'bridge' && data.inspections !== undefined) {
        const label = /^(?:INVALID|(?:finalize_(?:livepeer_)?publication|suspend_(?:livepeer_)?sales|mark_watched|release_expired) (?:PENDING|RESERVED|SIGNED|BROADCAST) (?:SUCCESS|FAILURE|UNKNOWN|MISMATCH|NO_HASH))$/;
        if (!Array.isArray(data.inspections) || data.inspections.length !== Math.min(6, data.unconfirmed)
            || !data.inspections.every(value => typeof value === 'string' && label.test(value))) throw new Error('bridge_invalid');
        counts.inspections = data.inspections;
    }
    return counts;
}

export function checkQueues(env, fetchImpl = fetch) {
    return readQueues(env, fetchImpl, bridgeHost(), FIXED_VARS.NEAR_OPERATOR_KEY_EPOCH);
}

// Retirement evidence must come from the original Worker and its own epoch.
export function checkPredecessorQueues(env, fetchImpl = fetch) {
    return readQueues(env, fetchImpl, PREDECESSOR.host, PREDECESSOR.epoch);
}

export async function readBridgeCounts(token, fetchImpl, host = bridgeHost(), epoch = FIXED_VARS.NEAR_OPERATOR_KEY_EPOCH) {
    const counts = await read(fetchImpl, 'bridge', 'https://' + host + '/v1/operations/queue-status',
        token, ['activeUploads', 'unpublished', 'unconfirmed', 'invalid'], epoch);
    if (counts.invalid > counts.unconfirmed) throw new Error('bridge_invalid');
    return counts;
}

async function readQueues({ OPERATOR_TOKEN, REFUND_ADMIN_TOKEN }, fetchImpl, host, epoch) {
    if (![OPERATOR_TOKEN, REFUND_ADMIN_TOKEN].every(token => typeof token === 'string' && /^[!-~]{32,}$/.test(token))
        || OPERATOR_TOKEN === REFUND_ADMIN_TOKEN) throw new Error('queue_configuration_missing');
    const { inspections, ...bridge } = await readBridgeCounts(OPERATOR_TOKEN, fetchImpl, host, epoch);
    const payment = await read(fetchImpl, 'payment', 'https://' + componentHost(COMPONENTS['payment-service']) + '/internal/queue-status',
        REFUND_ADMIN_TOKEN, ['paid', 'void_pending']);
    const counts = { ...bridge, ...payment };
    return {
        schema: 'youtick.closed-queues.v1', network: 'testnet', target: '261215', market: MARKET_V2,
        epoch, status: Object.values(counts).every(n => n === 0) ? 'PASS' : 'BLOCKED',
        counts, ...(inspections?.length ? { inspections } : {}), checked: new Date().toISOString(),
    };
}

export function summary(report) {
    const c = report.counts;
    return [
        '## Testnet queues · ' + report.status, '', report.checked, '',
        '| Recorded work | Count |', '| --- | ---: |',
        '| Upload reservations | ' + c.activeUploads + ' |',
        '| Unpublished catalog jobs | ' + c.unpublished + ' |',
        '| Unconfirmed operator records | ' + c.unconfirmed + ' |',
        '| Invalid records included above | ' + c.invalid + ' |',
        '| Pending payments | ' + c.paid + ' |',
        '| Pending reversals | ' + c.void_pending + ' |', '',
        ...(report.inspections ? ['### Operator records (method, stored state, final transaction result)',
            ...report.inspections.map((row, index) => (index + 1) + '. ' + row), ''] : []),
    ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const report = await checkQueues(process.env).catch(async error => {
        // Never print raw HTTP errors, responses, request headers or environment values.
        const reason = /^(?:queue_configuration_missing|(?:bridge|payment)_(?:unavailable|invalid|http_\d{3}))$/.test(error.message)
            ? error.message : 'queue_unavailable';
        console.error('::error::UNPROVEN - ' + reason);
        process.exitCode = 1;
        await appendFile(process.env.GITHUB_STEP_SUMMARY, '## Testnet queues · UNPROVEN\n\n' + reason + '\n');
    });
    if (report) {
        await appendFile(process.env.GITHUB_STEP_SUMMARY, summary(report));
        if (report.status !== 'PASS') {
            const pending = Object.entries(report.counts).filter(([, n]) => n > 0).map(([name, n]) => name + '=' + n);
            for (const row of report.inspections ?? []) console.log('Operator record: ' + row);
            console.error('::error::BLOCKED - ' + pending.join(', '));
            process.exitCode = 1;
        } else {
            const { GITHUB_SHA: sha, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = process.env;
            await writeFile(join(process.env.RUNNER_TEMP, 'queue-check.json'),
                JSON.stringify({ ...report, source: { sha, run, attempt } }, null, 2), { flag: 'wx', mode: 0o600 });
        }
    }
}
