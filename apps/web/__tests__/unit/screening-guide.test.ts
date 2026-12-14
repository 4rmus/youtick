import { describe, expect, it } from 'vitest';
import { otherScreenings, screeningInfo, screeningUrl, type ArtistProgramme } from '@/lib/v2/screening-guide';

const item = { publication_id: 'film:001', creator_id: 'artist.testnet', generation: 2, availability: 'ACTIVE', title: 'Film' };
const market = 'market.testnet';
const guide: ArtistProgramme = {
    market, creator: item.creator_id, name: 'Example Artist',
    works: [{
        publication: item.publication_id, generation: 2,
        genre: { en: 'Documentary', tr: 'Belgesel' },
        synopsis: { en: 'A journey.', tr: 'Bir yolculuk.' },
        durationMinutes: 91, year: 2026, trailer: 'https://media.example.org/film-001.mp4',
    }],
};

describe('screening guide', () => {
    it('matches editorial credits to one market, creator, work and generation', () => {
        expect(screeningInfo(item, market, [guide])?.work).toEqual(guide.works[0]);
        expect(screeningInfo(item, 'another.testnet', [guide])).toBeNull();
        expect(screeningInfo({ ...item, creator_id: 'other.testnet' }, market, [guide])).toBeNull();
        expect(screeningInfo({ ...item, generation: 1 }, market, [guide])).toBeNull();
        expect(screeningInfo({ ...item, publication_id: 'other' }, market, [guide])).toBeNull();
        expect(screeningInfo({ ...item, availability: 'TAKEDOWN' }, market, [guide])).toBeNull();
    });

    it('offers only distinct, active works from the same creator', () => {
        const other = { ...item, publication_id: 'second' };
        expect(otherScreenings(item, [
            item, other, other,
            { ...item, publication_id: 'removed', availability: 'TAKEDOWN' },
            { ...item, publication_id: 'paused', availability: 'SALES_SUSPENDED' },
            { ...item, publication_id: 'third', creator_id: 'another.testnet' },
        ])).toEqual([other]);
        expect(otherScreenings({ ...item, availability: 'TAKEDOWN' }, [other])).toEqual([]);
    });

    it('shares only a clean screening link on the current app host', () => {
        const page = 'https://preview.example/tickets/buy?publication=other&invite=private#extra';
        expect(screeningUrl(page, item.publication_id)).toBe('https://preview.example/tickets/buy?publication=film%3A001');
    });
});
