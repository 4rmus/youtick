import { describe, expect, it, vi } from 'vitest';
import candidate, { StreamControl } from './candidate';
import { LivepeerControl } from './index';
import type { Env } from './env';

describe('isolated Stream Bridge candidate', () => {
    const env: Env = {
        CF_VERSION_METADATA: { id: 'local', tag: 'candidate', timestamp: '2026-12-17T00:00:00Z' },
        NEAR_NETWORK: 'testnet', MARKET_PROTOCOL: 'v2', MARKET_CONTRACT_ID: 'market.testnet',
        MEDIA_BRIDGE_ENABLED: 'true', MEDIA_PROVIDER_STREAM_ENABLED: 'true',
        MEDIA_OPERATOR_MUTATIONS_ENABLED: 'true', MEDIA_PROVIDER_MUTATIONS_ENABLED: 'true',
        MEDIA_NEW_UPLOADS_ENABLED: 'true', MEDIA_PLAYBACK_ISSUANCE_ENABLED: 'true',
        MARKET_V2_RELEASE_ENABLED: 'true', STREAM_CONTROL: { get: vi.fn() } as unknown as DurableObjectNamespace,
    };
    it('shares the implementation but never trusts inherited activation settings', async () => {
        expect(StreamControl).toBe(LivepeerControl);
        const response = await candidate.fetch(new Request('https://candidate.invalid/__health'), env);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            service: 'stream-bridge', stage: 'DISABLED', versionId: 'local', streamConfigured: false,
            operatorMutationEnabled: false, providerMutationEnabled: false, newUploadReady: false,
            playbackReady: false, controlPlaneReady: false, webhookQueueReady: false,
        });
    });

    it('exposes no writes, dispatchers or empty operator ledger as release evidence', async () => {
        expect(Object.keys(candidate)).toEqual(['fetch']);
        for (const path of ['/v1/operations/queue-status', '/v1/operations/operator-reconciliation',
            '/v1/upload-intents', '/v1/stream-webhooks', '/v3/playback-tokens', '/v1/payments/assets']) {
            for (const method of ['GET', 'POST']) {
                const request = new Request('https://candidate.invalid' + path, { method });
                expect((await candidate.fetch(request, env)).status).toBe(404);
            }
        }
        expect(env.STREAM_CONTROL!.get).not.toHaveBeenCalled();
    });
});
