import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { CreatorDashboard } from '@/components/v2/CreatorDashboard';
import * as guide from '@/lib/v2/screening-guide';

const creator = '1'.repeat(64);
const work = { title: 'Encore', publication_id: 'film:1', creator_id: creator, generation: 1, price_usdc: '7500000', availability: 'ACTIVE' };
const details = vi.hoisted(() => vi.fn());
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@/components/v2/NearAuthV2Provider', () => ({
    useNearAuthV2: () => ({ config: { marketContractId: 'market.testnet', relayerUrl: 'https://relay.example' } }),
}));
vi.mock('@tanstack/react-query', () => ({
    useInfiniteQuery: () => ({ data: { pages: [{ items: [work] }] } }),
    useQuery: ({ queryKey }: { queryKey: string[] }) => queryKey[0] === 'screeningDetails' ? details() : { data: '0' },
}));

function render(tr = true) {
    return renderToStaticMarkup(createElement(CreatorDashboard, { creator, tr, select: vi.fn(), back: vi.fn(), report: null, setReport: vi.fn() }));
}

afterEach(() => {
    vi.restoreAllMocks();
    work.availability = 'ACTIVE';
});

it.each([true, false])('explains reversals and playback permissions outside report details (tr=%s)', tr => {
    details.mockReturnValue({ data: null });
    const report = { creator, market: 'market.testnet', asOfMs: 1000, withdrawn: '0', items: [
        { publication: work.publication_id, generation: 1, tickets: 4, starts: 2, reversed: 2, cards: 2, cardVoids: 1,
            gross: '12000000', refunded: '6000000', excluded: '6000000', vat: '0', commission: '0', pending: '0', settled: '0' },
    ] };
    const html = renderToStaticMarkup(createElement(CreatorDashboard, { creator, tr, select: vi.fn(), back: vi.fn(), report, setReport: vi.fn() }));
    const visible = html.split('<details')[0];
    expect(visible).toContain(tr ? '2 iade veya iptal' : 'Sales include 2 refunds or cancellations');
    expect(visible).toContain(tr ? 'Video açılmasa da' : 'even if the video never starts');
    expect(visible).toContain(tr ? 'Hesaplama bekleniyor' : 'Calculation pending');
    expect(visible).toContain(tr ? 'Kaldırılan eserler' : 'Removed screenings');
    expect(visible).toContain(tr ? 'Başarılı çekim kaydı yok' : 'No successful withdrawals recorded');
    expect(render(tr)).not.toContain(tr ? 'Hesaplama bekleniyor' : 'Calculation pending');
    const review = { ...report, items: [{ ...report.items[0], cardEarnings: 'review' as const }] };
    const warning = renderToStaticMarkup(createElement(CreatorDashboard, { creator, tr, select: vi.fn(), back: vi.fn(), report: review, setReport: vi.fn() }));
    expect(warning).toContain(tr ? 'İnceleme gerekiyor' : 'Review required');
    expect(warning).not.toContain(' USD<');
});

it('shows an empty card section when all tickets were purchased in USDC', () => {
    details.mockReturnValue({ data: null });
    const report = { creator, market: 'market.testnet', asOfMs: 1000, withdrawn: '0', items: [
        { publication: work.publication_id, generation: 1, tickets: 1, starts: 0, reversed: 0, cards: 0, cardVoids: 0,
            gross: '6000000', refunded: '0', excluded: '0', vat: '1000000', commission: '250000', pending: '4750000', settled: '0' },
    ] };
    const html = renderToStaticMarkup(createElement(CreatorDashboard, { creator, tr: true, select: vi.fn(), back: vi.fn(), report, setReport: vi.fn() }));
    expect(html).toContain('Henüz kartla bilet satılmadı.');
    expect(html).not.toContain('Hesaplama bekleniyor');
});

it('offers completion for a confirmed missing credit in either language, including paused works', () => {
    details.mockReturnValue({ data: null });
    expect(render()).toContain('Sanatçı adı eksik');
    expect(render()).toContain('Tanıtımı tamamla');
    work.availability = 'SALES_SUSPENDED';
    const html = render(false);
    expect(html).toContain('Sales paused');
    expect(html).toContain('Complete screening details');
});

it('accepts an artist name alone or a matching editorial credit', () => {
    details.mockReturnValue({ data: { name: 'Deniz' } });
    expect(render()).toContain('Düzenle');
    expect(render()).not.toContain('Tanıtımı tamamla');
    details.mockReturnValue({ data: null });
    const entry = { publication: work.publication_id, generation: 1 };
    vi.spyOn(guide, 'screeningInfo').mockReturnValue({
        artist: { creator, market: 'market.testnet', name: 'Deniz', works: [entry] }, work: entry,
    });
    expect(render()).not.toContain('Sanatçı adı eksik');
});

it('never mistakes loading or a failed refresh for missing details', () => {
    details.mockReturnValue({ data: null, isFetching: true });
    expect(render()).not.toContain('Tanıtımı tamamla');
    details.mockReturnValue({ data: null, isError: true });
    const html = render();
    expect(html).not.toContain('Sanatçı adı eksik');
    expect(html).toContain('Tekrar dene');
});

it('keeps removed screenings read-only', () => {
    details.mockReturnValue({ data: null });
    work.availability = 'TAKEDOWN';
    const html = render();
    expect(html).toContain('Kaldırıldı');
    expect(html).not.toMatch(/Tanıtımı tamamla|Düzenle|Gösterimi aç|Paylaş/);
});

it('offers the public link and share action without an artist name, including when sales are paused', () => {
    details.mockReturnValue({ data: null });
    const html = render();
    expect(html).toContain('href="/tickets/buy?publication=film%3A1"');
    expect(html).toContain('Paylaş');
    work.availability = 'SALES_SUSPENDED';
    expect(render(false)).toContain('Share');
});
