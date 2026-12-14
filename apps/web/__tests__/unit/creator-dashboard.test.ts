import { describe, expect, it, vi } from 'vitest';
import { creatorPage, parseReport, reportTotals, statsFor } from '@/lib/v2/creator-dashboard';
import { readLivepeerPublications, readLivepeerPublicationsCount, type LivepeerPublication } from '@/lib/livepeer-publication';

vi.mock('@/lib/livepeer-publication', () => ({ readLivepeerPublications: vi.fn(), readLivepeerPublicationsCount: vi.fn() }));

const creator = 'a'.repeat(64);
const market = 'market.testnet';
const work = { publication_id: 'film', generation: 3, creator_id: creator, availability: 'ACTIVE' } as LivepeerPublication;
const row = { publication: 'film', generation: 3, tickets: 5, starts: 3, cards: 1, reversed: 2, settled: '99999999999999999999', pending: '500001' };
const data = { creator, market, asOfMs: Date.now(), items: [row] };

describe('Studio report', () => {
    it('validates scope, counts, decimal amounts and duplicate rows before display', () => {
        expect(parseReport(data, market, creator)).toEqual(data);
        for (const bad of [{ creator: 'other' }, { market: 'other' }, { asOfMs: 0 }, { items: [row, row] },
            ...[{ tickets: -1 }, { starts: 6 }, { reversed: 6 }, { cards: 6 }, { pending: 500 }, { settled: '1.1' }]
                .map(changes => ({ items: [{ ...row, ...changes }] }))]) {
            expect(() => parseReport({ ...data, ...bad }, market, creator)).toThrow();
        }
    });

    it('keeps recorded totals exact and never applies another generation or creator to a work', () => {
        expect(reportTotals([row, { ...row, publication: 'two', settled: '1' }])).toMatchObject({
            tickets: 10, starts: 6, cards: 2, reversed: 4, settled: '100000000000000000000', pending: '1000002',
        });
        expect(statsFor(data, work)).toEqual(row);
        for (const changes of [{ creator_id: 'other' }, { generation: 4 }, { publication_id: 'new' }]) {
            expect(statsFor(data, { ...work, ...changes })).toBeUndefined();
        }
    });

    it('can reach an older work beyond an empty first page, including suspended and taken-down listings', async () => {
        vi.mocked(readLivepeerPublicationsCount).mockResolvedValue(26);
        vi.mocked(readLivepeerPublications).mockResolvedValueOnce(Array.from({ length: 24 }, (_, i) => ({
            ...work, publication_id: 'other-' + i, creator_id: 'another',
        }))).mockResolvedValueOnce([{ ...work, availability: 'SALES_SUSPENDED' }, { ...work, publication_id: 'old', availability: 'TAKEDOWN' }]);
        expect(await creatorPage(creator, null)).toEqual({ items: [], next: 2 });
        const page = await creatorPage(creator, 2);
        expect(page.items.map(item => item.availability)).toEqual(['TAKEDOWN', 'SALES_SUSPENDED']);
        expect(page.next).toBeNull();
        expect(readLivepeerPublications).toHaveBeenCalledWith(0, 2);
        vi.mocked(readLivepeerPublications).mockResolvedValueOnce([]);
        await expect(creatorPage(creator, 2)).rejects.toThrow();
    });
});
