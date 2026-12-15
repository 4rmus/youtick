import { afterEach, describe, expect, it, vi } from 'vitest';

const KEYS = [
    'NEXT_PUBLIC_NEAR_NETWORK',
    'NEXT_PUBLIC_MARKET_CONTRACT_ID',
    'NEXT_PUBLIC_USDC_CONTRACT_ID',
    'NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1',
    'NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL',
    'NEXT_PUBLIC_ENABLE_CURRENT_CATALOG',
    'NEXT_PUBLIC_MARKET_READ_MODEL_URL',
    'NEXT_PUBLIC_V2_MEDIA_PROFILE',
    'NEXT_PUBLIC_STREAM_CUSTOMER_CODE',
] as const;

function clearEnv() { for (const key of KEYS) delete process.env[key]; }

describe('Stream-only configuration', () => {
    afterEach(() => { vi.resetModules(); clearEnv(); });

    it('fails closed without explicit market contract', async () => {
        clearEnv();
        await expect(import('@/lib/constants')).rejects.toThrow('NEXT_PUBLIC_MARKET_CONTRACT_ID is required');
    });

    it('keeps uploads off even when the retired V1 switch is set', async () => {
        clearEnv();
        process.env.NEXT_PUBLIC_MARKET_CONTRACT_ID = 'market.testnet';
        process.env.NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1 = 'true';
        const { FEATURE_FLAGS } = await import('@/lib/constants');
        expect(FEATURE_FLAGS).toEqual({ enableStream: false, enableDerivedReadModel: false, enableCurrentCatalog: false });
    });

    it('selects the V2 media profile: off by default, stream only with a valid customer code', async () => {
        clearEnv();
        process.env.NEXT_PUBLIC_MARKET_CONTRACT_ID = 'market.testnet';
        const defaults = await import('@/lib/constants');
        expect(defaults.V2_MEDIA_CONFIG).toEqual({ profile: 'off', streamCustomerCode: '' });
        vi.resetModules();
        process.env.NEXT_PUBLIC_V2_MEDIA_PROFILE = 'stream';
        process.env.NEXT_PUBLIC_STREAM_CUSTOMER_CODE = '7v4my51gigdqb5jn';
        const stream = await import('@/lib/constants');
        expect(stream.V2_MEDIA_CONFIG).toEqual({ profile: 'stream', streamCustomerCode: '7v4my51gigdqb5jn' });
        vi.resetModules();
        process.env.NEXT_PUBLIC_STREAM_CUSTOMER_CODE = '';
        await expect(import('@/lib/constants')).rejects.toThrow('NEXT_PUBLIC_STREAM_CUSTOMER_CODE is required');

        const { resolveV2MediaConfig } = defaults;
        expect(resolveV2MediaConfig({ profile: '', customerCode: 'abcdefgh' })).toEqual({ profile: 'off', streamCustomerCode: 'abcdefgh' });
        for (const profile of ['legacy', 'Stream', 'studio', 'cloudflare-stream']) {
            expect(() => resolveV2MediaConfig({ profile, customerCode: 'abcdefgh' })).toThrow('must be off or stream');
        }
        for (const customerCode of ['abc', 'ABCDEFGH', 'abcd-efgh', 'customer-abcdefgh', 'a'.repeat(65), 'abcdefgh.cloudflarestream.com']) {
            expect(() => resolveV2MediaConfig({ profile: 'stream', customerCode })).toThrow('8 to 64 lowercase letters or digits');
        }
    });

    it('requires an exact HTTPS read-model origin only when its gate is enabled', async () => {
        clearEnv();
        process.env.NEXT_PUBLIC_MARKET_CONTRACT_ID = 'market.testnet';
        process.env.NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL = 'true';
        await expect(import('@/lib/constants')).rejects.toThrow(
            'NEXT_PUBLIC_MARKET_READ_MODEL_URL is required',
        );
        vi.resetModules();
        process.env.NEXT_PUBLIC_MARKET_READ_MODEL_URL = 'http://read.test';
        await expect(import('@/lib/constants')).rejects.toThrow(
            'NEXT_PUBLIC_MARKET_READ_MODEL_URL must be an HTTPS origin',
        );
    });
});
