import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { BuyTicket } from '@/components/v2/BuyTicket';
import { signInErrorMessage } from '@/components/v2/SignInPanel';
import * as offers from '@/lib/v2/ticket-offer';
import * as guide from '@/lib/v2/screening-guide';
import { MyTickets } from '@/components/v2/MyTickets';

vi.mock('next/image', () => ({ default: ({ src }: { src: string }) => createElement('img', { src, alt: '' }) }));
const state = vi.hoisted(() => ({
    signedIn: false,
    balanceError: false,
    accountReady: true,
    balance: '8000000',
    ownership: 'none' as 'none' | 'owned' | 'checking' | 'error',
    publication: { profile_id: 'paid-media-v1', profile_config_sha256: '1128da32be3187c804326ef68a3c4c5344b47fc956a09ee88f8c0779ea5f4c64', publication_id: 'job-abc', title: 'The Last Encore', price_usdc: '5000000', availability: 'ACTIVE', generation: 3 },
}));
vi.mock('@/components/v2/NearAuthV2Provider', () => ({
    usePlaybackStudio: () => ({ studio: undefined, checking: false }),
    useNearAuthV2: () => ({
        config: { marketContractId: 'market.testnet', paymentServiceUrl: 'https://pay.example', auth: { network: 'testnet' } },
        session: state.signedIn ? { status: 'signed_in', accountId: 'viewer.testnet', gateKeys: [] } : { status: 'signed_out' },
        pendingGates: [],
    }),
}));
vi.mock('@tanstack/react-query', () => ({
    useQueryClient: () => ({}),
    useQuery: ({ queryKey }: { queryKey: string[] }) => {
        if (queryKey[0] === 'v2Publication') return { data: state.publication };
        if (queryKey[0] === 'v2CheckoutTickets') return {
            data: { owned: state.ownership === 'owned' },
            isFetching: state.ownership === 'checking', isError: state.ownership === 'error',
        };
        if (queryKey[0] === 'v2AccountReady') return { data: state.accountReady };
        if (queryKey[0] === 'v2UsdcBalance') return { data: state.balanceError ? '1000000' : state.balance, isError: state.balanceError };
        return { data: {
            tickets: [{ ticket: { ticket_id: 'a'.repeat(64), publication_id: 'job-abc', status: 'purchased', rail: 'card', gross_usdc_micro: '0', card: { currency: 'USD', gross_minor: '1234' }, purchased_at_ms: '1791360000000' } }],
            publications: new Map([['job-abc', state.publication]]),
        } };
    },
}));
vi.mock('react', async (original) => ({
    ...await original<typeof import('react')>(),
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

afterEach(() => {
    state.signedIn = false;
    state.balanceError = false;
    state.accountReady = true;
    state.balance = '8000000';
    state.ownership = 'none';
    state.publication.availability = 'ACTIVE';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

it.each(['tr-TR', 'en'])('explains the card subtotal and the next step in %s', locale => {
    state.signedIn = true;
    vi.stubGlobal('navigator', { languages: [locale] });
    vi.spyOn(offers, 'CARD_RAIL', 'get').mockReturnValue('sandbox');
    vi.spyOn(offers, 'ticketOffer').mockReturnValue({ cryptoRail: false, cardPrice: '$5.00', price: '$5.00' });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    for (const label of locale === 'en'
        ? ['Subtotal', '$5.00', 'Continue to card payment', 'including any tax']
        : ['Ara toplam', '5,00 USD', 'Kartla ödemeye geç', 'vergiler dahil']) expect(html).toContain(label);
    expect(html).not.toMatch(/Pay \$5.00 by card|Kartla öde ·/);
});

it.each(['tr-TR', 'en'])('helps viewers recover from an invalid or missing screening in %s', locale => {
    vi.stubGlobal('navigator', { languages: [locale] });
    for (const publicationId of [null, 'wrong-id']) {
        const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId }));
        expect(html).toContain(locale === 'en' ? 'Check the link' : 'bağlantıyı kontrol et');
        expect(html).toContain('href="/tickets"');
        expect(html).not.toContain('instant-access-consent');
    }
});

it.each([false, true])('identifies the selected work before and after sign-in (%s)', (signedIn) => {
    state.signedIn = signedIn;
    vi.stubGlobal('navigator', { languages: ['en-GB'] });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain('The Last Encore');
    expect(html).toContain('5 USDC');
    expect(html).not.toContain('>job-abc<');
    expect(html).toContain(signedIn ? 'instant-access-consent' : 'Sign in with Google');
});

it.each([['en', 'Watch from My tickets'], ['tr-TR', 'Biletlerim’den izle']])('sends an owner to the library in %s', (locale, action) => {
    state.signedIn = true;
    state.ownership = 'owned';
    vi.stubGlobal('navigator', { languages: [locale] });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain(action);
    expect(html).toContain('href="/tickets"');
    expect(html).not.toMatch(/instant-access-consent|Buy for|Kartla öde|5 USDC/);
});

it.each([['checking', 'Checking your tickets'], ['error', 'Try again']] as const)('hides checkout during a ticket check or failure (%s)', (status, text) => {
    state.signedIn = true;
    state.ownership = status;
    vi.stubGlobal('navigator', { languages: ['en'] });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain(text);
    expect(html).not.toMatch(/instant-access-consent|Buy for/);
});

it('keeps the title and removal notice on a taken-down ticket without showing playback or a cover', () => {
    state.signedIn = true;
    state.publication.availability = 'TAKEDOWN';
    const html = renderToStaticMarkup(createElement(MyTickets));
    expect(html).toContain('The Last Encore');
    expect(html).toContain('can no longer be watched');
    expect(html).toContain('$12.34');
    expect(html).not.toContain('0 USDC');
    expect(html).toContain('AAAA-AAAA');
    expect(html).not.toContain('Not watched yet');
    expect(html).not.toContain('publication-covers');
    expect(html).not.toContain('>Watch<');
});

it.each([
    [['tr-TR', 'en'], 'Yeni bilet alınamıyor'],
    [['en-US', 'tr'], 'Tickets are unavailable'],
] as const)('uses the first language for the message but checks every language for availability (%j)', (languages, notice) => {
    vi.stubGlobal('navigator', { languages });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain('The Last Encore');
    expect(html).toContain(notice);
    expect(html).toContain('href="/tickets"');
    expect(html).not.toMatch(/USDC|Google|instant-access-consent/);
});

it('does not offer sign-in or a price for a suspended screening', () => {
    vi.stubGlobal('navigator', { languages: ['en'] });
    state.publication.availability = 'SALES_SUSPENDED';
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain('The Last Encore');
    expect(html).toContain('Tickets are unavailable');
    expect(html).not.toMatch(/USDC|Google|instant-access-consent/);
});

it('keeps the Turkish library reachable even when no new ticket is available', () => {
    vi.stubGlobal('navigator', { languages: ['tr-TR'] });
    const html = renderToStaticMarkup(createElement(MyTickets));
    expect(html).toContain('Biletlerim');
    expect(html).toContain('Google');
    expect(html).not.toContain('Connect');
});

it.each(['0', '8000000'])('keeps unprepared USDC accounts out of funding and checkout at balance %s', balance => {
    state.signedIn = true;
    state.accountReady = false;
    state.balance = balance;
    vi.stubGlobal('navigator', { languages: ['en'] });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain('Set up my USDC account');
    expect(html).not.toContain('Send test USDC');
    if (balance !== '0') expect(html).not.toContain('Buy for');
});

it('allows card checkout without account provisioning', () => {
    state.signedIn = true;
    state.accountReady = false;
    state.balance = '0';
    vi.stubGlobal('navigator', { languages: ['tr-TR'] });
    vi.spyOn(offers, 'CARD_RAIL', 'get').mockReturnValue('sandbox');
    vi.spyOn(offers, 'ticketOffer').mockReturnValue({ cryptoRail: false, cardPrice: '$5.00', price: '$5.00' });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain('Kartla ödemeye geç');
    expect(html).not.toMatch(/USDC|hesabımı hazırla/);
});

it('does not ask for funding based on a stale balance after a failed refresh', () => {
    state.signedIn = true;
    state.balanceError = true;
    vi.stubGlobal('navigator', { languages: ['en'] });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain('Balance unavailable');
    expect(html).not.toContain('too low');
});

it('keeps retry guidance in Turkish when sign-in is limited', () => {
    expect(signInErrorMessage('rate_limited', true)).toContain('bir dakika');
    expect(signInErrorMessage('identity_limit_reached', true)).toContain('yarın');
    expect(signInErrorMessage('daily_limit_reached', true)).toContain('yarın');
});

it('offers sharing and viewing terms even before editorial details are supplied', () => {
    vi.stubGlobal('navigator', { languages: ['en'] });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain('Share');
    expect(html).toContain('How your ticket works');
    expect(html).not.toMatch(/<video|Watch trailer|<dialog/);
});

it('does not promote a taken-down work or let visitors share it', () => {
    state.publication.availability = 'TAKEDOWN';
    vi.stubGlobal('navigator', { languages: ['tr-TR'] });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain('Gösterim kaldırıldı');
    expect(html).not.toMatch(/Paylaş|Fragman|publication-covers|Google|USDC/);
});

it('shows Turkish viewing terms without an unavailable price or checkout button', () => {
    vi.stubGlobal('navigator', { languages: ['tr-TR'] });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    expect(html).toContain('Bilet nasıl işler?');
    expect(html).toContain('Paylaş');
    expect(html).not.toMatch(/USDC|Google|instant-access-consent/);
});

it('shows approved credits and a trailer control without fetching any video on page load', () => {
    vi.stubGlobal('navigator', { languages: ['tr-TR'] });
    const work = {
        publication: 'job-abc', generation: 3, trailer: 'https://youtu.be/abcdeFGH_12', year: 2025, durationMinutes: 54,
        synopsis: { en: 'An evening in the mountains.', tr: 'Dağlarda bir akşam.' },
        genre: { en: 'Documentary', tr: 'Belgesel' },
    };
    vi.spyOn(guide, 'screeningInfo').mockReturnValue({
        artist: { name: 'Example Artist', market: 'market.testnet', creator: 'artist.testnet', works: [work] }, work,
    });
    const html = renderToStaticMarkup(createElement(BuyTicket, { publicationId: 'job-abc' }));
    for (const value of ['Belgesel', '54 dk', 'Example Artist', 'Dağlarda bir akşam.', 'Fragmanı izle']) expect(html).toContain(value);
    expect(html).not.toMatch(/<iframe|<video|abcdeFGH_12/);
    expect(html).not.toContain('playback-tokens');
});

it('formats the displayed card amount for the Turkish ticket holder', () => {
    state.signedIn = true;
    vi.stubGlobal('navigator', { languages: ['tr-TR'] });
    const html = renderToStaticMarkup(createElement(MyTickets));
    expect(html).toContain('12,34 USD');
    expect(html).not.toContain('$12.34');
});

it('explains temporary sign-in failures in both languages without exposing backend details', () => {
    expect(signInErrorMessage('dependency_unavailable', true)).toContain('geçici');
    expect(signInErrorMessage('rpc_unavailable')).toContain('temporarily');
    expect(signInErrorMessage('ckd_already_requested', true)).toContain('yeniden giriş');
    expect(signInErrorMessage('ckd_already_requested')).toContain('sign in again');
    expect(signInErrorMessage('raw private error')).not.toContain('private');
});
