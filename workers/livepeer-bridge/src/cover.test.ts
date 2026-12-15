import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import handler from './index';
import { STREAM_PROFILE_HASH } from './media-provider';
import { createStreamKeys, rpcValue, streamBackend, streamEnv, type StreamKeys } from './stream-test-harness';
import { STREAM_TEST_VALUES } from './stream-test-fixtures';

const COVER_URL = 'https://bridge.youtick.test/v1/publication-covers/job-001/1';
let keys: StreamKeys;
beforeAll(async () => { keys = await createStreamKeys(); });
beforeEach(() => { vi.stubGlobal('caches', createCache()); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// Honors Cache-Control max-age like the Workers Cache API, so visibility expiry is observable.
function createCache() {
    const entries = new Map<string, { response: Response; expiresAtMs: number }>();
    return {
        default: {
            match: vi.fn(async (request: Request) => {
                const entry = entries.get(request.url);
                return entry && entry.expiresAtMs > Date.now() ? entry.response.clone() : undefined;
            }),
            put: vi.fn(async (request: Request, response: Response) => {
                const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get('Cache-Control') || '')?.[1] ?? 0);
                entries.set(request.url, { response: response.clone(), expiresAtMs: Date.now() + maxAge * 1_000 });
            }),
            delete: vi.fn(async (request: Request) => entries.delete(request.url)),
        },
    };
}


async function setup() {
    const backend = await streamBackend(keys);
    const publication = {
        publication_id: 'job-001', availability: 'ACTIVE', generation: 1, playback_id: STREAM_TEST_VALUES.UID,
        profile_id: 'paid-media-v1', profile_config_sha256: STREAM_PROFILE_HASH,
    };
    const rpc = vi.fn(() => rpcValue(publication));
    backend.state.rpc = rpc;
    vi.stubGlobal('fetch', backend.fetch);
    const env = streamEnv(keys);
    return { publication, rpc, backend, env, get: () => handler.fetch(new Request(COVER_URL), env) };
}

describe('Stream publication cover', () => {
    it('serves a JPEG without exposing a credential and rechecks visibility after 30 seconds', async () => {
        const { publication, rpc, backend, get } = await setup();
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        const response = await get();
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('image/jpeg');
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(backend.state.thumbnail);
        publication.availability = 'TAKEDOWN';
        expect((await get()).status).toBe(200);
        expect(rpc).toHaveBeenCalledTimes(1);
        vi.mocked(Date.now).mockReturnValue(now + 31_000);
        expect((await get()).status).toBe(404);
        expect(rpc).toHaveBeenCalledTimes(2);
    });

    it.each([{ availability: 'TAKEDOWN' }, { generation: 2 }, { profile_config_sha256: '0'.repeat(64) }])(
        'rejects an unavailable or non-Stream cover %o', async fields => {
            const { publication, get } = await setup();
            Object.assign(publication, fields);
            expect((await get()).status).toBe(404);
        },
    );

    it('limits cache misses before any provider reads', async () => {
        const { env, rpc, get } = await setup();
        env.PUBLIC_BETA_RATE_LIMITER = { limit: async () => ({ success: false }) } as RateLimit;
        expect((await get()).status).toBe(429);
        expect(rpc).not.toHaveBeenCalled();
    });
});
