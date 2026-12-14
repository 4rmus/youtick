import type { TicketPublication } from './tickets';

type Translation = { en: string; tr: string };

export type Screening = TicketPublication & { creator_id?: string; published_at_ms?: number };

export type ArtistProgramme = {
    market: string;
    creator: string;
    name: string;
    bio?: Translation;
    works: readonly {
        publication: string;
        generation: number;
        role?: Translation;
        genre?: Translation;
        synopsis?: Translation;
        year?: number;
        durationMinutes?: number;
        /** A separate public MP4 filename in public/trailers, never the ticketed source. */
        trailer?: string;
    }[];
};

// Artist-approved public copy only. See screening-guide.test.ts for a complete entry.
// Market remains authoritative for the title, publisher, price and availability.
export const ARTIST_PROGRAMMES: readonly ArtistProgramme[] = [];

export function screeningInfo(item: Screening, market: string, programmes = ARTIST_PROGRAMMES) {
    if (item.availability === 'TAKEDOWN') return null;
    const artist = programmes.find(entry => entry.market === market && entry.creator === item.creator_id);
    const work = artist?.works.find(entry => entry.publication === item.publication_id && entry.generation === item.generation);
    return artist && work ? { artist, work } : null;
}

export function otherScreenings(item: Screening, entries: readonly Screening[]) {
    if (!item.creator_id || item.availability === 'TAKEDOWN') return [];
    const seen = new Set([item.publication_id]);
    return entries.filter(entry => {
        if (entry.creator_id !== item.creator_id || entry.availability !== 'ACTIVE' || seen.has(entry.publication_id)) return false;
        seen.add(entry.publication_id);
        return true;
    }).slice(0, 3);
}

export function screeningUrl(page: string, publication: string) {
    const url = new URL('/tickets/buy', page);
    url.searchParams.set('publication', publication);
    return url.href;
}
