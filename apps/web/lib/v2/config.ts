// V2 ticket pages are available only when NEAR Auth is configured and every V2 endpoint is set.
import { APP_CONFIG, FEATURE_FLAGS, NEAR_CONFIG } from '../constants';
import { nearAuthConfig, type NearAuthConfig } from '../near-auth/config';

export interface V2Config {
    auth: NearAuthConfig;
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
        privateLogin?: string; fingerprint?: string; cryptoRail?: string;
    } = {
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
    const auth = env.auth === undefined ? nearAuthConfig() : env.auth;
    const relayerUrl = httpsOrigin(env.relayerUrl);
    const bridgeUrl = httpsOrigin(env.bridgeUrl);
    const marketContractId = env.marketContractId?.trim() ?? '';
    const gateAccountId = env.gateAccountId?.trim() ?? '';
    if (!auth || !relayerUrl || !bridgeUrl || !ACCOUNT_ID.test(marketContractId)) return null;
    const base = { auth, marketContractId, relayerUrl, bridgeUrl, paymentServiceUrl: httpsOrigin(env.paymentServiceUrl) };
    // Never substitute a public CKD login for a missing or incomplete private configuration.
    if (env.privateLogin === 'true') {
        if (auth.network !== 'testnet' || !env.fingerprint || !/^[a-f0-9]{64}$/.test(env.fingerprint)
            || env.cryptoRail !== 'off') return null;
        return { ...base, gateAccountId: 'private:v1', privateLoginFingerprint: env.fingerprint };
    }
    if ((env.privateLogin && env.privateLogin !== 'false') || env.fingerprint || !ACCOUNT_ID.test(gateAccountId)) return null;
    return { ...base, gateAccountId };
}
