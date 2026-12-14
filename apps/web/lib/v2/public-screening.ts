import type { V2Config } from './config';
import type { Screening } from './screening-guide';
import { parseTrailer } from '../../../../protocol/youtick-market-v2/trailer';
import { validCopy, type PublishedScreening } from '../../../../protocol/youtick-market-v2/screening';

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
