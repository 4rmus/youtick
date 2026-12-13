import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { BuyTicket } from '@/components/v2/BuyTicket';
import { MyTickets } from '@/components/v2/MyTickets';

vi.mock('next/image', () => ({ default: ({ src }: { src: string }) => createElement('img', { src, alt: '' }) }));
const state = vi.hoisted(() => ({
    signedIn: false,
    publication: { publication_id: 'job-abc', title: 'The Last Encore', price_usdc: '5000000', availability: 'ACTIVE', generation: 3 },
}));
vi.mock('@/components/v2/NearAuthV2Provider', () => ({
    useNearAuthV2: () => ({
        config: { marketContractId: 'market.testnet', paymentServiceUrl: 'https://pay.example', auth: { network: 'testnet' } },
        session: state.signedIn ? { status: 'signed_in', accountId: 'viewer.testnet', gateKeys: [] } : { status: 'signed_out' },
        pendingGates: [],
    }),
}));
vi.mock('@tanstack/react-query', () => ({
    useQuery: ({ queryKey }: { queryKey: string[] }) => {
        if (queryKey[0] === 'v2Publication') return { data: state.publication };
        if (queryKey[0] === 'v2UsdcBalance') return { data: '8000000' };
        return { data: {
            tickets: [{ ticket: { ticket_id: 'test', publication_id: 'job-abc', status: 'purchased', rail: 'card', gross_usdc_micro: '5000000', purchased_at_ms: '1791360000000' } }],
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
    state.publication.availability = 'ACTIVE';
    vi.unstubAllGlobals();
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

it('keeps the title and removal notice on a taken-down ticket without showing playback or a cover', () => {
    state.signedIn = true;
    state.publication.availability = 'TAKEDOWN';
    const html = renderToStaticMarkup(createElement(MyTickets));
    expect(html).toContain('The Last Encore');
    expect(html).toContain('can no longer be watched');
    expect(html).not.toContain('Not watched yet');
    expect(html).not.toContain('publication-covers');
    expect(html).not.toContain('>Watch<');
});
