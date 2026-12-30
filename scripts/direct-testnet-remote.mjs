// Read-only guards for the protected direct-01 deployment. All identifiers come from the checked plan.
import { accountApi } from './direct-testnet-resources.mjs';
import { directWebWorker } from './direct-testnet-web.mjs';
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { MEDIA_ACCOUNT, paymentsD1Id } from './v2-testnet-release.mjs';

export async function checkWorkerVersion(account, name, expected, fetchImpl = fetch) {
    try {
        const { workers } = planDirectTestnet();
        const allowed = account.accountId === MEDIA_ACCOUNT.accountId
            ? [workers.bridge.name, workers.catalog.name]
            : [workers.recovery.name, workers.relayer.name, workers.payments.name, directWebWorker().name];
        if (!allowed.includes(name) || (expected !== null && (typeof expected !== 'string' || /^[0-]+$/.test(expected)
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(expected)))) throw new Error();
        const api = accountApi(account, fetchImpl, { allowMissingWorker: expected === null });
        const response = await api('workers/scripts/' + name + '/deployments');
        if (response === null) return null;
        // Cloudflare returns active traffic first. No historical or split deployment can satisfy this check.
        const deployments = response.result.deployments;
        const versions = Array.isArray(deployments) && deployments[0]?.versions;
        if (expected && Array.isArray(versions) && versions.length === 1 && versions[0].version_id === expected
            && versions[0].percentage === 100) return expected;
    } catch { /* Never forward provider or transport errors. */ }
    throw new Error('direct_worker_version_unverified');
}

// Call only after directResources has verified both account and database identity.
// Even an existing d1_migrations table requires reconciliation rather than an automatic retry.
export async function assertEmptyDatabase(account, databaseId, fetchImpl = fetch) {
    try {
        if (typeof databaseId !== 'string') throw new Error();
        const api = accountApi(account, fetchImpl);
        const { result } = await api('d1/database/' + paymentsD1Id(databaseId) + '/query', 'POST', {
            sql: "SELECT COUNT(*) AS n FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name <> '_cf_KV'",
        });
        const first = Array.isArray(result) && result.length === 1 && result[0];
        if (first?.success === true && Array.isArray(first.results) && first.results.length === 1
            && first.results[0]?.n === 0 && first.meta?.rows_written === 0 && first.meta?.changes === 0) return;
    } catch { /* Never forward provider or transport errors. */ }
    throw new Error('direct_database_empty_unverified');
}
