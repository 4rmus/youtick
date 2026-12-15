import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
    query: vi.fn(),
    viewContract: vi.fn(),
}));

vi.mock('@/lib/constants', () => ({
    APP_CONFIG: { mediaBridgeUrl: 'https://bridge.youtick.net' },
    GAS_CONSTANTS: { mediumGas: 100_000_000_000_000n },
    NEAR_CONFIG: {
        marketContractId: 'market.testnet',
        usdcContractId: 'usdc.testnet',
    },
}));

vi.mock('@/lib/near', () => ({
    getProvider: () => ({ query: state.query }),
    viewContract: state.viewContract,
}));

const ASSET = {
    asset_id: 'nep141:base-usdc.omft.near',
    network: 'base',
    symbol: 'USDC',
    decimals: 6,
    contract_address: '0x8335',
};

function quoteResponse(input: {
    signature?: string;
    depositAddress?: string;
    amountOut?: string;
    dry?: boolean;
} = {}) {
    const amountOut = input.amountOut || '2000000';
    const dry = input.dry ?? false;
    return {
        schema: 'youtick.payment-quote.v1',
        purpose: { type: 'ticket', publication_id: 'job-001' },
        amount_out_usdc: amountOut,
        origin_asset: ASSET,
        destination_asset_id: 'nep141:usdc.testnet',
        quote_response: {
            signature: input.signature || 'signed-quote-1',
            quoteRequest: {
                dry,
                swapType: 'EXACT_OUTPUT',
                slippageTolerance: 100,
                originAsset: ASSET.asset_id,
                depositType: 'ORIGIN_CHAIN',
                destinationAsset: 'nep141:usdc.testnet',
                amount: amountOut,
                refundTo: '0xrefund',
                refundType: 'ORIGIN_CHAIN',
                recipient: 'buyer.testnet',
                recipientType: 'DESTINATION_CHAIN',
            },
            quote: {
                amountIn: '2020000',
                amountOut,
                ...(input.depositAddress ? { depositAddress: input.depositAddress } : {}),
            },
        },
    };
}

async function loadModule(mode: 'off' | 'preview' | 'live' = 'live') {
    process.env.NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE = mode;
    process.env.NEXT_PUBLIC_PAYMENT_GAS_RESERVE_YOCTO = '1000';
    vi.resetModules();
    return import('@/lib/multi-asset-payments');
}

describe('multi-asset payment core', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        localStorage.clear();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        delete process.env.NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE;
        delete process.env.NEXT_PUBLIC_PAYMENT_GAS_RESERVE_YOCTO;
    });

    it('uses the Worker schema and forces preview quotes to stay dry', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(new Response(JSON.stringify({
                schema: 'youtick.payment-assets.v1',
                mode: 'preview',
                destination_asset_id: 'nep141:usdc.testnet',
                assets: [ASSET],
            })))
            .mockResolvedValueOnce(new Response(JSON.stringify(quoteResponse({ dry: true }))))
            .mockResolvedValueOnce(new Response(JSON.stringify({
                schema: 'youtick.payment-status.v1',
                status: 'PROCESSING',
                updated_at: '2026-08-08T10:00:00.000Z',
                quote_response: quoteResponse({ depositAddress: '0xdeposit' }).quote_response,
                swap_details: {},
            })));
        vi.stubGlobal('fetch', fetchMock);
        const payments = await loadModule('preview');

        await expect(payments.listPaymentAssets()).resolves.toMatchObject({ assets: [ASSET] });
        await expect(payments.requestPaymentQuote({
            accountId: 'buyer.testnet',
            originAssetId: ASSET.asset_id,
            refundAddress: '0xrefund',
            purpose: { type: 'ticket', publication_id: 'job-001' },
            dry: false,
        })).resolves.toMatchObject({ amount_out_usdc: '2000000' });
        expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toMatchObject({ dry: true });
        await expect(payments.readPaymentStatus('0xdeposit')).resolves.toMatchObject({
            status: 'PROCESSING',
        });
        expect(fetchMock.mock.calls[2][0]).toBe(
            'https://bridge.youtick.net/v1/payments/status?deposit_address=0xdeposit',
        );
    });

    it('rejects a quote whose signed amount or deposit identity does not match', async () => {
        const mismatched = quoteResponse({ depositAddress: '0xdeposit' });
        mismatched.quote_response.quote.amountOut = '2000001';
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(new Response(JSON.stringify(mismatched)))
            .mockResolvedValueOnce(new Response(JSON.stringify({
                schema: 'youtick.payment-status.v1',
                status: 'SUCCESS',
                updated_at: '2026-08-08T10:00:00.000Z',
                quote_response: quoteResponse({ depositAddress: '0xother' }).quote_response,
                swap_details: {},
            }))));
        const payments = await loadModule('live');

        await expect(payments.requestPaymentQuote({
            accountId: 'buyer.testnet',
            originAssetId: ASSET.asset_id,
            refundAddress: '0xrefund',
            purpose: { type: 'ticket', publication_id: 'job-001' },
        })).rejects.toThrow('invalid_payment_quote_response');
        await expect(payments.readPaymentStatus('0xdeposit'))
            .rejects.toThrow('invalid_payment_status_response');
    });

    it('binds the signed quote to the requested account, asset and refund address', async () => {
        const mismatched = quoteResponse({ depositAddress: '0xdeposit' });
        mismatched.quote_response.quoteRequest.recipient = 'attacker.testnet';
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
            new Response(JSON.stringify(mismatched)),
        ));
        const payments = await loadModule('live');

        await expect(payments.requestPaymentQuote({
            accountId: 'buyer.testnet',
            originAssetId: ASSET.asset_id,
            refundAddress: '0xrefund',
            purpose: { type: 'ticket', publication_id: 'job-001' },
        })).rejects.toThrow('invalid_payment_quote_response');
    });

    it('rejects a Worker destination that is not the configured Circle USDC asset', async () => {
        const mismatched = quoteResponse();
        mismatched.destination_asset_id = 'nep141:other-usdc.testnet';
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
            new Response(JSON.stringify(mismatched)),
        ));
        const payments = await loadModule('live');

        await expect(payments.requestPaymentQuote({
            accountId: 'buyer.testnet',
            originAssetId: ASSET.asset_id,
            refundAddress: '0xrefund',
            purpose: { type: 'ticket', publication_id: 'job-001' },
        })).rejects.toThrow('invalid_payment_quote_response');
    });

    it('fails closed when the web and Worker payment modes drift', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
            schema: 'youtick.payment-assets.v1',
            mode: 'live',
            destination_asset_id: 'nep141:usdc.testnet',
            assets: [ASSET],
        }))));
        const payments = await loadModule('preview');

        await expect(payments.listPaymentAssets()).rejects.toThrow('payment_mode_mismatch');
    });

});
