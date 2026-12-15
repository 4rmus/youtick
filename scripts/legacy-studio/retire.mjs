// Only bundled into the temporary build of the original, default-account V2 Bridge.
export const JOBS = new Map([
    ['db1a8734151149828edff15db753e6b04b774eb862251a12b0654985971845f5', 'lp-eb0d11d0-8d41-48c5-9816-b3a5015f658d'],
    ['cd36874aff3604620f5dcf5ac2116da55d9b60575a5cae15f05d8d31cb07219e', 'lp-bcc8f530-a21d-4413-9812-8a544306ab82'],
]);
const MARKET = 'v2-market-261007.youtick-dev-v3.testnet';

// These probes cannot select an arbitrary object or return keys or values.
export async function studioStatus(env) {
    let remaining = 0;
    for (const [key, id] of JOBS) {
        const object = env.LIVEPEER_CONTROL.idFromName(`job:testnet:${MARKET}:${id}:1`);
        if (object.toString() !== key) throw Error('unexpected_namespace');
        const result = await env.LIVEPEER_CONTROL.get(object).fetch('https://object/internal/studio-status');
        if (!result.ok) throw Error('unverified_job');
        const { empty } = await result.json();
        if (typeof empty !== 'boolean') throw Error('invalid_job_status');
        if (!empty) remaining++;
    }
    return { version: env.CF_VERSION_METADATA.id, remaining };
}

export async function studioObjectStatus(state) {
    if (!JOBS.has(state.id.toString())) throw Error('unexpected_job');
    const records = await state.storage.list({ limit: 1 });
    return { empty: records.size === 0 && await state.storage.getAlarm() === null };
}

export async function retireStudioJob(state, env, readFinalPublicationById, expiresAt) {
    const id = JOBS.get(state.id.toString());
    if (!id || Date.now() >= expiresAt || env.VIDEO_ENVIRONMENT !== 'v2-testnet'
        || env.NEAR_NETWORK !== 'testnet' || env.MARKET_PROTOCOL !== 'v2' || env.MARKET_CONTRACT_ID !== MARKET
        || !state.id.equals(env.LIVEPEER_CONTROL.idFromName(`job:testnet:${MARKET}:${id}:1`))) return false;

    // Never enter the legacy provider or signing paths for either target during cleanup.
    const { storage } = state;
    try {
        const publication = await readFinalPublicationById(env, id);
        if (publication?.publication_id !== id || publication.generation !== 1
            || publication.profile_id !== 'paid-media-livepeer-v1' || publication.availability !== 'TAKEDOWN') {
            throw Error('publication_not_retired');
        }
        const cleared = await state.blockConcurrencyWhile(async () => {
            const records = await storage.list();
            const job = records.get('job:v1');
            if (job?.jobId !== id || job.contractId !== MARKET || job.network !== 'testnet'
                || job.generation !== 1 || job.state !== 'ONCHAIN_PUBLISHED' || job.finalizeRetry || job.terminalArchive
                || job.profileId !== publication.profile_id || !job.profileConfigSha256
                || job.profileConfigSha256 !== publication.profile_config_sha256
                || job.publication?.job_id !== id || !job.publication.asset_id_hash
                || job.publication.asset_id_hash !== publication.asset_id_hash) return false;
            for (const [key, value] of records) {
                if (key === 'job:v1' || key === 'reconcile:v1') continue;
                if (key === `outbox:${id}:suspend-sales` && value?.state === 'CONFIRMED'
                    && value.jobId === id && value.generation === 1 && value.method === 'suspend_livepeer_sales') continue;
                return false;
            }
            await storage.deleteAlarm();
            await storage.deleteAll();
            return true;
        });
        if (!cleared) throw Error('job_not_clear');
        console.info('legacy_studio_job_retired', id);
    } catch {
        // Leave the job intact and preserve its usual cadence on a failed precondition.
        await storage.setAlarm(Date.now() + 15 * 60_000);
        console.error('legacy_studio_retirement_blocked', id);
    }
    return true;
}
