import { baseDecode, KeyPair } from 'near-api-js';

export interface Env {
    PAYMENT_SERVICE_ENABLED?: string;
    NEAR_NETWORK?: string;
    NEAR_RPC_URL?: string;
    MARKET_V2_CONTRACT_ID?: string;
    /**
     * Until the tax adviser's evidence policy (roadmap X3) exists, only `fixed-testnet` is
     * implemented: one VAT-inclusive rate for every buyer, testnet only.
     */
    VAT_POLICY?: string;
    VAT_RATE_BPS?: string;
    VAT_KEY_VERSION?: string;
    /** Secret. The VAT signer's NEAR-format ed25519 key; never logged. */
    VAT_SIGNER_PRIVATE_KEY?: string;
    ALLOWED_ORIGINS?: string;
    PAYMENT_RATE_LIMITER?: RateLimit;
    /** Checkout funnel counts; without the binding `/v1/funnel` accepts and drops events. */
    FUNNEL?: AnalyticsEngineDataset;
    /** Refund request inbox (migrations/); without it the refund endpoints answer 503. */
    REFUNDS?: D1Database;
    /** Secret. Bearer token of the operator tools for `/internal/*`; at least 32 characters. */
    REFUND_ADMIN_TOKEN?: string;
    /** Optional Bridge reader. Must be distinct from the operator token. */
    CARD_EARNINGS_TOKEN?: string;
    /** Legacy receipt reconciliation only. */
    CARD_PAYOUT_TOKEN?: string;
    /** Direct testnet only. The immutable reviewer audit ID alone confers no access. */
    CARD_PAYOUTS_ENABLED?: string;
    CARD_PAYOUT_REVIEWER_ID?: string;
    GOOGLE_CLIENT_ID?: string;
    PAYOUT_GOOGLE_SUBJECT_HASH?: string;
    PAYOUT_PASSKEY_ID_HASH?: string;
    PAYOUT_PASSKEY_PUBLIC_KEY?: string;
    PAYOUT_REVIEW_ORIGIN?: string;
    /** One opaque beneficiary version per creator. No bank details. */
    CARD_PAYOUT_BENEFICIARIES?: string;
    /** Card path (roadmap E8). Off unless exactly `true` and a provider adapter exists. */
    CARD_PATH_ENABLED?: string;
    /** The Market V2 payment operator account the card path signs as. */
    PAYMENT_OPERATOR_ID?: string;
    /** Secret. One primary and up to three additional ticket-only keys, comma-separated. */
    PAYMENT_OPERATOR_PRIVATE_KEY?: string;
    /** Secret. HMAC key of `payment_reference_hmac`: 32 bytes as 64 lowercase hex; never rotated while orders are open. */
    CARD_REFERENCE_SECRET?: string;
    /** The single card operator (src/card-operator-object.ts). */
    CARD_OPERATOR?: DurableObjectNamespace;
    /** Cleeng adapter (src/cleeng.ts). Only `sandbox` is accepted while the service is testnet-only. */
    CLEENG_ENVIRONMENT?: string;
    /** The Cleeng broadcaster (publisher) id every webhook must name. */
    CLEENG_PUBLISHER_ID?: string;
    /** Secret. Cleeng `X-Publisher-Token`; never logged. */
    CLEENG_PUBLISHER_TOKEN?: string;
    /** Secret. The Cleeng webhook endpoint's signing secret; never logged. */
    CLEENG_WEBHOOK_SECRET?: string;
}

export interface CleengEnvConfig {
    environment: 'sandbox';
    publisherId: string;
    publisherToken: string;
    webhookSecret: string;
}

/** The Cleeng adapter's settings, or null (no adapter, so the card path stays off). */
export function cleengConfig(env: Env): CleengEnvConfig | null {
    // Production Cleeng is refused with mainnet: both wait for the card path's own enabling gates.
    if (env.CLEENG_ENVIRONMENT !== 'sandbox' || !/^[0-9]{1,20}$/.test(env.CLEENG_PUBLISHER_ID ?? '')
        || !/^[\x21-\x7e]{16,4096}$/.test(env.CLEENG_PUBLISHER_TOKEN ?? '') || !/^[\x21-\x7e]{16,512}$/.test(env.CLEENG_WEBHOOK_SECRET ?? '')) {
        return null;
    }
    return { environment: 'sandbox', publisherId: env.CLEENG_PUBLISHER_ID!, publisherToken: env.CLEENG_PUBLISHER_TOKEN!, webhookSecret: env.CLEENG_WEBHOOK_SECRET! };
}

export interface CardConfig {
    operatorId: string;
    operatorPrivateKey: string;
    ticketPrivateKeys: string[];
    referenceSecret: string;
}

/** The card path's own settings; null keeps every card endpoint answering `card_path_disabled`. */
export function cardConfig(env: Env): CardConfig | null {
    if (env.CARD_PATH_ENABLED !== 'true' || !env.REFUNDS || !env.CARD_OPERATOR || !ACCOUNT_ID.test(env.PAYMENT_OPERATOR_ID ?? '')
        || !/^[0-9a-f]{64}$/.test(env.CARD_REFERENCE_SECRET ?? '')) {
        return null;
    }
    const keys = (env.PAYMENT_OPERATOR_PRIVATE_KEY ?? '').split(',');
    if (keys.length > 4) return null;
    try {
        const identities = new Set<string>();
        for (const key of keys) {
            if (!/^ed25519:[1-9A-HJ-NP-Za-km-z]{80,100}$/.test(key) || key === env.VAT_SIGNER_PRIVATE_KEY) return null;
            const bytes = baseDecode(key.slice(8));
            const derived = KeyPair.fromString(key as `ed25519:${string}`).getPublicKey();
            if (bytes.length !== 64 || !derived.data.every((byte, i) => byte === bytes[i + 32])) return null;
            identities.add(derived.toString());
        }
        if (identities.size !== keys.length) return null;
    } catch {
        return null;
    }
    return { operatorId: env.PAYMENT_OPERATOR_ID!, operatorPrivateKey: keys[0], ticketPrivateKeys: keys.slice(1),
        referenceSecret: env.CARD_REFERENCE_SECRET! };
}

export interface PaymentConfig {
    network: 'testnet';
    rpcUrl: string;
    marketContractId: string;
    rateBps: bigint;
    keyVersion: number;
    signer: KeyPair;
    publicKey: string;
    allowedOrigins: string[];
}

export const ACCOUNT_ID = /^(?=.{2,64}$)[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

export function paymentConfig(env: Env): PaymentConfig | null {
    // Mainnet is refused on purpose: a VAT policy needs the tax adviser's decision first (X3).
    if (env.PAYMENT_SERVICE_ENABLED !== 'true' || env.NEAR_NETWORK !== 'testnet' || env.VAT_POLICY !== 'fixed-testnet') return null;
    const origins = (env.ALLOWED_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
    if (!env.NEAR_RPC_URL?.startsWith('https://') || !ACCOUNT_ID.test(env.MARKET_V2_CONTRACT_ID ?? '')
        || !/^(0|[1-9][0-9]{0,3})$/.test(env.VAT_RATE_BPS ?? '') || BigInt(env.VAT_RATE_BPS!) > 2_700n
        || !/^[1-9][0-9]{0,8}$/.test(env.VAT_KEY_VERSION ?? '')
        || !origins.every((origin) => /^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/.test(origin) || /^http:\/\/localhost:[0-9]+$/.test(origin))) {
        return null;
    }
    let signer: KeyPair;
    try {
        signer = KeyPair.fromString(env.VAT_SIGNER_PRIVATE_KEY as `ed25519:${string}`);
        if (signer.getPublicKey().keyType !== 0) return null;
    } catch {
        return null;
    }
    return {
        network: 'testnet', rpcUrl: env.NEAR_RPC_URL, marketContractId: env.MARKET_V2_CONTRACT_ID!, rateBps: BigInt(env.VAT_RATE_BPS!),
        keyVersion: Number(env.VAT_KEY_VERSION), signer, publicKey: signer.getPublicKey().toString(), allowedOrigins: origins,
    };
}
