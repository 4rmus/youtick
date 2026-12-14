import { pathToFileURL } from 'node:url';

// The pre-Stream instance is still reachable under its original custom domain.
const ORIGIN = 'https://bridge-v2-testnet.youtick.net';
const VERSION = 'f47cb1f9-1127-488d-9b35-1be55724ae77';

export async function legacyBridgeStatus(token, fetchImpl = fetch) {
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(token ?? '')) throw Error('operator_token_invalid');

    async function read(path, label, authenticated) {
        try {
            const response = await fetchImpl(ORIGIN + path, {
                method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15_000),
                headers: authenticated ? { Authorization: 'Bearer ' + token } : {},
            });
            if (response.status === 200) return await response.json();
        } catch {
            // Transport errors and response bodies can contain sensitive details.
        }
        throw Error(label + '_unavailable');
    }

    const health = await read('/__health', 'health', false);
    if (health?.service !== 'livepeer-bridge' || health.status !== 'ok' || health.stage !== 'ENABLED'
        || health.versionId !== VERSION || health.compactUpload?.network !== 'testnet'
        || health.compactUpload.market !== 'v2-market-261007.youtick-dev-v3.testnet') {
        throw Error('wrong_bridge');
    }

    const outbox = await read('/v1/operations/operator-outbox-status', 'outbox', true);
    const admission = await read('/v1/operations/admission-status', 'admission', true);
    const { totalRecords, confirmedRecords, invalidRecords, scanActive } = outbox ?? {};
    if (outbox?.schema !== 'youtick.livepeer-operator-outbox-status.v1'
        || ![totalRecords, confirmedRecords, invalidRecords].every(n => Number.isSafeInteger(n) && n >= 0)
        || confirmedRecords + invalidRecords > totalRecords || typeof scanActive !== 'boolean'
        || admission?.schema !== 'youtick.livepeer-admission-status.v1'
        || !['OPEN', 'AUTO_CLOSED', 'UNINITIALIZED'].includes(admission.status)
        || !admission.reservations || typeof admission.reservations !== 'object' || Array.isArray(admission.reservations)) {
        throw Error('invalid_status');
    }
    const reservations = Object.keys(admission.reservations).length;
    // The deployed version lists at most 256 records and exposes no continuation marker.
    const clear = totalRecords < 256 && totalRecords === confirmedRecords && invalidRecords === 0
        && !scanActive && reservations === 0;
    return { totalRecords, confirmedRecords, invalidRecords, scanActive, reservations, clear };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const status = await legacyBridgeStatus(process.env.OPERATOR_TOKEN);
    console.log(JSON.stringify(status));
    if (!status.clear) process.exitCode = 1;
}
