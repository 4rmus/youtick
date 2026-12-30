// Build only the public configuration of the five new Workers. The protected
// job verifies resource ownership and supplies the listed secrets separately.
import { createPublicKey } from 'node:crypto';
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { DIRECT_DLQ, DIRECT_QUEUE } from './direct-testnet-resources.mjs';
import { directWebEnvironment } from './direct-testnet-web.mjs';
import { COMPONENTS, MEDIA_ACCOUNT, paymentsD1Id } from './v2-testnet-release.mjs';
import { FIXED_VARS, STREAM } from './v2-testnet-bridge-release.mjs';

// Public Google Web client. Restricted to the direct-01 HTTPS origin in Google Auth Platform.
export const DIRECT_GOOGLE_CLIENT_ID = '799637065610-cf30k4l2nj8l2jl6hdkque2mgvlbv2sm.apps.googleusercontent.com';

const resourceFields = ['payments', 'catalog', 'queue', 'dlq', 'subscription'];
const publicFields = ['googleClientId', 'ticketFingerprint', 'streamCustomerCode', 'streamSigningKeyId',
    'streamSigningPublicKey', 'startBlockHeight', 'creatorIds', 'cleengPublisherId'];
const hexId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) && !/^0+$/.test(value);

function requireFields(input, allowed) {
    if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
        || Reflect.ownKeys(input).some(name => !allowed.includes(name) || !Object.hasOwn(Object.getOwnPropertyDescriptor(input, name), 'value'))) {
        throw new Error('Invalid direct Worker fields');
    }
}

function validateResources(resources) {
    requireFields(resources, resourceFields);
    if (resourceFields.some(name => !Object.hasOwn(resources, name) || typeof resources[name] !== 'string')
        || new Set(resourceFields.map(name => resources[name])).size !== resourceFields.length
        || ![resources.queue, resources.dlq, resources.subscription].every(hexId)) throw new Error('Invalid direct resources');
    // Both databases must reject the V1 catalog and the all-zero sentinel.
    paymentsD1Id(resources.payments);
    paymentsD1Id(resources.catalog);
}

function freshSigningKey(value) {
    if (typeof value !== 'string' || value.length > 4096 || value === STREAM.signingPublicKey) return false;
    try {
        const pem = Buffer.from(value, 'base64');
        if (pem.toString('base64') !== value || !pem.toString().startsWith('-----BEGIN PUBLIC KEY-----')) return false;
        const key = createPublicKey(pem);
        return key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength >= 2048
            && pem.equals(Buffer.from(key.export({ type: 'spki', format: 'pem' })));
    } catch { return false; }
}

function acceptanceVars(settings) {
    const { startBlockHeight, creatorIds, cleengPublisherId, streamSigningKeyId, streamSigningPublicKey } = settings;
    if (typeof startBlockHeight !== 'string' || !/^[1-9][0-9]{0,15}$/.test(startBlockHeight)
        || !Number.isSafeInteger(Number(startBlockHeight))
        || typeof cleengPublisherId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(cleengPublisherId)
        || !Array.isArray(creatorIds) || creatorIds.length < 1 || creatorIds.length > 10
        || new Set(creatorIds).size !== creatorIds.length
        || ![...creatorIds].every(id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id) && !/^0+$/.test(id))
        || !hexId(streamSigningKeyId) || streamSigningKeyId === STREAM.signingKeyId
        || !freshSigningKey(streamSigningPublicKey)) throw new Error('Invalid direct acceptance settings');
    return {
        payments: { CLEENG_PUBLISHER_ID: cleengPublisherId },
        catalog: { READ_MODEL_START_BLOCK_HEIGHT: startBlockHeight },
        bridge: {
            MEDIA_CREATOR_ALLOWLIST: creatorIds.join(','),
            STREAM_ACCOUNT_ID: MEDIA_ACCOUNT.accountId, STREAM_CUSTOMER_CODE: STREAM.customerCode,
            STREAM_SIGNING_KEY_ID: streamSigningKeyId, STREAM_SIGNING_PUBLIC_KEY: streamSigningPublicKey,
            STREAM_MAX_DURATION_SECONDS: STREAM.maxDurationSeconds, STREAM_STORAGE_MINUTES_CAPACITY: STREAM.storageMinutesCapacity,
            STREAM_RESERVATION_SECONDS_BUDGET: STREAM.reservationSecondsBudget, STREAM_STUCK_TIMEOUT_MS: STREAM.stuckTimeoutMs,
        },
    };
}

function limiter(name, namespace_id, limit) {
    return { name, namespace_id, simple: { limit, period: 60 } };
}

// Create SQLite namespaces within the new Worker only. Never transfer a legacy class.
function objects(classes) {
    return {
        durable_objects: { bindings: Object.entries(classes).map(([name, class_name]) => ({ name, class_name })) },
        migrations: [{ tag: 'direct-01-v1', new_sqlite_classes: Object.values(classes) }],
    };
}

export function directWorkerConfigs({ mode, resources, settings = {} }) {
    if (!['closed', 'login', 'acceptance'].includes(mode)) throw new Error('Unknown direct stage');
    validateResources(resources);
    requireFields(settings, publicFields);
    const { workers } = planDirectTestnet();
    const login = mode !== 'closed';
    const accept = mode === 'acceptance';
    const { googleClientId, ticketFingerprint, streamCustomerCode } = settings;
    if (login) {
        directWebEnvironment({ googleClientId, ticketFingerprint, streamCustomerCode });
        if (streamCustomerCode !== STREAM.customerCode || googleClientId !== DIRECT_GOOGLE_CLIENT_ID) {
            throw new Error('Direct provider mismatch');
        }
    }
    const identity = login ? { GOOGLE_CLIENT_ID: googleClientId, PRIVATE_TICKET_FINGERPRINT: ticketFingerprint } : {};
    const active = accept ? acceptanceVars(settings) : {};
    const authFlags = { DIRECT_LOGIN_ENABLED: String(login), PRIVATE_LOGIN_ENABLED: 'false', ...identity };
    const entry = (role, vars, bindings, secretNames) => {
        const spec = workers[role];
        const customDomain = role === 'payments' || role === 'relayer';
        const config = {
            name: spec.name, main: 'index.js', workers_dev: role === 'bridge' || role === 'catalog', preview_urls: false,
            ...(customDomain && { routes: [{ pattern: new URL(spec.origin).hostname, custom_domain: true }] }),
            compatibility_date: '2024-09-23',
            compatibility_flags: ['nodejs_compat', 'handle_cross_request_promise_resolution'],
            observability: { enabled: false },
            vars: { ...spec.vars, ...vars },
            ...(spec.database && { d1_databases: [{
                binding: spec.binding, database_name: spec.database,
                database_id: role === 'payments' ? resources.payments : resources.catalog, migrations_dir: 'migrations',
            }] }),
            ...bindings,
        };
        return { config, secretNames };
    };
    return {
        recovery: entry('recovery', authFlags, {
            compatibility_flags: ['handle_cross_request_promise_resolution'],
            ...objects({ DIRECT_IDENTITY: 'DirectIdentity' }),
        }, login ? ['PRIVATE_TICKET_KEY_V1'] : []),
        relayer: entry('relayer', {
            ...authFlags, RELAYER_ENABLED: String(login), RELAYER_MUTATIONS_ENABLED: String(login),
            DAILY_DEVICE_LIMIT: '1000', TICKET_DAILY_DEVICE_LIMIT: '6', DAILY_UPLOAD_LIMIT: '100', IDENTITY_DAILY_UPLOAD_LIMIT: '5',
            UPLOAD_PROFILE_HASH_ALLOWLIST: COMPONENTS.relayer.vars.UPLOAD_PROFILE_HASH_ALLOWLIST,
        }, {
            ...objects({ RELAYER_CONTROL: 'RelayerControl', SCREENINGS: 'ScreeningDetails' }),
            services: [{ binding: 'PRIVATE_TICKET_RECOVERY', service: workers.recovery.name }],
            ratelimits: [limiter('RELAYER_RATE_LIMITER', '4201', 10), limiter('SCREENING_READ_LIMITER', '4202', 180)],
        }, login ? ['NEAR_RPC_URL', 'RELAYER_PRIVATE_KEY'] : []),
        payments: entry('payments', {
            ...active.payments, PAYMENT_SERVICE_ENABLED: String(accept), CARD_PATH_ENABLED: String(accept),
            VAT_POLICY: 'fixed-testnet', VAT_RATE_BPS: '2000', VAT_KEY_VERSION: '1',
        }, {
            ...objects({ CARD_OPERATOR: 'CardOperator' }),
            ratelimits: [limiter('PAYMENT_RATE_LIMITER', '4203', 20)],
            triggers: { crons: accept ? ['*/5 * * * *'] : [] },
        }, accept ? ['NEAR_RPC_URL', 'VAT_SIGNER_PRIVATE_KEY', 'PAYMENT_OPERATOR_PRIVATE_KEY', 'CARD_REFERENCE_SECRET',
            'CLEENG_PUBLISHER_TOKEN', 'CLEENG_WEBHOOK_SECRET', 'CARD_EARNINGS_TOKEN'] : []),
        catalog: entry('catalog', {
            ...active.catalog, READ_MODEL_ENABLED: String(accept), READ_MODEL_INGESTION_ENABLED: String(accept),
            READ_MODEL_MAX_BLOCKS_PER_RUN: '180', READ_MODEL_CURRENT_CATALOG_ENABLED: 'false',
            READ_MODEL_BACKFILL_CONTINUE_ENABLED: 'false',
        }, {
            compatibility_date: '2026-08-10', compatibility_flags: ['nodejs_compat'],
            triggers: { crons: accept ? ['* * * * *'] : [] },
        }, accept ? ['READ_MODEL_NEAR_RPC_URL'] : []),
        bridge: entry('bridge', {
            ...active.bridge, MEDIA_BRIDGE_ENABLED: String(accept), MEDIA_NEW_UPLOADS_ENABLED: String(accept),
            MEDIA_PLAYBACK_ISSUANCE_ENABLED: String(accept), MEDIA_PLAYBACK_V3_ENABLED: String(accept),
            MEDIA_PROVIDER_MUTATIONS_ENABLED: String(accept), MEDIA_OPERATOR_MUTATIONS_ENABLED: String(accept),
            MEDIA_PROVIDER_STREAM_ENABLED: String(accept), MEDIA_WEBHOOK_QUEUE_ENABLED: 'false',
            DIRECT_STREAM_EVENTS_ENABLED: String(accept), ...(accept && { DIRECT_STREAM_SUBSCRIPTION_ID: resources.subscription }),
            MEDIA_MONTHLY_OPERATION_BUDGET_USD_MICROS: FIXED_VARS.MEDIA_MONTHLY_OPERATION_BUDGET_USD_MICROS,
            MEDIA_JOB_OPERATION_RESERVATION_USD_MICROS: FIXED_VARS.MEDIA_JOB_OPERATION_RESERVATION_USD_MICROS,
            MEDIA_OPERATOR_ID: 'youtick-direct-01-operator', NEAR_OPERATOR_KEY_EPOCH: '1', MULTI_ASSET_PAYMENTS_MODE: 'off',
        }, {
            compatibility_flags: ['nodejs_compat', 'fetch_redirect_error', 'handle_cross_request_promise_resolution'],
            ...objects({ STREAM_CONTROL: 'StreamControl' }),
            version_metadata: { binding: 'CF_VERSION_METADATA' }, triggers: { crons: [] },
            ratelimits: [limiter('PUBLIC_BETA_RATE_LIMITER', '4204', 30)],
            queues: { consumers: accept ? [{
                queue: DIRECT_QUEUE, dead_letter_queue: DIRECT_DLQ,
                max_batch_size: 10, max_batch_timeout: 5, max_retries: 3, max_concurrency: 1,
            }] : [] },
        }, accept ? ['NEAR_RPC_URL', 'MEDIA_OPERATOR_TOKEN', 'NEAR_OPERATOR_PRIVATE_KEY', 'STREAM_API_TOKEN',
            'STREAM_SIGNING_KEY_PEM', 'DIRECT_CARD_EARNINGS_TOKEN'] : []),
    };
}
