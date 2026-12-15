import { STREAM_PROFILE } from '../../../../protocol/paid-media-v1/stream';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MediaPublication } from '@/lib/media-publication';

vi.mock('next/image', () => ({ default: () => null }));

const near = vi.hoisted(() => ({ view: vi.fn() }));
vi.mock('@/lib/near', () => ({ getProvider: () => ({}), viewContract: near.view }));
const publication = { ...STREAM_PROFILE, publication_id: 'new-video', creator_id: 'creator.testnet', title: 'My video',
    generation: 1, price_usdc: '2000000', playback_id: 'playback_new', availability: 'ACTIVE',
    published_at_ms: 1_785_600_000_103, source_block_height: 103 };
const page = { schema: 'youtick.publications.v1', network: 'testnet', contract_id: 'public-video.testnet',
    watermark: { block_height: 103, block_hash: 'block_hash_000000000000000000000103' }, items: [publication], next_cursor: null };

beforeEach(() => {
    vi.resetModules();
    for (const [key, value] of Object.entries({
        NEXT_PUBLIC_NEAR_NETWORK: 'testnet', NEXT_PUBLIC_VIDEO_ENVIRONMENT: 'public-testnet',
        NEXT_PUBLIC_MARKET_CONTRACT_ID: 'public-video.testnet', NEXT_PUBLIC_ACCESS_CONTRACT_ID: 'public-access.testnet',
        NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL: 'true', NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1: 'true',
        NEXT_PUBLIC_MARKET_READ_MODEL_URL: 'https://read-public.test',
    })) vi.stubEnv(key, value);
    near.view.mockReset().mockImplementation(async (_provider, _contract, method) => method === 'get_publications_count' ? 1 : [publication]);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('offers no wallet fallback without V2', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(page)));
    const { fetchDiscoverPage } = await import('@/hooks/useAllVideos');
    const { VideoCard } = await import('@/components/VideoCard');
    const result = await fetchDiscoverPage({ source: 'auto' });
    expect(result.publications[0].title).toBe('My video');
    const html = renderToStaticMarkup(React.createElement(VideoCard, { publication: result.publications[0] }));
    expect(html).toBe('');
    expect(near.view).not.toHaveBeenCalled();
});

it('discards an old Market response and falls back to canonical publications', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...page, contract_id: 'old-beta.testnet' })));
    const { fetchDiscoverPage } = await import('@/hooks/useAllVideos');
    expect((await fetchDiscoverPage({ source: 'auto' })).publications[0].publication_id).toBe('new-video');
    expect(near.view.mock.calls.every((call) => call[1] === 'public-video.testnet')).toBe(true);
    expect(near.view).toHaveBeenCalledTimes(2);
});

it('aborts a stalled initial request after 2500 ms and uses the same NEAR fallback', async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        expect(ms).toBe(2500);
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
    });
    vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('timeout', 'TimeoutError')));
    })));
    const { fetchDiscoverPage } = await import('@/hooks/useAllVideos');
    const result = fetchDiscoverPage({ source: 'auto' });
    await vi.advanceTimersByTimeAsync(2500);
    expect((await result).publications[0].publication_id).toBe('new-video');
    expect(near.view).toHaveBeenCalledTimes(2);
});


it('sends a V2 Discover card to the NEAR Auth ticket page, not the wallet watch page', async () => {
    vi.doMock('@/lib/v2/config', () => ({ v2Config: () => ({ marketContractId: 'market-v2.testnet', paymentServiceUrl: 'https://pay.example' }) }));
    const { VideoCard } = await import('@/components/VideoCard');
    const html = renderToStaticMarkup(React.createElement(VideoCard, { publication: publication as unknown as MediaPublication }));
    expect(html).toContain('href="/tickets/buy?publication=new-video"');
    expect(html).not.toContain('/watch?job=');
    expect(html).not.toContain('USDC');
    const card = (languages: string[]) => renderToStaticMarkup(React.createElement(VideoCard, { publication: publication as MediaPublication, languages }));
    expect(card(['en'])).toContain('2 USDC');
    expect(card(['tr-TR'])).toContain('Yeni bilet alınamıyor');
    expect(card(['en', 'tr'])).not.toContain('USDC');
    const lead = renderToStaticMarkup(React.createElement(VideoCard, { publication: publication as MediaPublication, languages: ['tr-TR'], lead: true }));
    expect(lead).toContain('Gösterimi incele');
    expect(lead).toContain('href="/tickets/buy?publication=new-video"');
    expect(lead).not.toMatch(/<video|USDC/);
    vi.doUnmock('@/lib/v2/config');
});
