import { useQuery } from '@tanstack/react-query';
import { checkIdToken } from '../near-auth/id-token';
import { loginWithNonce, type PopupLike } from '../near-auth/oidc';
import type { V2Config } from './config';
import type { Screening } from './screening-guide';
import { parseTrailer } from '../../../../protocol/youtick-market-v2/trailer';
import { screeningNonce, validCopy, type PublishedScreening, type ScreeningCopy } from '../../../../protocol/youtick-market-v2/screening';

export { parseTrailer, type Trailer } from '../../../../protocol/youtick-market-v2/trailer';
export { copyLimits, maxCoverBytes, validCopy, type PublishedScreening, type ScreeningCopy } from '../../../../protocol/youtick-market-v2/screening';
export type CoverEdit = File | 'keep' | 'remove';

export function screeningEndpoint(config: V2Config | null, item: Screening) {
    if (!config?.relayerUrl || !item.creator_id || !/^[0-9a-f]{64}$/.test(item.creator_id)
        || !item.generation || !Number.isSafeInteger(item.generation) || item.generation < 1
        || !['ACTIVE', 'SALES_SUSPENDED'].includes(item.availability)) return null;
    const url = new URL('/v1/screening', config.relayerUrl);
    url.search = new URLSearchParams({ market: config.marketContractId, creator: item.creator_id,
        publication: item.publication_id, generation: String(item.generation) }).toString();
    return url.href;
}

export function parseDetails(value: unknown): PublishedScreening {
    const { name, bio, synopsis, cover, trailer, revision } = value as PublishedScreening;
    if (!validCopy({ name, bio, synopsis }) || typeof cover !== 'boolean' || (trailer !== null && !parseTrailer(trailer))
        || !Number.isSafeInteger(revision) || revision < 1) throw new Error('invalid_details');
    return { name, bio, synopsis, cover, trailer, revision };
}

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

export async function publishDetails(config: V2Config, endpoint: string, popup: PopupLike, copy: ScreeningCopy,
    revision: number, cover: CoverEdit, trailer: string) {
    const form = new FormData();
    form.set('copy', JSON.stringify(copy));
    form.set('revision', String(revision));
    form.set('salt', crypto.randomUUID().replaceAll('-', ''));
    form.set('cover', cover);
    form.set('trailer', trailer);
    const auth = { issuer: config.auth.provider.issuer, clientId: config.auth.clientId, nonce: await screeningNonce(new URL(endpoint), form) };
    const token = await loginWithNonce(popup, { ...auth, redirectUri: location.origin });
    checkIdToken(token, { ...auth, nowS: Math.floor(Date.now() / 1000) });
    form.set('id_token', token);
    const response = await fetch(endpoint, { method: 'POST', body: form, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(90_000) });
    if (!response.ok) throw new Error(`publish_${response.status}`);
    return parseDetails(await response.json());
}
