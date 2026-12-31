// Manual protected diagnostic. No setup stage, write operation or caller-selected URL.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { inspectDirectInventory } from './direct-testnet-resources.mjs';

export async function checkInventory(env, fetchImpl = fetch) {
    if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== '4rmus/youtick'
        || env.GITHUB_WORKFLOW_REF !== '4rmus/youtick/.github/workflows/check-direct-testnet-resources.yml@refs/heads/main'
        || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main'
        || env.GITHUB_RUN_ATTEMPT !== '1' || env.CONFIRMATION !== 'CHECK_DIRECT_01_RESOURCES'
        || !/^[1-9][0-9]*$/.test(env.CI_RUN_ID) || !/^[a-f0-9]{40}$/.test(env.SOURCE_SHA)
        || env.SOURCE_SHA !== env.GITHUB_SHA) throw new Error('direct_inventory_refused');
    return inspectDirectInventory({
        primary: { accountId: env.PRIMARY_ID, apiToken: env.PRIMARY_TOKEN },
        media: { accountId: env.MEDIA_ID, apiToken: env.MEDIA_TOKEN },
        previous: { payments: env.PREVIOUS_PAYMENTS, catalog: env.PREVIOUS_CATALOG },
        fetchImpl,
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const report = await checkInventory(process.env);
        console.log(JSON.stringify(report));
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### Direct-01 inventory\n\n    ' + JSON.stringify(report) + '\n');
        if (!report.clear) process.exitCode = 1;
    } catch {
        console.error('Direct inventory refused or incomplete.');
        process.exitCode = 1;
    }
}
