import { KeyPair } from 'near-api-js';
import { FAST_AUTH_PROVIDERS, type FastAuthProvider } from '../../../protocol/youtick-market-v2/fast-auth';
export { FAST_AUTH_PROVIDERS };

export interface Env {
    RELAYER_ENABLED?: string;
    /** Testnet only. The managed root lives exclusively on the bound Worker. */
    PRIVATE_LOGIN_ENABLED?: string;
    DIRECT_LOGIN_ENABLED?: string;
    /** Opt in only with the two additional Market recovery methods on the dedicated testnet signer. */
    STUDIO_RECOVERY_ENABLED?: string;
    /** Separate opt-in for the extra Google enrollment method. The signing root never lives here. */
    GOOGLE_STUDIO_RECOVERY_ENABLED?: string;
    GOOGLE_CLIENT_ID?: string;
    PRIVATE_TICKET_RECOVERY?: Fetcher;
    PRIVATE_TICKET_FINGERPRINT?: string;
    RELAYER_MUTATIONS_ENABLED?: string;
    NEAR_NETWORK?: string;
    NEAR_RPC_URL?: string;
    RELAYER_ACCOUNT_ID?: string;
    /** Secret. Limited Market key for direct Studio, full-access only on the legacy relayer. */
    RELAYER_PRIVATE_KEY?: string;
    NEAR_AUTH_CLIENT_ID?: string;
    CKD_GATE_ACCOUNT_IDS?: string;
    USDC_CONTRACT_ID?: string;
    ACCOUNT_FUNDING_YOCTO?: string;
    MAX_STORAGE_DEPOSIT_YOCTO?: string;
    DAILY_ACCOUNT_LIMIT?: string;
    DAILY_CKD_LIMIT?: string;
    IDENTITY_DAILY_CKD_LIMIT?: string;
    DAILY_INVITE_USDC_MICRO_LIMIT?: string;
    /** Market V2: the only receiver the relayer sponsors purchases for. */
    MARKET_V2_CONTRACT_ID?: string;
    DAILY_PURCHASE_LIMIT?: string;
    IDENTITY_DAILY_PURCHASE_LIMIT?: string;
    /** Uploads (fee payments and upload-key replacements) relayed per day, in total and per identity. */
    DAILY_UPLOAD_LIMIT?: string;
    IDENTITY_DAILY_UPLOAD_LIMIT?: string;
    /**
     * Device links (`add_device`) relayed per day, in total and per ticket. Optional: without both,
     * only `/v1/devices*` answer `devices_disabled`; every other route keeps working.
     */
    DAILY_DEVICE_LIMIT?: string;
    TICKET_DAILY_DEVICE_LIMIT?: string;
    /**
     * Comma-separated SHA-256 hex digests (lowercase) of the media profiles an upload may name in
     * `profile_config_sha256` (gate M2-G7). Unset or empty allows only the Stream descriptor. A set but
     * malformed list refuses every upload (`uploads_misconfigured`) rather than allowing every digest;
     * the other routes keep working.
     */
    UPLOAD_PROFILE_HASH_ALLOWLIST?: string;
    INVITE_AMOUNTS_USDC_MICRO?: string;
    INVITE_TTL_DAYS?: string;
    ALLOWED_ORIGINS?: string;
    /** Secret. Bearer token for `/internal/*` (invite creation, allowlist reads). */
    RELAYER_ADMIN_TOKEN?: string;
    RELAYER_CONTROL?: DurableObjectNamespace;
    SCREENINGS?: DurableObjectNamespace;
    SCREENING_READ_LIMITER?: RateLimit;
    /** Per-IP limiter for `/v1/*`; the daily caps alone could be drained by throwaway identities. */
    RELAYER_RATE_LIMITER?: RateLimit;
}

export interface RelayerConfig {
    network: 'testnet' | 'mainnet';
    provider: FastAuthProvider | null;
    studioRecovery: boolean;
    googleStudioRecovery: boolean;
    clientId: string;
    accountId: string;
    privateKey: string;
    publicKey: string;
    mutationsEnabled: boolean;
    ckdGates: string[];
    usdcContractId: string;
    accountFundingYocto: string;
    maxStorageDepositYocto: string;
    dailyAccountLimit: string;
    dailyCkdLimit: string;
    identityDailyCkdLimit: string;
    dailyInviteUsdcMicroLimit: string;
    marketContractId: string;
    dailyPurchaseLimit: string;
    identityDailyPurchaseLimit: string;
    dailyUploadLimit: string;
    identityDailyUploadLimit: string;
    /** Null unless both device limits are set and well-formed: the device routes are then off. */
    devices: { dailyLimit: string; ticketDailyLimit: string } | null;
    /**
     * Null when `UPLOAD_PROFILE_HASH_ALLOWLIST` is unset or empty (Stream only);
     * `'invalid'` when it is set but malformed (uploads refused).
     */
    uploadProfileHashAllowlist: string[] | null | 'invalid';
    inviteAmountsMicro: string[];
    inviteTtlMs: number;
    allowedOrigins: string[];
}

const ACCOUNT_ID = /^(?=.{2,64}$)[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const POSITIVE = /^[1-9][0-9]{0,30}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** A signing account owns its own nonce queue, invites and spending counters. */
export function relayerControlId(env: Env): DurableObjectId {
    const prefix = env.DIRECT_LOGIN_ENABLED === 'true' ? 'direct:' + env.MARKET_V2_CONTRACT_ID : 'relayer';
    return env.RELAYER_CONTROL!.idFromName(`${prefix}:${env.NEAR_NETWORK}:${env.RELAYER_ACCOUNT_ID}`);
}

/** Returns null unless every value is present and well-formed; the relayer then answers 503. */
export function relayerConfig(env: Env): RelayerConfig | null {
    const network = env.NEAR_NETWORK;
    if (env.RELAYER_ENABLED !== 'true' || (network !== 'testnet' && network !== 'mainnet')) return null;
    const direct = env.DIRECT_LOGIN_ENABLED === 'true';
    if (env.DIRECT_LOGIN_ENABLED && !direct && env.DIRECT_LOGIN_ENABLED !== 'false') return null;
    const studioRecovery = env.STUDIO_RECOVERY_ENABLED === 'true';
    if ((studioRecovery && !direct) || (env.STUDIO_RECOVERY_ENABLED && !studioRecovery && env.STUDIO_RECOVERY_ENABLED !== 'false')) return null;
    const googleStudioRecovery = env.GOOGLE_STUDIO_RECOVERY_ENABLED === 'true';
    if ((googleStudioRecovery && !studioRecovery) || (env.GOOGLE_STUDIO_RECOVERY_ENABLED
        && !googleStudioRecovery && env.GOOGLE_STUDIO_RECOVERY_ENABLED !== 'false')) return null;
    const provider = direct ? null : FAST_AUTH_PROVIDERS[network];
    const clientId = direct ? env.GOOGLE_CLIENT_ID : env.NEAR_AUTH_CLIENT_ID;
    if (direct) {
        if (network !== 'testnet' || !env.MARKET_V2_CONTRACT_ID?.endsWith('.testnet') || !env.PRIVATE_TICKET_RECOVERY
            || !HEX64.test(env.PRIVATE_TICKET_FINGERPRINT ?? '') || env.PRIVATE_LOGIN_ENABLED === 'true'
            || env.CKD_GATE_ACCOUNT_IDS || env.NEAR_AUTH_CLIENT_ID || !env.ALLOWED_ORIGINS
            || !POSITIVE.test(env.DAILY_DEVICE_LIMIT ?? '') || !POSITIVE.test(env.TICKET_DAILY_DEVICE_LIMIT ?? '')
            || !/^[0-9]+-[A-Za-z0-9_-]{1,128}\.apps\.googleusercontent\.com$/.test(clientId ?? '')) return null;
    } else if (!provider || env.GOOGLE_CLIENT_ID || !/^[A-Za-z0-9_-]{1,128}$/.test(clientId ?? '')) return null;
    const list = (value: string | undefined) => (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
    const ckdGates = list(env.CKD_GATE_ACCOUNT_IDS);
    const inviteAmountsMicro = list(env.INVITE_AMOUNTS_USDC_MICRO);
    const allowedOrigins = list(env.ALLOWED_ORIGINS);
    const profileHashes = list(env.UPLOAD_PROFILE_HASH_ALLOWLIST);
    const numbers = direct ? [env.DAILY_UPLOAD_LIMIT, env.IDENTITY_DAILY_UPLOAD_LIMIT] : [env.ACCOUNT_FUNDING_YOCTO, env.MAX_STORAGE_DEPOSIT_YOCTO, env.DAILY_ACCOUNT_LIMIT, env.DAILY_CKD_LIMIT,
        env.IDENTITY_DAILY_CKD_LIMIT, env.DAILY_INVITE_USDC_MICRO_LIMIT, env.INVITE_TTL_DAYS, env.DAILY_PURCHASE_LIMIT,
        env.IDENTITY_DAILY_PURCHASE_LIMIT, env.DAILY_UPLOAD_LIMIT, env.IDENTITY_DAILY_UPLOAD_LIMIT];
    if (!env.NEAR_RPC_URL?.startsWith('https://') || !ACCOUNT_ID.test(env.RELAYER_ACCOUNT_ID ?? '')
        || (!direct && !ACCOUNT_ID.test(env.USDC_CONTRACT_ID ?? '')) || !ACCOUNT_ID.test(env.MARKET_V2_CONTRACT_ID ?? '')
        || !ckdGates.every((gate) => ACCOUNT_ID.test(gate))
        || (!direct && !inviteAmountsMicro.length) || !inviteAmountsMicro.every((amount) => POSITIVE.test(amount))
        || !allowedOrigins.every((origin) => /^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/.test(origin) || /^http:\/\/localhost:[0-9]+$/.test(origin))
        || !numbers.every((value) => POSITIVE.test(value ?? ''))
        || (!direct && !/^[A-Za-z0-9_-]{32,256}$/.test(env.RELAYER_ADMIN_TOKEN ?? ''))) return null;
    let publicKey: string;
    try {
        publicKey = KeyPair.fromString(env.RELAYER_PRIVATE_KEY as `ed25519:${string}`).getPublicKey().toString();
    } catch {
        return null;
    }
    return {
        network, provider, studioRecovery, googleStudioRecovery, clientId: clientId!, accountId: env.RELAYER_ACCOUNT_ID!,
        privateKey: env.RELAYER_PRIVATE_KEY!, publicKey,
        mutationsEnabled: env.RELAYER_MUTATIONS_ENABLED === 'true',
        ckdGates, usdcContractId: env.USDC_CONTRACT_ID ?? '', accountFundingYocto: env.ACCOUNT_FUNDING_YOCTO ?? '0',
        maxStorageDepositYocto: env.MAX_STORAGE_DEPOSIT_YOCTO ?? '0', dailyAccountLimit: env.DAILY_ACCOUNT_LIMIT ?? '0',
        dailyCkdLimit: env.DAILY_CKD_LIMIT ?? '0', identityDailyCkdLimit: env.IDENTITY_DAILY_CKD_LIMIT ?? '0',
        dailyInviteUsdcMicroLimit: env.DAILY_INVITE_USDC_MICRO_LIMIT ?? '0', inviteAmountsMicro,
        marketContractId: env.MARKET_V2_CONTRACT_ID!, dailyPurchaseLimit: env.DAILY_PURCHASE_LIMIT ?? '0',
        identityDailyPurchaseLimit: env.IDENTITY_DAILY_PURCHASE_LIMIT ?? '0',
        dailyUploadLimit: env.DAILY_UPLOAD_LIMIT!, identityDailyUploadLimit: env.IDENTITY_DAILY_UPLOAD_LIMIT!,
        // Kept out of `numbers`: a release without these values must not switch the whole relayer off.
        devices: POSITIVE.test(env.DAILY_DEVICE_LIMIT ?? '') && POSITIVE.test(env.TICKET_DAILY_DEVICE_LIMIT ?? '')
            ? { dailyLimit: env.DAILY_DEVICE_LIMIT!, ticketDailyLimit: env.TICKET_DAILY_DEVICE_LIMIT! } : null,
        // Kept out of the checks above: a malformed allowlist closes uploads, not the whole relayer.
        uploadProfileHashAllowlist: !profileHashes.every((hash) => HEX64.test(hash)) ? 'invalid'
            : profileHashes.length > 0 ? [...new Set(profileHashes)] : null,
        inviteTtlMs: Number(env.INVITE_TTL_DAYS ?? 0) * 86_400_000, allowedOrigins,
    };
}
