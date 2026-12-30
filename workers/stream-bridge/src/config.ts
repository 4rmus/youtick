import directTarget from '../../../protocol/youtick-market-v2/direct-testnet.json';
import { baseDecode, KeyPair, KeyPairSigner } from 'near-api-js';
import { STREAM_PROFILE_MAX_DURATION_SECONDS } from './media-provider';
import { decodeStreamKeyText } from './cloudflare-stream-provider';
import type { Env } from './env';
import type { MediaProfileId, OutboxMethod } from './types';
import {
    ACCOUNT_ID_PATTERN,
    IDENTIFIER_PATTERN,
    NEUTRAL_OUTBOX_METHODS,
    EPHEMERAL_OUTBOX_METHODS,
} from './constants';
import { isHttpsUrl } from './helpers';

const TESTNET_USDC_CONTRACT_ID = '3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af';
const MAINNET_USDC_CONTRACT_ID = '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';
const MARKET_V2_OUTBOX_METHODS = new Set<OutboxMethod>([...NEUTRAL_OUTBOX_METHODS, ...EPHEMERAL_OUTBOX_METHODS]);
const NEUTRAL_PROFILE_ID = 'paid-media-v1' satisfies MediaProfileId;

export function isMarketV2(env: Env): boolean {
    return env.MARKET_PROTOCOL === 'v2';
}

export function rateLimitedEnvironment(env: Env): boolean {
    return isMarketV2(env);
}

// The on-chain operator key must allow exactly these methods; V1 deployments are disabled.
export function operatorOutboxMethods(env: Env): Set<OutboxMethod> {
    if (!isMarketV2(env)) throw new Error('runtime_not_configured');
    return MARKET_V2_OUTBOX_METHODS;
}

export function finalizeMethod(env: Env): OutboxMethod {
    if (!isMarketV2(env)) throw new Error('runtime_not_configured');
    return 'finalize_publication';
}

export function suspendMethod(env: Env): OutboxMethod {
    if (!isMarketV2(env)) throw new Error('runtime_not_configured');
    return 'suspend_sales';
}

// The only profile id a new upload or finalization may carry on this deployment.
export function marketProfileId(env: Env): MediaProfileId {
    if (!isMarketV2(env)) throw new Error('runtime_not_configured');
    return NEUTRAL_PROFILE_ID;
}

export function playbackProfileIdAccepted(env: Env, profileId: unknown): boolean {
    return isMarketV2(env) && profileId === NEUTRAL_PROFILE_ID;
}

export function creatorAllowlist(env: Env): Set<string> {
    const values = (env.MEDIA_CREATOR_ALLOWLIST || '').split(',').map((value) => value.trim()).filter(Boolean);
    return values.length > 0
        && (values.every((value) => ACCOUNT_ID_PATTERN.test(value))
            || (values.length === 1 && values[0] === '*'))
        ? new Set(values)
        : new Set();
}

export function creatorAllowed(env: Env, creator: string): boolean {
    const allowlist = creatorAllowlist(env);
    return allowlist.has('*') || allowlist.has(creator);
}

// V2 testnet (separate Bridge, decision D9): any job of an explicitly named creator; never a wildcard or mainnet.
export function isMarketV2TestnetCreatorScope(env: Env): boolean {
    const allowlist = creatorAllowlist(env);
    return isMarketV2(env)
        && env.NEAR_NETWORK === 'testnet'
        && allowlist.size > 0
        && !allowlist.has('*');
}

export function operatorJobAllowed(env: Env, jobId: string, creator?: string): boolean {
    return isMarketV2TestnetCreatorScope(env)
        ? creator === undefined || creatorAllowed(env, creator)
        : env.MEDIA_OPERATOR_JOB_ID === jobId
            && (creator === undefined || creatorAllowed(env, creator));
}

export function operationReservation(env: Env): bigint | null {
    const job = env.MEDIA_JOB_OPERATION_RESERVATION_USD_MICROS || '';
    return /^[1-9][0-9]{0,19}$/.test(job) ? BigInt(job) : null;
}

export function monthlyBudget(env: Env): bigint | null {
    const budget = env.MEDIA_MONTHLY_OPERATION_BUDGET_USD_MICROS || '';
    return /^[1-9][0-9]{0,19}$/.test(budget) ? BigInt(budget) : null;
}

export function usdcContractId(env: Env): string {
    if (env.NEAR_NETWORK === 'testnet') return TESTNET_USDC_CONTRACT_ID;
    if (env.NEAR_NETWORK === 'mainnet') return MAINNET_USDC_CONTRACT_ID;
    throw new Error('runtime_not_configured');
}

export function streamEnabled(env: Env): boolean {
    return isMarketV2(env) && env.MEDIA_PROVIDER_STREAM_ENABLED === 'true';
}

export function positiveIntegerVar(value: string | undefined, max = Number.MAX_SAFE_INTEGER): number | null {
    if (typeof value !== 'string' || !/^[1-9][0-9]{0,15}$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed <= max ? parsed : null;
}

export function streamMaxDurationSeconds(env: Env): number | null {
    // 1..36000 is Stream's documented range; the descriptor cap (7200) binds this deployment.
    const value = positiveIntegerVar(env.STREAM_MAX_DURATION_SECONDS, 36_000);
    return value !== null && value <= STREAM_PROFILE_MAX_DURATION_SECONDS ? value : null;
}

export function streamStuckTimeoutMs(env: Env): number | null {
    return positiveIntegerVar(env.STREAM_STUCK_TIMEOUT_MS);
}

// STREAM_SIGNING_PUBLIC_KEY is base64 of an SPKI PEM (or the PEM itself); the release checks the pair.
function validStreamPublicKey(value: string | undefined): boolean {
    if (typeof value !== 'string' || value.trim().length < 64) return false;
    try {
        return decodeStreamKeyText(value).startsWith('-----BEGIN PUBLIC KEY-----');
    } catch {
        return false;
    }
}

// Never let a missing binding enable the classic route on the hosted direct Market.
// The loopback sandbox has its own origin and no deployment environment.
export function requiresDirectStreamEvents(env: Env): boolean {
    return env.ALLOWED_ORIGINS === directTarget.webOrigin
        || (env.MARKET_CONTRACT_ID === directTarget.market && env.VIDEO_ENVIRONMENT !== undefined)
        || Boolean(env.DIRECT_STREAM_SUBSCRIPTION_ID)
        || (env.DIRECT_STREAM_EVENTS_ENABLED !== undefined && env.DIRECT_STREAM_EVENTS_ENABLED !== 'false');
}

function directStreamEventsConfigured(env: Env): boolean {
    return env.DIRECT_STREAM_EVENTS_ENABLED === 'true'
        && env.DIRECT_LOGIN_ENABLED === 'true'
        && isMarketV2(env) && env.NEAR_NETWORK === 'testnet' && env.VIDEO_ENVIRONMENT === 'v2-testnet'
        && env.MARKET_CONTRACT_ID === directTarget.market && env.NEAR_OPERATOR_ACCOUNT_ID === directTarget.bridge
        && env.ALLOWED_ORIGINS === directTarget.webOrigin
        && /^[a-f0-9]{32}$/.test(env.DIRECT_STREAM_SUBSCRIPTION_ID || '')
        && !/^0+$/.test(env.DIRECT_STREAM_SUBSCRIPTION_ID || '')
        && !/^0+$/.test(env.STREAM_ACCOUNT_ID || '')
        && !env.STREAM_WEBHOOK_SECRET && !env.STREAM_WEBHOOK_SECRET_PREVIOUS
        && !env.MEDIA_EVENTS && (!env.MEDIA_WEBHOOK_QUEUE_ENABLED || env.MEDIA_WEBHOOK_QUEUE_ENABLED === 'false');
}

function streamNotificationsConfigured(env: Env): boolean {
    if (requiresDirectStreamEvents(env)) return directStreamEventsConfigured(env);
    return typeof env.STREAM_WEBHOOK_SECRET === 'string'
        && env.STREAM_WEBHOOK_SECRET.length >= 16
        && (env.STREAM_WEBHOOK_SECRET_PREVIOUS === undefined || env.STREAM_WEBHOOK_SECRET_PREVIOUS === ''
            || env.STREAM_WEBHOOK_SECRET_PREVIOUS.length >= 16);
}

export function directStreamEventsReady(env: Env): boolean {
    return env.DIRECT_STREAM_EVENTS_ENABLED === 'true' && env.MEDIA_BRIDGE_ENABLED === 'true'
        && env.MEDIA_PROVIDER_MUTATIONS_ENABLED === 'true' && env.MEDIA_OPERATOR_MUTATIONS_ENABLED === 'true'
        && Boolean(env.STREAM_CONTROL) && isMarketV2TestnetCreatorScope(env) && validWebhookConfig(env);
}

export function validStreamConfig(env: Env): boolean {
    return /^[0-9a-f]{32}$/.test(env.STREAM_ACCOUNT_ID || '')
        && typeof env.STREAM_API_TOKEN === 'string'
        && env.STREAM_API_TOKEN.length >= 16
        && !/[\s]/.test(env.STREAM_API_TOKEN)
        && /^[a-z0-9]{1,64}$/.test(env.STREAM_CUSTOMER_CODE || '')
        && /^[0-9a-f]{32}$/.test(env.STREAM_SIGNING_KEY_ID || '')
        && validStreamPublicKey(env.STREAM_SIGNING_PUBLIC_KEY)
        && typeof env.STREAM_SIGNING_KEY_PEM === 'string'
        && env.STREAM_SIGNING_KEY_PEM.trim().length >= 64
        && streamNotificationsConfigured(env)
        && streamLimitsConsistent(env)
        && streamStuckTimeoutMs(env) !== null;
}

// The budget and the capacity must each fit at least one upload at the cap (the release tooling
// refuses the same combination with stream_limits_inconsistent).
function streamLimitsConsistent(env: Env): boolean {
    const cap = streamMaxDurationSeconds(env);
    const capacity = positiveIntegerVar(env.STREAM_STORAGE_MINUTES_CAPACITY);
    const budget = positiveIntegerVar(env.STREAM_RESERVATION_SECONDS_BUDGET);
    return cap !== null && capacity !== null && budget !== null && budget >= cap && capacity * 60 >= cap;
}

export function validWebhookConfig(env: Env): boolean {
    return validProviderVerificationConfig(env) && validOperatorConfig(env);
}

export function validStreamWebhookConfig(env: Env): boolean {
    return !requiresDirectStreamEvents(env) && validWebhookConfig(env);
}

export function validWebhookQueuePolicy(env: Env): boolean {
    return env.NEAR_NETWORK === 'testnet'
        && env.MEDIA_WEBHOOK_QUEUE_BATCH_SIZE === '10'
        && env.MEDIA_WEBHOOK_QUEUE_BATCH_TIMEOUT_SECONDS === '5'
        && env.MEDIA_WEBHOOK_QUEUE_MAX_RETRIES === '3'
        && env.MEDIA_WEBHOOK_QUEUE_MAX_CONCURRENCY === '1'
        && env.MEDIA_WEBHOOK_QUEUE_RETENTION_SECONDS === '345600'
        && env.MEDIA_WEBHOOK_QUEUE_DLQ === 'youtick-stream-events-dlq-testnet';
}

export function validTerminalArchiveConfig(env: Env): boolean {
    return env.UPLOAD_JOB_ARCHIVE_ENABLED === 'true'
        && env.NEAR_NETWORK === 'testnet'
        && ACCOUNT_ID_PATTERN.test(env.MARKET_CONTRACT_ID || '')
        && Boolean(env.MARKET_READ_MODEL);
}

export function validOperatorArchiveConfig(env: Env): boolean {
    return env.OPERATOR_OUTBOX_ARCHIVE_ENABLED === 'true'
        && env.NEAR_NETWORK === 'testnet'
        && ACCOUNT_ID_PATTERN.test(env.MARKET_CONTRACT_ID || '')
        && ACCOUNT_ID_PATTERN.test(env.NEAR_OPERATOR_ACCOUNT_ID || '')
        && Number.isSafeInteger(Number(env.NEAR_OPERATOR_KEY_EPOCH))
        && Number(env.NEAR_OPERATOR_KEY_EPOCH) > 0
        && Boolean(env.MARKET_READ_MODEL);
}

export function validAdmissionConfig(env: Env): boolean {
    return isMarketV2(env) && creatorAllowlist(env).size > 0
        && operationReservation(env) !== null && monthlyBudget(env) !== null
        && ['testnet', 'mainnet'].includes(env.NEAR_NETWORK || '')
        && ACCOUNT_ID_PATTERN.test(env.MARKET_CONTRACT_ID || '');
}

export function validAdmissionReopenConfig(env: Env): boolean {
    return ['testnet', 'mainnet'].includes(env.NEAR_NETWORK || '')
        && ACCOUNT_ID_PATTERN.test(env.MARKET_CONTRACT_ID || '')
        && typeof env.MEDIA_OPERATOR_ID === 'string'
        && IDENTIFIER_PATTERN.test(env.MEDIA_OPERATOR_ID)
        && typeof env.MEDIA_OPERATOR_TOKEN === 'string'
        && env.MEDIA_OPERATOR_TOKEN.length >= 32
        && !/[\r\n]/.test(env.MEDIA_OPERATOR_TOKEN)
        && (env.MEDIA_OPERATOR_TOKEN_PREVIOUS === undefined
            || (env.MEDIA_OPERATOR_TOKEN_PREVIOUS.length >= 32
                && !/[\r\n]/.test(env.MEDIA_OPERATOR_TOKEN_PREVIOUS)));
}

export function validOperatorStatusConfig(env: Env): boolean {
    return validAdmissionReopenConfig(env) && validOperatorConfig(env);
}

export function validProviderVerificationConfig(env: Env): boolean {
    return streamEnabled(env) && validStreamConfig(env);
}

export function validPlaybackConfig(env: Env): boolean {
    return isHttpsUrl(env.NEAR_RPC_URL)
        && ACCOUNT_ID_PATTERN.test(env.MARKET_CONTRACT_ID || '')
        && ['testnet', 'mainnet'].includes(env.NEAR_NETWORK || '')
        && validProviderVerificationConfig(env);
}

// Parse once per binding set. The first key still names the operator object and
// signs all non-watch methods. Additional signers can only record first plays.
const operatorKeys = new WeakMap<Env, { source: string; signers: readonly KeyPairSigner[] }>();

export function operatorSigners(env: Env): readonly KeyPairSigner[] {
    const source = env.NEAR_OPERATOR_PRIVATE_KEY;
    if (!source) throw new Error('runtime_not_configured');
    const cached = operatorKeys.get(env);
    if (cached?.source === source) return cached.signers;
    try {
        const keys = source.split(',');
        if (keys.length > 4) throw new Error();
        const seen = new Set<string>();
        const signers = keys.map(key => {
            if (!/^ed25519:[1-9A-HJ-NP-Za-km-z]{80,100}$/.test(key)) throw new Error();
            const pair = KeyPair.fromString(key as `ed25519:${string}`);
            const publicKey = pair.getPublicKey();
            const bytes = baseDecode(key.slice(8));
            if (bytes.length !== 64 || !publicKey.data.every((byte, i) => byte === bytes[i + 32])
                || seen.has(publicKey.toString())) throw new Error();
            seen.add(publicKey.toString());
            return new KeyPairSigner(pair);
        });
        operatorKeys.set(env, { source, signers });
        return signers;
    } catch {
        throw new Error('runtime_not_configured');
    }
}

export function validOperatorConfig(env: Env): boolean {
    const structurallyValid = isHttpsUrl(env.NEAR_RPC_URL)
        && ACCOUNT_ID_PATTERN.test(env.MARKET_CONTRACT_ID || '')
        && ACCOUNT_ID_PATTERN.test(env.NEAR_OPERATOR_ACCOUNT_ID || '')
        && /^[1-9][0-9]{0,9}$/.test(env.NEAR_OPERATOR_KEY_EPOCH || '')
        && ['testnet', 'mainnet'].includes(env.NEAR_NETWORK || '');
    if (!structurallyValid) return false;
    try {
        operatorSigners(env);
        return true;
    } catch {
        return false;
    }
}
