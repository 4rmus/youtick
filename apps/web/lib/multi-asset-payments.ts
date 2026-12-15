import { APP_CONFIG, NEAR_CONFIG } from '@/lib/constants';

const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;
const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;

export type MultiAssetPaymentMode = 'off' | 'preview' | 'live';
export type PaymentPurpose =
    | { type: 'ticket'; publication_id: string }
    | { type: 'upload'; expected_source_bytes: string };
export type PaymentAsset = {
    asset_id: string;
    network: string;
    symbol: string;
    decimals: number;
    contract_address: string;
};
export type PaymentAssetsResponse = {
    schema: 'youtick.payment-assets.v1';
    mode: MultiAssetPaymentMode;
    destination_asset_id: string;
    assets: PaymentAsset[];
};
export type OneClickQuoteResponse = Record<string, unknown> & {
    quoteRequest: Record<string, unknown>;
    quote: Record<string, unknown> & {
        amountIn: string;
        amountOut: string;
        depositAddress?: string;
        depositMemo?: string;
        deadline?: string;
        timeEstimate?: number;
        refundFee?: string;
        withdrawFee?: string;
    };
    signature: string;
};
export type PaymentQuoteResponse = {
    schema: 'youtick.payment-quote.v1';
    purpose: PaymentPurpose;
    amount_out_usdc: string;
    origin_asset: PaymentAsset;
    destination_asset_id: string;
    quote_response: OneClickQuoteResponse;
};
export type PaymentExecutionStatus =
    | 'KNOWN_DEPOSIT_TX'
    | 'PENDING_DEPOSIT'
    | 'INCOMPLETE_DEPOSIT'
    | 'PROCESSING'
    | 'SUCCESS'
    | 'REFUNDED'
    | 'FAILED';
export type PaymentStatusResponse = {
    schema: 'youtick.payment-status.v1';
    status: PaymentExecutionStatus;
    updated_at: string;
    quote_response: OneClickQuoteResponse;
    swap_details: Record<string, unknown>;
};
const configuredMode = process.env.NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE?.trim();
export const multiAssetPaymentMode: MultiAssetPaymentMode =
    configuredMode === 'preview' || configuredMode === 'live' ? configuredMode : 'off';
export const multiAssetPaymentsEnabled = multiAssetPaymentMode !== 'off';

export async function listPaymentAssets(): Promise<PaymentAssetsResponse> {
    requireMultiAssetPayments();
    const value = await paymentRequest('/v1/payments/assets');
    const response = parsePaymentAssets(value);
    if (response.mode !== multiAssetPaymentMode) {
        throw new Error('payment_mode_mismatch');
    }
    return response;
}

export async function requestPaymentQuote(input: {
    accountId: string;
    originAssetId: string;
    refundAddress: string;
    purpose: PaymentPurpose;
    dry?: boolean;
}): Promise<PaymentQuoteResponse> {
    requireMultiAssetPayments();
    requireAccountId(input.accountId);
    requireBoundedString(input.originAssetId, 'invalid_payment_asset_id');
    requireBoundedString(input.refundAddress, 'invalid_payment_refund_address');
    requirePurpose(input.purpose);
    const dry = multiAssetPaymentMode === 'preview' || input.dry === true;
    const value = await paymentRequest('/v1/payments/quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            dry,
            account_id: input.accountId,
            origin_asset_id: input.originAssetId,
            refund_address: input.refundAddress,
            purpose: input.purpose,
        }),
    });
    return parsePaymentQuote(value, { ...input, dry }, !dry);
}

export async function readPaymentStatus(
    depositAddress: string,
    depositMemo?: string,
): Promise<PaymentStatusResponse> {
    requireBoundedString(depositAddress, 'invalid_payment_deposit_address');
    if (depositMemo !== undefined) requireBoundedString(depositMemo, 'invalid_payment_deposit_memo');
    const query = new URLSearchParams({ deposit_address: depositAddress });
    if (depositMemo) query.set('deposit_memo', depositMemo);
    const value = await paymentRequest(`/v1/payments/status?${query.toString()}`);
    return parsePaymentStatus(value, depositAddress, depositMemo);
}

function parsePaymentAssets(value: Record<string, unknown>): PaymentAssetsResponse {
    if (value.schema !== 'youtick.payment-assets.v1'
        || !['off', 'preview', 'live'].includes(String(value.mode))
        || value.destination_asset_id !== `nep141:${NEAR_CONFIG.usdcContractId}`
        || !Array.isArray(value.assets)) {
        throw new Error('invalid_payment_assets_response');
    }
    return {
        schema: value.schema,
        mode: value.mode as MultiAssetPaymentMode,
        destination_asset_id: value.destination_asset_id,
        assets: value.assets.map(parsePaymentAsset),
    };
}

function parsePaymentQuote(
    value: Record<string, unknown>,
    expected?: {
        accountId: string;
        originAssetId: string;
        refundAddress: string;
        purpose: PaymentPurpose;
        dry: boolean;
    },
    requireDeposit = false,
): PaymentQuoteResponse {
    const purpose = parsePurpose(value.purpose);
    if (value.schema !== 'youtick.payment-quote.v1'
        || (expected && !samePurpose(purpose, expected.purpose))
        || typeof value.amount_out_usdc !== 'string'
        || !POSITIVE_INTEGER_PATTERN.test(value.amount_out_usdc)
        || value.destination_asset_id !== `nep141:${NEAR_CONFIG.usdcContractId}`) {
        throw new Error('invalid_payment_quote_response');
    }
    const originAsset = parsePaymentAsset(value.origin_asset);
    const quoteResponse = parseOneClickQuote(value.quote_response);
    if ((expected && originAsset.asset_id !== expected.originAssetId)
        || quoteResponse.quote.amountOut !== value.amount_out_usdc
        || (expected && !matchesQuoteRequest(
            quoteResponse.quoteRequest,
            expected,
            value.amount_out_usdc,
        ))
        || (requireDeposit && !quoteResponse.quote.depositAddress)) {
        throw new Error('invalid_payment_quote_response');
    }
    return {
        schema: value.schema,
        purpose,
        amount_out_usdc: value.amount_out_usdc,
        origin_asset: originAsset,
        destination_asset_id: value.destination_asset_id,
        quote_response: quoteResponse,
    };
}

function parsePaymentStatus(
    value: Record<string, unknown>,
    depositAddress: string,
    depositMemo?: string,
): PaymentStatusResponse {
    const statuses: PaymentExecutionStatus[] = [
        'KNOWN_DEPOSIT_TX', 'PENDING_DEPOSIT', 'INCOMPLETE_DEPOSIT', 'PROCESSING',
        'SUCCESS', 'REFUNDED', 'FAILED',
    ];
    if (value.schema !== 'youtick.payment-status.v1'
        || !statuses.includes(value.status as PaymentExecutionStatus)
        || typeof value.updated_at !== 'string'
        || Number.isNaN(Date.parse(value.updated_at))
        || !value.swap_details
        || typeof value.swap_details !== 'object'
        || Array.isArray(value.swap_details)) {
        throw new Error('invalid_payment_status_response');
    }
    const quoteResponse = parseOneClickQuote(value.quote_response);
    if (quoteResponse.quote.depositAddress !== depositAddress
        || (depositMemo !== undefined && quoteResponse.quote.depositMemo !== depositMemo)) {
        throw new Error('invalid_payment_status_response');
    }
    return {
        schema: value.schema,
        status: value.status as PaymentExecutionStatus,
        updated_at: value.updated_at,
        quote_response: quoteResponse,
        swap_details: value.swap_details as Record<string, unknown>,
    };
}

function parsePaymentAsset(value: unknown): PaymentAsset {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('invalid_payment_asset');
    }
    const asset = value as Record<string, unknown>;
    if (typeof asset.asset_id !== 'string'
        || typeof asset.network !== 'string'
        || typeof asset.symbol !== 'string'
        || !Number.isSafeInteger(asset.decimals)
        || Number(asset.decimals) < 0
        || Number(asset.decimals) > 30
        || typeof asset.contract_address !== 'string') {
        throw new Error('invalid_payment_asset');
    }
    return asset as PaymentAsset;
}

function parseOneClickQuote(value: unknown): OneClickQuoteResponse {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('invalid_payment_quote_response');
    }
    const response = value as Record<string, unknown>;
    if (typeof response.signature !== 'string' || !response.signature
        || !response.quoteRequest
        || typeof response.quoteRequest !== 'object'
        || Array.isArray(response.quoteRequest)
        || !response.quote || typeof response.quote !== 'object' || Array.isArray(response.quote)) {
        throw new Error('invalid_payment_quote_response');
    }
    const request = response.quoteRequest as Record<string, unknown>;
    const quote = response.quote as Record<string, unknown>;
    if (unsafeOneClickFields(request)
        || typeof quote.amountIn !== 'string' || !POSITIVE_INTEGER_PATTERN.test(quote.amountIn)
        || typeof quote.amountOut !== 'string' || !POSITIVE_INTEGER_PATTERN.test(quote.amountOut)
        || (quote.depositAddress !== undefined && typeof quote.depositAddress !== 'string')
        || (quote.depositMemo !== undefined && typeof quote.depositMemo !== 'string')
        || 'customRecipientMsg' in quote
        || 'appFees' in quote
        || 'insured' in quote) {
        throw new Error('invalid_payment_quote_response');
    }
    return response as OneClickQuoteResponse;
}

async function paymentRequest(route: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const response = await fetch(paymentRoute(route), { ...init, cache: 'no-store' });
    const value = await readJson(response);
    if (!response.ok) {
        throw new Error(typeof value.error === 'string' ? value.error : `payment_http_${response.status}`);
    }
    return value;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
    try {
        const value = await response.json();
        if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
        // Mapped below.
    }
    throw new Error('invalid_payment_response');
}

function paymentRoute(route: string): string {
    try {
        const url = new URL(route, APP_CONFIG.mediaBridgeUrl);
        if (url.protocol !== 'https:') throw new Error('invalid_payment_bridge_url');
        return url.toString();
    } catch {
        throw new Error('invalid_payment_bridge_url');
    }
}

function requireMultiAssetPayments(): void {
    if (!multiAssetPaymentsEnabled) throw new Error('multi_asset_payments_disabled');
}

function requireAccountId(accountId: string): void {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new Error('invalid_account_id');
}

function requirePositiveInteger(value: string, error: string): void {
    if (!POSITIVE_INTEGER_PATTERN.test(value)) throw new Error(error);
}

function requireBoundedString(value: string, error: string): void {
    if (!value.trim() || value.length > 256) throw new Error(error);
}

function requirePurpose(purpose: PaymentPurpose): void {
    if (purpose.type === 'ticket') {
        requireBoundedString(purpose.publication_id, 'invalid_payment_purpose');
        return;
    }
    if (purpose.type === 'upload') {
        requirePositiveInteger(purpose.expected_source_bytes, 'invalid_payment_purpose');
        return;
    }
    throw new Error('invalid_payment_purpose');
}

function parsePurpose(value: unknown): PaymentPurpose {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('invalid_payment_quote_response');
    }
    const purpose = value as PaymentPurpose;
    try {
        requirePurpose(purpose);
        return purpose;
    } catch {
        throw new Error('invalid_payment_quote_response');
    }
}

function samePurpose(value: unknown, expected: PaymentPurpose): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const purpose = value as Record<string, unknown>;
    return expected.type === 'ticket'
        ? purpose.type === 'ticket' && purpose.publication_id === expected.publication_id
        : purpose.type === 'upload' && purpose.expected_source_bytes === expected.expected_source_bytes;
}

function matchesQuoteRequest(
    request: Record<string, unknown>,
    expected: {
        accountId: string;
        originAssetId: string;
        refundAddress: string;
        dry: boolean;
    },
    amountOut: unknown,
): boolean {
    return request.dry === expected.dry
        && request.swapType === 'EXACT_OUTPUT'
        && request.slippageTolerance === 100
        && request.originAsset === expected.originAssetId
        && request.depositType === 'ORIGIN_CHAIN'
        && request.destinationAsset === `nep141:${NEAR_CONFIG.usdcContractId}`
        && request.amount === amountOut
        && request.refundTo === expected.refundAddress
        && request.refundType === 'ORIGIN_CHAIN'
        && request.recipient === expected.accountId
        && request.recipientType === 'DESTINATION_CHAIN'
        && !unsafeOneClickFields(request);
}

function unsafeOneClickFields(value: Record<string, unknown>): boolean {
    return 'customRecipientMsg' in value
        || (value.appFees !== undefined
            && (!Array.isArray(value.appFees) || value.appFees.length !== 0))
        || (value.insured !== undefined && value.insured !== false);
}
