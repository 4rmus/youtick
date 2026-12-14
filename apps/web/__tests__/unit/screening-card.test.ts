import { afterEach, expect, it, vi } from 'vitest';
import { readPublicScreening } from '@/lib/v2/screening-card';
import type { V2Config } from '@/lib/v2/config';

const config = { marketContractId: 'v2.testnet', relayerUrl: 'https://relay.example', bridgeUrl: 'https://bridge.example' } as V2Config;
const item = { publication_id: 'film:1', title: 'Gece Konseri', generation: 3, availability: 'ACTIVE',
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
