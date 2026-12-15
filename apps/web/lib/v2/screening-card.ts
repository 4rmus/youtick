import { isStreamPublication } from '../../../../protocol/paid-media-v1/stream';
import type { Metadata } from 'next';
import { handleNearRpcRequest } from '@/app/api/near-rpc/proxy';
import { APP_CONFIG } from '../constants';
import { mediaPublicationCoverUrl, parseMediaPublication } from '../media-publication';
import { parseViewResponse, viewBody } from '../near-view';
import type { V2Config } from './config';
import { parseDetails, screeningEndpoint } from './public-screening';
import { screeningInfo, screeningUrl } from './screening-guide';

// Run the existing rate-limited read proxy in-process. A Worker cannot rely on fetching its own URL.
export async function readPublicScreening(config: V2Config | null, id: string | null, headers: Headers) {
    if (!config || !id || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) return null;
    try {
        const request = new Request(new URL('/api/near-rpc', APP_CONFIG.publicAppUrl), {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': headers.get('cf-connecting-ip') || 'unknown' },
            body: viewBody(config.marketContractId, 'get_publication', { publication_id: id }),
            signal: AbortSignal.timeout(3000),
        });
        const response = await handleNearRpcRequest(request, 'read');
        const value = await parseViewResponse(response);
        if (!isStreamPublication(value)) return null;
        const item = parseMediaPublication(value, id);
        return item.availability === 'TAKEDOWN' ? null : item;
    } catch {
        return null;
    }
}

// The relayer requires an allowed Origin, which link preview crawlers do not supply.
export function fetchPublicDetails(url: string) {
    return fetch(url, {
        headers: { Origin: new URL(APP_CONFIG.publicAppUrl).origin }, credentials: 'omit', redirect: 'error',
        cache: 'no-store', signal: AbortSignal.timeout(2500),
    });
}

async function artistDetails(endpoint: string) {
    try {
        const response = await fetchPublicDetails(endpoint);
        if (!response.ok) return null;
        const data = await response.json();
        return data === null ? null : parseDetails(data);
    } catch {
        return null;
    }
}

export async function screeningCard(config: V2Config | null, id: string | null, headers: Headers): Promise<Metadata> {
    if (!config || !id) return {};
    const item = await readPublicScreening(config, id, headers);
    if (!item) return {};

    const endpoint = screeningEndpoint(config, item);
    const details = endpoint ? await artistDetails(endpoint) : null;
    const editorial = screeningInfo(item, config.marketContractId);
    const artist = details?.name ?? editorial?.artist.name;
    const title = [item.title, artist].filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim();
    const tr = /^tr(?:-|,|;|$)/i.test(headers.get('accept-language') ?? '');
    const synopsis = details ? details.synopsis : editorial?.work.synopsis?.[tr ? 'tr' : 'en'];
    const fallback = item.availability === 'SALES_SUSPENDED'
        ? (tr ? 'Bu gösterim için bilet satışı duraklatıldı.' : 'Ticket sales for this screening are paused.')
        : (tr ? 'Gösterimi youtick’te incele ve biletini al.' : 'Explore this screening and get your ticket on youtick.');
    const text = Array.from(synopsis?.replace(/\s+/g, ' ').trim() || fallback);
    const description = text.length > 180 ? text.slice(0, 179).join('').trimEnd() + '…' : text.join('');
    const url = screeningUrl(APP_CONFIG.publicAppUrl, id);
    let image = mediaPublicationCoverUrl(item);
    if (details?.cover) {
        const cover = new URL('/tickets/cover', url);
        cover.searchParams.set('publication', id);
        cover.searchParams.set('generation', String(item.generation));
        cover.searchParams.set('revision', String(details.revision));
        image = cover.href;
    }
    const images = image ? [{ url: image, alt: title }] : [];
    return {
        title, description,
        openGraph: { type: 'website', siteName: 'youtick', url, title, description, images },
        twitter: { card: 'summary_large_image', title, description, images },
    };
}
