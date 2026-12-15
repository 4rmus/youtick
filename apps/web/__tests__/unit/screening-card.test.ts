import { STREAM_PROFILE } from '../../../../protocol/paid-media-v1/stream';
import { afterEach, expect, it, vi } from 'vitest';
import { readPublicScreening, screeningCard } from '@/lib/v2/screening-card';
import { GET } from '@/app/(site)/(viewer)/(v2)/tickets/cover/route';
import type { V2Config } from '@/lib/v2/config';

vi.mock('@/lib/constants', async original => ({
    ...await original<typeof import('@/lib/constants')>(),
    APP_CONFIG: { publicAppUrl: 'https://app.example', mediaBridgeUrl: 'https://bridge.example' },
}));

const config = { marketContractId: 'v2.testnet', relayerUrl: 'https://relay.example', bridgeUrl: 'https://bridge.example' } as V2Config;
vi.mock('@/lib/v2/config', () => ({ v2Config: () => config }));
const item = { ...STREAM_PROFILE, publication_id: 'film:1', title: 'Gece Konseri', generation: 3, availability: 'ACTIVE',
    creator_id: 'a'.repeat(64), playback_id: 'private-stream', price_usdc: '7500000', published_at_ms: 123456789 };
const rpc = (value: unknown) => Response.json({ result: { result: [...new TextEncoder().encode(JSON.stringify(value))] } });
const requestHeaders = new Headers({ 'cf-connecting-ip': '192.0.2.1', 'x-forwarded-host': 'other.example' });

afterEach(() => vi.unstubAllGlobals());

it('reads the requested public work at finality from the configured V2 market', async () => {
    const fetcher = vi.fn().mockResolvedValue(rpc(item));
    vi.stubGlobal('fetch', fetcher);
    const work = await readPublicScreening(config, 'film:1', requestHeaders);
    expect(work?.title).toBe(item.title);
    const { params } = JSON.parse(fetcher.mock.calls[0][1].body);
    expect(params).toMatchObject({ account_id: 'v2.testnet', finality: 'final', method_name: 'get_publication' });
    expect(JSON.parse(atob(params.args_base64))).toEqual({ publication_id: 'film:1' });
});

it.each([null, { ...item, availability: 'TAKEDOWN' }, { ...item, availability: 'UNKNOWN' },
    { ...item, publication_id: 'other' }, { ...item, generation: 0 }, { ...item, title: '' }])('withholds unavailable or mismatched works (%#)', async value => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(rpc(value)));
    expect(await readPublicScreening(config, 'film:1', requestHeaders)).toBeNull();
});

it('skips malformed IDs and closed V2 routes without contacting any service', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    for (const id of [null, 'a'.repeat(129), 'a/b', 'film?other=1']) expect(await readPublicScreening(config, id, requestHeaders)).toBeNull();
    expect(await readPublicScreening(null, 'film:1', requestHeaders)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
});

it('uses the published credit, synopsis and versioned cover without private data', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(rpc(item)).mockResolvedValueOnce(Response.json({
        name: 'Deniz Kaya', synopsis: 'Akustik\n bir gece.', bio: 'Not the synopsis', cover: true, trailer: null, revision: 4,
    }));
    vi.stubGlobal('fetch', fetcher);
    const card = await screeningCard(config, 'film:1', requestHeaders);
    const image = 'https://app.example/tickets/cover?publication=film%3A1&generation=3&revision=4';
    expect(card.openGraph).toMatchObject({ title: 'Gece Konseri · Deniz Kaya', description: 'Akustik bir gece.',
        url: 'https://app.example/tickets/buy?publication=film%3A1', images: [{ url: image }] });
    expect(card.twitter).toMatchObject({ card: 'summary_large_image', images: [{ url: image }] });
    expect(JSON.stringify(card)).not.toMatch(/private-stream|other.example|Not the synopsis|7500000|a{64}/);
    expect(fetcher.mock.calls[1][1].headers).toEqual({ Origin: 'https://app.example' });
});

it('uses the video cover and localized fallback when artist details are unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(rpc({ ...item, availability: 'SALES_SUSPENDED' }))
        .mockResolvedValueOnce(new Response(null, { status: 503 })));
    const card = await screeningCard(config, 'film:1', new Headers({ 'accept-language': 'tr-TR,en' }));
    expect(card.openGraph).toMatchObject({ title: item.title, description: expect.stringContaining('satış'),
        images: [{ url: 'https://bridge.example/v1/publication-covers/film%3A1/3' }] });
});

it('omits the social card on takedown and does not query the artist service', async () => {
    const fetcher = vi.fn().mockResolvedValue(rpc({ ...item, availability: 'TAKEDOWN' }));
    vi.stubGlobal('fetch', fetcher);
    expect(await screeningCard(config, 'film:1', requestHeaders)).toEqual({});
    expect(fetcher).toHaveBeenCalledOnce();
});

it('serves a public JPEG to a crawler without an Origin, scoped to the published revision', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(rpc(item)).mockResolvedValueOnce(new Response(new Uint8Array([255, 216, 255]), {
        headers: { 'Content-Type': 'image/jpeg' },
    }));
    vi.stubGlobal('fetch', fetcher);
    const response = await GET(new Request('https://app.example/tickets/cover?publication=film%3A1&generation=3&revision=4'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect(fetcher.mock.calls[1][0]).toBe('https://relay.example/v1/screening?market=v2.testnet&creator=' + item.creator_id
        + '&publication=film%3A1&generation=3&asset=cover&revision=4');
    expect(fetcher.mock.calls[1][1].headers).toEqual({ Origin: 'https://app.example' });
});

it.each([{ ...item, availability: 'TAKEDOWN' }, { ...item, generation: 8 }])('rejects a removed or superseded cover (%#)', async value => {
    const fetcher = vi.fn().mockResolvedValue(rpc(value));
    vi.stubGlobal('fetch', fetcher);
    expect((await GET(new Request('https://app.example/tickets/cover?publication=film%3A1&generation=3&revision=4'))).status).toBe(404);
    expect(fetcher).toHaveBeenCalledOnce();
});

it('keeps a long synopsis readable and uses the video cover when no artist cover was selected', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(rpc(item)).mockResolvedValueOnce(Response.json({
        name: 'Deniz', synopsis: '🎬'.repeat(190), cover: false, revision: 5, trailer: null, bio: '',
    })));
    const card = await screeningCard(config, 'film:1', requestHeaders);
    expect(card.description).toBe('🎬'.repeat(179) + '…');
    expect(card.openGraph?.images).toEqual([{ url: 'https://bridge.example/v1/publication-covers/film%3A1/3', alt: 'Gece Konseri · Deniz' }]);
});

it('never serves an error page as an artist cover', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(rpc(item)).mockResolvedValueOnce(new Response('unavailable')));
    const response = await GET(new Request('https://app.example/tickets/cover?publication=film%3A1&generation=3&revision=4'));
    expect(response.status).toBe(404);
});
