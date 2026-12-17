// Only the protected testnet environment supplies the operator token. Empty input always previews.
import { pathToFileURL } from 'node:url';
import { bridgeHost } from './v2-testnet-bridge-release.mjs';

const hash = /^[a-f0-9]{64}$/;
const resolved = ['WATCH_CONFIRMED', 'WATCH_SUPERSEDED', 'SALES_CLOSED', 'RETIRED_MARKET'];
const labels = [...resolved, 'NO_HASH', 'UNKNOWN', 'MISMATCH', 'UNRESOLVED'];

export async function reconcile(token, approved, fetchImpl = fetch) {
    if (typeof token !== 'string' || !/^[!-~]{32,}$/.test(token)
        || typeof approved !== 'string' || (approved && !hash.test(approved))) throw new Error('invalid_input');
    const response = await fetchImpl('https://' + bridgeHost() + '/v1/operations/operator-reconciliation', {
        method: approved ? 'POST' : 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(60000),
        headers: { Authorization: 'Bearer ' + token, ...(approved ? { 'If-Match': '"' + approved + '"' } : {}) },
    });
    const { status, outcomes, digest, count } = await response.json();
    const safe = Array.isArray(outcomes) && outcomes.length === 4 && outcomes.every(label => labels.includes(label));
    if (response.status === 409 && status === 'BLOCKED') return { status, ...(safe ? { outcomes } : {}) };
    if (response.status === 200 && typeof digest === 'string' && hash.test(digest)) {
        if (!approved && status === 'READY' && safe && outcomes.every(label => resolved.includes(label))) {
            return { status, outcomes, digest };
        }
        if (status === 'APPLIED' && count === 4 && (!approved || approved === digest)) return { status, count, digest };
    }
    throw new Error('invalid_response');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const result = await reconcile(process.env.OPERATOR_TOKEN, process.env.APPROVED_DIGEST);
        console.log(JSON.stringify(result));
        if (result.status === 'BLOCKED') process.exitCode = 1;
    } catch {
        console.error('::error::UNPROVEN - inspect the closed Bridge before retrying');
        process.exitCode = 1;
    }
}
