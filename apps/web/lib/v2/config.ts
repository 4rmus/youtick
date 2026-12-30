// Direct and legacy identity profiles are mutually exclusive. Never silently change the key space.
import { APP_CONFIG, FEATURE_FLAGS, NEAR_CONFIG } from '../constants';
import { nearAuthConfig, type NearAuthConfig } from '../near-auth/config';

export interface V2Config {
    auth: NearAuthConfig | { network: 'testnet'; provider?: never; clientId?: never };
    direct?: { googleClientId: string; walletEnabled: boolean; recoveryEnabled?: boolean; googleRecoveryEnabled?: boolean; cardPayoutsEnabled?: boolean };
    marketContractId: string;
    gateAccountId: string;
    privateLoginFingerprint?: string;
    relayerUrl: string;
    bridgeUrl: string;
    /** VAT attestations; checkout is unavailable without it. */
    paymentServiceUrl: string | null;
}

// The upload client signs Bridge envelopes with NEAR_CONFIG.marketContractId, which must match V2.
export function studioEnabled(marketContractId: string): boolean {
    return FEATURE_FLAGS.enableStream && NEAR_CONFIG.marketContractId === marketContractId;
}

const ACCOUNT_ID = /^(?=.{2,64}$)[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

function httpsOrigin(value: string | undefined): string | null {
    try {
        const url = new URL(value ?? '');
        return url.protocol === 'https:' && url.origin === value?.replace(/\/$/, '') ? url.origin : null;
    } catch {
        return null;
    }
}

export function v2Config(
    env: {
        marketContractId?: string; gateAccountId?: string; relayerUrl?: string; bridgeUrl?: string; paymentServiceUrl?: string;
        auth?: NearAuthConfig | null;
        directLogin?: string; studioRecovery?: string; googleStudioRecovery?: string; network?: string; googleClientId?: string; legacyEnabled?: string; deviceLink?: string;
        privateLogin?: string; fingerprint?: string; cryptoRail?: string; cardPayouts?: string;
    } = {
        directLogin: process.env.NEXT_PUBLIC_V2_DIRECT_LOGIN,
        studioRecovery: process.env.NEXT_PUBLIC_V2_STUDIO_RECOVERY,
        googleStudioRecovery: process.env.NEXT_PUBLIC_V2_GOOGLE_STUDIO_RECOVERY,
        cardPayouts: process.env.NEXT_PUBLIC_V2_CARD_PAYOUTS,
        network: process.env.NEXT_PUBLIC_NEAR_NETWORK,
        googleClientId: process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID,
        legacyEnabled: process.env.NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2,
        deviceLink: process.env.NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED,
        privateLogin: process.env.NEXT_PUBLIC_V2_PRIVATE_LOGIN,
        fingerprint: process.env.NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT,
        cryptoRail: process.env.NEXT_PUBLIC_V2_CRYPTO_RAIL,
        marketContractId: process.env.NEXT_PUBLIC_MARKET_V2_CONTRACT_ID,
        gateAccountId: process.env.NEXT_PUBLIC_CKD_GATE_ACCOUNT_ID,
        relayerUrl: process.env.NEXT_PUBLIC_RELAYER_URL,
        bridgeUrl: APP_CONFIG.mediaBridgeUrl,
        paymentServiceUrl: process.env.NEXT_PUBLIC_PAYMENT_SERVICE_URL,
    },
): V2Config | null {
    const relayerUrl = httpsOrigin(env.relayerUrl);
    const bridgeUrl = httpsOrigin(env.bridgeUrl);
    const marketContractId = env.marketContractId?.trim() ?? '';
    const gateAccountId = env.gateAccountId?.trim() ?? '';
    if (!relayerUrl || !bridgeUrl || !ACCOUNT_ID.test(marketContractId)) return null;
    const common = { marketContractId, relayerUrl, bridgeUrl, paymentServiceUrl: httpsOrigin(env.paymentServiceUrl) };
    if (env.cardPayouts && env.cardPayouts !== 'false'
        && (env.cardPayouts !== 'true' || env.directLogin !== 'true' || !common.paymentServiceUrl)) return null;
    if (env.googleStudioRecovery && env.googleStudioRecovery !== 'false'
        && (env.googleStudioRecovery !== 'true' || env.studioRecovery !== 'true')) return null;
    if (env.studioRecovery && env.studioRecovery !== 'false'
        && (env.studioRecovery !== 'true' || env.directLogin !== 'true')) return null;
    if (env.directLogin === 'true') {
        if (env.network !== 'testnet' || !marketContractId.endsWith('.testnet') || env.legacyEnabled === 'true'
            || env.auth || gateAccountId || env.deviceLink !== 'true' || (env.privateLogin && env.privateLogin !== 'false')
            || !env.googleClientId || !/^[0-9]+-[A-Za-z0-9_-]{1,128}\.apps\.googleusercontent\.com$/.test(env.googleClientId)
            || !env.fingerprint || !/^[a-f0-9]{64}$/.test(env.fingerprint) || /^0+$/.test(env.fingerprint)
            || (env.cryptoRail && !['off', 'on'].includes(env.cryptoRail))) return null;
        return { ...common, auth: { network: 'testnet' }, gateAccountId: 'private:v1',
            privateLoginFingerprint: env.fingerprint,
            direct: { googleClientId: env.googleClientId, walletEnabled: env.cryptoRail === 'on',
                ...(env.cardPayouts === 'true' ? { cardPayoutsEnabled: true } : {}),
                ...(env.studioRecovery === 'true' ? { recoveryEnabled: true } : {}),
                ...(env.googleStudioRecovery === 'true' ? { googleRecoveryEnabled: true } : {}) } };
    }
    if ((env.directLogin && env.directLogin !== 'false') || env.googleClientId) return null;
    const auth = env.auth === undefined ? nearAuthConfig() : env.auth;
    if (!auth) return null;
    const base = { auth, ...common };
    // Never substitute a public CKD login for a missing or incomplete private configuration.
    if (env.privateLogin === 'true') {
        if (auth.network !== 'testnet' || !env.fingerprint || !/^[a-f0-9]{64}$/.test(env.fingerprint)
            || env.cryptoRail !== 'off') return null;
        return { ...base, gateAccountId: 'private:v1', privateLoginFingerprint: env.fingerprint };
    }
    if ((env.privateLogin && env.privateLogin !== 'false') || env.fingerprint || !ACCOUNT_ID.test(gateAccountId)) return null;
    return { ...base, gateAccountId };
}
