// Public inputs for an isolated acceptance build. Never merge with a previous build's environment.
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { readFileSync } from 'node:fs';

const fields = ['googleClientId', 'ticketFingerprint', 'streamCustomerCode'];

// Reuse the locked OpenNext entrypoint and assets, without inheriting site routes, mail or variables.
export function directWebWorker() {
    const { main, assets, compatibility_date, compatibility_flags } = JSON.parse(
        readFileSync(new URL('../apps/web/wrangler.jsonc', import.meta.url), 'utf8'));
    const { workers } = planDirectTestnet();
    const limit = (name, namespace_id, limit) => ({ name, namespace_id, simple: { limit, period: 60 } });
    return {
        name: 'youtick-direct-01-web-testnet', main, assets, compatibility_date, compatibility_flags,
        workers_dev: false, preview_urls: false,
        routes: [{ pattern: workers.recovery.vars.PASSKEY_RP_ID, custom_domain: true }],
        ratelimits: [limit('NEAR_RPC_READ_RATE_LIMITER', '4101', 60), limit('NEAR_RPC_BROADCAST_RATE_LIMITER', '4102', 10)],
        observability: { enabled: false },
    };
}

export function directWebEnvironment(input) {
    if (!input || typeof input !== 'object' || Reflect.ownKeys(input).length !== fields.length
        || !fields.every(key => typeof Object.getOwnPropertyDescriptor(input, key)?.value === 'string')) {
        throw new Error('Invalid direct Web inputs');
    }
    const { googleClientId, ticketFingerprint, streamCustomerCode } = input;
    if (!/^[0-9]+-[A-Za-z0-9_-]{1,128}\.apps\.googleusercontent\.com$/.test(googleClientId)
        || googleClientId === '123-local.apps.googleusercontent.com'
        || !/^[a-f0-9]{64}$/.test(ticketFingerprint) || /^0+$/.test(ticketFingerprint)
        || !/^[a-z0-9]{8,64}$/.test(streamCustomerCode) || ['localhost', 'localtestnet'].includes(streamCustomerCode)) {
        throw new Error('Invalid direct Web inputs');
    }

    const { web, workers } = planDirectTestnet();
    return {
        ...web,
        NEXT_PUBLIC_APP_URL: workers.relayer.vars.ALLOWED_ORIGINS,
        NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2: 'false',
        NEXT_PUBLIC_V2_PRIVATE_LOGIN: 'false',
        NEXT_PUBLIC_V2_DIRECT_LOGIN: 'true',
        NEXT_PUBLIC_GOOGLE_CLIENT_ID: googleClientId,
        NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT: ticketFingerprint,
        NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED: 'true',
        NEXT_PUBLIC_V2_STUDIO_RECOVERY: 'false',
        NEXT_PUBLIC_V2_GOOGLE_STUDIO_RECOVERY: 'false',
        NEXT_PUBLIC_V2_CARD_RAIL: 'sandbox',
        NEXT_PUBLIC_V2_MEDIA_PROFILE: 'stream',
        NEXT_PUBLIC_STREAM_CUSTOMER_CODE: streamCustomerCode,
        NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL: 'false',
        NEXT_PUBLIC_ENABLE_CURRENT_CATALOG: 'false',
    };
}
