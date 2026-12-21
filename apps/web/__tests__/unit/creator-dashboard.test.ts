import { describe, expect, it, vi } from 'vitest';
import { creatorPage, parseReport, reportTotals, statsFor } from '@/lib/v2/creator-dashboard';
import { readMediaPublications, readMediaPublicationsCount, type MediaPublication } from '@/lib/media-publication';

vi.mock('@/lib/media-publication', () => ({ readMediaPublications: vi.fn(), readMediaPublicationsCount: vi.fn() }));

const creator = 'a'.repeat(64);
const market = 'market.testnet';
const work = { publication_id: 'film', generation: 3, creator_id: creator, availability: 'ACTIVE' } as MediaPublication;
const row = { publication: 'film', generation: 3, tickets: 5, starts: 3, cards: 1, reversed: 2, cardVoids: 1,
    gross: '23000000', refunded: '5000000', excluded: '0', vat: '3000000', commission: '750000', settled: '4750000', pending: '9500000' };
const data = { creator, market, asOfMs: Date.now(), withdrawn: '1000000', items: [row] };

describe('Studio report', () => {
    it('uses the verified subset of a mixed screening only to reconcile balances', () => {
        const line = { currency: 'USD', gross: 600, refunded: 0, vat: 100, fee: 25, commission: 25, share: 450 };
        const item = { ...row, cards: 2, cardVoids: 0, reversed: 1, cardEarnings: 'pending' as const, verifiedCardEarnings: [line] };
        const balance = { currency: 'USD', pending: 0, payable: 300, paid: 150, offset: 0, review: true };
        const snapshot = { ...data, items: [item], cardBalances: [balance] };
        const report = parseReport(snapshot, market, creator);
        expect(report.cardBalances).toEqual([balance]);
        expect(reportTotals(report.items).cardEarnings).toBe('pending');
        expect(() => parseReport({ ...snapshot, cardBalances: [{ ...balance, payable: 301 }] }, market, creator)).toThrow();
        expect(() => parseReport({ ...snapshot, items: [{ ...item, cardEarnings: [line] }] }, market, creator)).toThrow();
    });

    it('never mixes currencies or publishes partial card totals', () => {
        const line = { currency: 'GBP', gross: 400, refunded: 0, vat: 67, fee: 29, commission: 17, share: 287 };
        const paid = { ...row, cards: 2, cardVoids: 0, reversed: 1, cardEarnings: [line] };
        const usd = { ...line, currency: 'USD' };
        const balance = { currency: 'GBP', pending: 0, payable: 0, paid: 300, offset: 13, review: true };
        const snapshot = { ...data, items: [paid], cardBalances: [balance] };
        expect(parseReport(snapshot, market, creator)).toEqual(snapshot);
        const pending = { ...row, publication: 'other', cardEarnings: 'pending' as const };
        for (const changes of [{ payable: 99999 }, { currency: 'USD', payable: 287 }]) {
            const inflated = { ...balance, offset: 0, paid: 0, ...changes };
            expect(() => parseReport({ ...snapshot, items: [paid, pending], cardBalances: [inflated] }, market, creator)).toThrow();
        }
        for (const invalid of [[balance, balance], [{ ...balance, paid: 299 }], [{ ...balance, review: false }],
            [{ ...balance, payable: 1, paid: 299 }], [{ ...balance, currency: 'USD' }], [{ ...balance, offset: -1 }]]) {
            expect(() => parseReport({ ...snapshot, cardBalances: invalid }, market, creator)).toThrow();
        }
        expect(reportTotals([paid, { ...paid, cardEarnings: [usd] }]).cardEarnings).toEqual([line, usd]);
        expect(reportTotals([paid, paid]).cardEarnings).toMatchObject([{ gross: 800, fee: 58, share: 574 }]);
        expect(reportTotals([paid, row]).cardEarnings).toBe('pending');
        expect(reportTotals([paid, { ...row, cardEarnings: 'review' }]).cardEarnings).toBe('review');
        for (const invalid of [[line, line], [{ ...line, share: 288 }], [{ ...line, fee: -1 }], [{ ...line, currency: 'XXX' }], []]) {
            expect(() => parseReport({ ...data, items: [{ ...paid, cardEarnings: invalid }] }, market, creator)).toThrow();
        }
    });

    it('validates scope, counts, decimal amounts and duplicate rows before display', () => {
        expect(parseReport(data, market, creator)).toEqual(data);
        for (const bad of [{ creator: 'other' }, { market: 'other' }, { asOfMs: 0 }, { items: [row, row] },
            { withdrawn: -1 }, { withdrawn: undefined },
            ...[{ tickets: -1 }, { starts: 6 }, { reversed: 6 }, { cards: 6 }, { pending: 500 }, { settled: '1.1' },
                { cardVoids: 2 }, { reversed: 0 }, { reversed: 1 }, { cards: 4 }, { cards: 5 }, { gross: '23000001' }, { vat: -1 },
                { commission: undefined }, { refunded: '5.00' }, { excluded: '-1' }]
                .map(changes => ({ items: [{ ...row, ...changes }] }))]) {
            expect(() => parseReport({ ...data, ...bad }, market, creator)).toThrow();
        }
    });

    it('keeps recorded totals exact and never applies another generation or creator to a work', () => {
        expect(reportTotals([row, { ...row, publication: 'two', settled: '99999999999999999999', gross: '100000000000018249999' }])).toMatchObject({
            tickets: 10, starts: 6, cards: 2, reversed: 4, cardVoids: 2, settled: '100000000000004749999', pending: '19000000',
            gross: '100000000000041249999', refunded: '10000000', vat: '6000000', commission: '1500000', excluded: '0',
        });
        expect(statsFor(data, work)).toEqual(row);
        for (const changes of [{ creator_id: 'other' }, { generation: 4 }, { publication_id: 'new' }]) {
            expect(statsFor(data, { ...work, ...changes })).toBeUndefined();
        }
    });

    it('can reach an older work beyond an empty first page, including suspended and taken-down listings', async () => {
        vi.mocked(readMediaPublicationsCount).mockResolvedValue(26);
        vi.mocked(readMediaPublications).mockResolvedValueOnce(Array.from({ length: 24 }, (_, i) => ({
            ...work, publication_id: 'other-' + i, creator_id: 'another',
        }))).mockResolvedValueOnce([{ ...work, availability: 'SALES_SUSPENDED' }, { ...work, publication_id: 'old', availability: 'TAKEDOWN' }]);
        expect(await creatorPage(creator, null)).toEqual({ items: [], next: 2 });
        const page = await creatorPage(creator, 2);
        expect(page.items.map(item => item.availability)).toEqual(['TAKEDOWN', 'SALES_SUSPENDED']);
        expect(page.next).toBeNull();
        expect(readMediaPublications).toHaveBeenCalledWith(0, 2);
        vi.mocked(readMediaPublications).mockResolvedValueOnce([]);
        await expect(creatorPage(creator, 2)).rejects.toThrow();
    });
});
