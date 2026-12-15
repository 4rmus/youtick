import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { isScreenPreview } from '@/lib/v2/config';
import { PreviewScreen } from '@/components/v2/PreviewScreen';
import V2Layout from '@/app/(site)/(viewer)/(v2)/layout';
import InvitePage from '@/app/(site)/(viewer)/(v2)/invite/page';

const locale = vi.hoisted(() => ({ turkish: false }));
const host = vi.hoisted(() => vi.fn());
vi.mock('next/headers', () => ({ headers: async () => ({ get: host }) }));
vi.mock('@/hooks/useBrowserLanguages', () => ({ useBrowserLanguages: () => locale }));
vi.mock('next/image', () => ({ default: () => null }));
afterEach(() => vi.unstubAllEnvs());

it('only provides examples for the three requested screens in a Preview testnet build', () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://preview.youtick.net');
    vi.stubEnv('NEXT_PUBLIC_NEAR_NETWORK', 'testnet');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2', 'false');
    for (const path of ['/tickets', '/tickets/buy', '/studio']) expect(isScreenPreview(path)).toBe(true);
    for (const path of ['/invite', '/discover', '/tickets/cover', '/tickets/anything']) expect(isScreenPreview(path)).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_NEAR_NETWORK', 'mainnet');
    expect(isScreenPreview('/tickets')).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_NEAR_NETWORK', 'testnet');
    for (const origin of ['', 'https://youtick.net', 'https://app.youtick.net', 'https://preview.youtick.net.example']) {
        vi.stubEnv('NEXT_PUBLIC_APP_URL', origin);
        expect(isScreenPreview('/tickets')).toBe(false);
    }
});

it('requires the exact Preview host and leaves invitation acceptance protected', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://preview.youtick.net');
    vi.stubEnv('NEXT_PUBLIC_NEAR_NETWORK', 'testnet');
    vi.stubEnv('NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2', 'false');
    host.mockReturnValue('app.youtick.net');
    await expect(V2Layout({ children: 'example' })).rejects.toThrow(/404/);
    host.mockReturnValue('preview.youtick.net');
    await expect(V2Layout({ children: 'example' })).resolves.toBe('example');
    await expect(InvitePage({ searchParams: Promise.resolve({}) })).rejects.toThrow(/404/);
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.youtick.net');
    await expect(V2Layout({ children: 'example' })).rejects.toThrow(/404/);
});

it.each([true, false])('renders localized, non-transactional screens without an auth or query provider (tr=%s)', tr => {
    locale.turkish = tr;
    const render = (screen: 'tickets' | 'buy' | 'studio') => {
        const html = renderToStaticMarkup(createElement(PreviewScreen, { screen }));
        expect(html).toContain(tr ? 'Örnek veriler' : 'Sample data');
        expect(html).not.toMatch(/<form|type="file"|type="submit"|<iframe|<video|<script/);
        return html;
    };
    const tickets = render('tickets');
    expect(tickets).toContain(tr ? 'Kartla ödeme ve iade' : 'Card payment and refunds');
    expect(tickets).toContain(tr ? 'İlk oynatmada' : 'Starting playback');
    const buy = render('buy');
    expect(buy).toContain(tr ? 'Ara toplam' : 'Subtotal');
    expect(buy).toContain(tr ? 'Kartla ödemeye geç' : 'Continue to card payment');
    expect(buy).toContain(tr ? '14 gün' : '14 days');
    expect(buy).toMatch(/<button[^>]*disabled/);
    const studio = render('studio');
    expect(studio).toContain('id="studio-title"');
    expect(studio).toContain('id="studio-price"');
    expect(studio).toMatch(/<button[^>]*disabled/);
    expect(studio).toContain(tr ? 'İlk oynatma izni verilen biletler' : 'Tickets approved for first playback');
});
