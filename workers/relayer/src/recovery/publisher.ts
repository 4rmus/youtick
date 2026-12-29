import { readRegistry } from './gate';
import { period, quorum, type Vote } from './jwks';
import { reviewedTestnetProfile, type ViewerProfile } from './profile';
import { broadcast, outcome } from './submit';

export async function refresh(profile: ViewerProfile, now: number, publish: (packet: Uint8Array) => Promise<void>,
    fetcher = fetch, read = readRegistry) {
    const current = await read(profile, fetcher, 'publish');
    const epoch = Number(new DataView(current.buffer, current.byteOffset, 8).getBigUint64(0, true));
    if (epoch >= period(now)) return false;
    const hosts = profile.observers.map(site => {
        const url = new URL(site);
        if (url.protocol !== 'https:' || url.origin !== site) throw new Error('invalid_observer');
        return url.hostname;
    });
    if (new Set(hosts).size !== 3) throw new Error('invalid_observers');
    const votes = await Promise.all(profile.observers.map(async site => {
        try {
            const res = await fetcher(site + '/v1/google-keyset', { redirect:'error', signal:AbortSignal.timeout(8000) });
            return res.status === 200 ? await res.json<Vote>() : null;
        } catch { return null; }
    }));
    const update = await quorum(profile.voters, votes, now);
    await publish(update);
    return true;
}

export default {
    async fetch() { return new Response(null, { status: 404 }); },
    async scheduled(_event: ScheduledController, env: { PUBLISH_MODE?: string; PUBLISHER_SECRET?: string }) {
        if (env.PUBLISH_MODE !== 'TESTNET') return;
        const profile = reviewedTestnetProfile();
        const secret = env.PUBLISHER_SECRET;
        if (!profile || !secret) throw new Error('unconfigured_publisher');
        try {
            await refresh(profile, Math.floor(Date.now()/1000), async packet => {
                const hash = await broadcast(profile, 'rotate_verifier', packet, secret, async n => n + 1n);
                if (await outcome(profile.publisher.account, 'rotate_verifier', hash) !== '') throw new Error();
            });
        } catch { throw new Error('key_refresh_unconfirmed'); }
    },
};
