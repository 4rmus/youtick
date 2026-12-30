import { studioMessage } from '../../../../protocol/youtick-market-v2/direct-studio';
import type { StudioKey } from './direct-studio';
import { useQuery } from '@tanstack/react-query';
import { checkIdToken } from '../near-auth/id-token';
import { loginWithNonce, type PopupLike } from '../near-auth/oidc';
import type { V2Config } from './config';
import type { Screening } from './screening-guide';
import { parseDetails, screeningEndpoint } from './public-screening';
import { screeningNonce, type ScreeningCopy } from '../../../../protocol/youtick-market-v2/screening';

export { parseTrailer, type Trailer } from '../../../../protocol/youtick-market-v2/trailer';
export { copyLimits, maxCoverBytes, validCopy, type PublishedScreening, type ScreeningCopy } from '../../../../protocol/youtick-market-v2/screening';
export type CoverEdit = File | 'keep' | 'remove';

export { parseDetails, screeningEndpoint } from './public-screening';

export function useScreeningDetails(config: V2Config | null, item: Screening | null | undefined) {
    const endpoint = item ? screeningEndpoint(config, item) : null;
    const queryKey = ['screeningDetails', endpoint];
    const query = useQuery({
        queryKey, enabled: !!endpoint, retry: false, staleTime: 15_000, refetchOnWindowFocus: false,
        queryFn: async () => {
            const response = await fetch(endpoint!, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(6500) });
            if (!response.ok) throw new Error('details_unavailable');
            const value = await response.json();
            return value === null ? null : parseDetails(value);
        },
    });
    const data = endpoint && !query.isError ? query.data : undefined;
    const cover = data?.cover ? `${endpoint}&asset=cover&revision=${data.revision}` : undefined;
    return { endpoint, data, cover, loading: query.isFetching, error: query.isError, retry: query.refetch };
}

export async function publishDetails(config: V2Config, endpoint: string, popup: PopupLike | null, copy: ScreeningCopy,
    revision: number, cover: CoverEdit, trailer: string, studio?: StudioKey) {
    const form = new FormData();
    form.set('copy', JSON.stringify(copy));
    form.set('revision', String(revision));
    form.set('salt', crypto.randomUUID().replaceAll('-', ''));
    form.set('cover', cover);
    form.set('trailer', trailer);
    const target = new URL(endpoint);
    const nonce = await screeningNonce(target, form);
    if (config.direct) {
        if (!studio || target.origin !== config.relayerUrl || target.searchParams.get('creator') !== studio.creatorId
            || target.searchParams.get('market') !== config.marketContractId) throw new Error('publish_403');
        form.set('creator_public_key', studio.publicKey);
        form.set('signature', await studio.sign(studioMessage(config.auth.network, config.marketContractId, 'screening', studio.creatorId, nonce)));
    } else {
        if (!popup || !config.auth.provider) throw new Error('publish_403');
        const auth = { issuer: config.auth.provider.issuer, clientId: config.auth.clientId, nonce };
        const token = await loginWithNonce(popup, { ...auth, redirectUri: location.origin });
        checkIdToken(token, { ...auth, nowS: Math.floor(Date.now() / 1000) });
        form.set('id_token', token);
    }
    const response = await fetch(endpoint, { method: 'POST', body: form, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(90_000) });
    if (!response.ok) throw new Error(`publish_${response.status}`);
    return parseDetails(await response.json());
}
