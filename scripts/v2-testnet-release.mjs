#!/usr/bin/env node
// V2 testnet release for the relayer, payment-service and read-model Workers (docs/v2-testnet-runbook.md, Workers).
// The relayer and the payment service deploy to the default V2 Cloudflare account on custom domains; the read
// model deploys to the media account on its workers.dev host (M1.5, docs/v2-testnet-runbook.md, Media account).
// Run only by .github/workflows/deploy-v2-testnet.yml:
//   write-config <component> <dry-run-outdir>              prepare job, no secrets
//   check <release-dir> <sha> <mode> [card]                prepare job, dry run
//   deploy <sha> <release-dir> <receipt> <mode> [card]     deploy job, environment v2-testnet
// The Worker bytes come from `wrangler deploy --dry-run --outdir` in the prepare job; this script never bundles.
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

export const WRANGLER_VERSION = '4.173.1';
export const MODES = Object.freeze(['closed', 'acceptance', 'preview']);
/** The payment service's card path (roadmap E8.3): `off`, or on with the Cleeng sandbox (acceptance only). */
export const CARD_PATHS = Object.freeze(['off', 'sandbox']);
export const PARENT = 'youtick-dev-v3.testnet';
export const MARKET_V2 = `v2-market-261215.${PARENT}`;
const RELAYER = `v2-relayer-261215.${PARENT}`;
const CKD_GATE = `v2-ckd-gate-261215.${PARENT}`;
export const PAYMENT_OPERATOR = `v2-payments-261215.${PARENT}`;
/** The only methods the card path's function-call key may call (gate E8.0); never a full-access key. */
export const CARD_OPERATOR_METHODS = Object.freeze(['issue_card_ticket', 'void_card_ticket']);
/** Cleeng sandbox publisher (broadcaster) id, public; created by the owner on 2026-10-15. */
export const CLEENG_SANDBOX_PUBLISHER_ID = '154746265';
// Preview requires separate callback approval from NEAR Auth (docs/v2-testnet-runbook.md).
export const ACCEPTANCE_ORIGIN = 'http://localhost:3000';
export const PREVIEW_ORIGIN = 'https://preview.youtick.net';
export const PREVIEW_ORIGINS = `${ACCEPTANCE_ORIGIN},${PREVIEW_ORIGIN}`;
export const DENIED_ORIGIN = 'https://release-smoke.invalid';
const VAT_KEY_VERSION = '1';
// Block verified after the new Market and gate were initialized and before any creator upload.
// The existing D1 tables partition records and finality watermarks by network and contract.
export const READ_MODEL_START_BLOCK_HEIGHT = '282290607';
export const READ_MODEL_D1_NAME = 'youtick-market-read-model-v2-testnet';
export const READ_MODEL_D1_BINDING = 'MARKET_READ_MODEL';
const V1_READ_MODEL_D1_ID = '50b1e14f-2b06-444b-98cf-b828f11277ef';
const D1_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// M1.5 (owner decisions OD2, OD14, OD16 of 2026-10-22): the read model and the Bridge move to a separate
// Cloudflare account, "media", and serve from its workers.dev subdomain; the relayer and the payment service
// stay in the default V2 account. The account id is not secret. The owner registers the workers.dev
// subdomain and replaces the sentinel below in one commit (docs/v2-testnet-runbook.md, Media account);
// until then every path that needs a media host fails with media_account_unconfigured.
export const MEDIA_ACCOUNT = Object.freeze({
    accountId: '6caaaf27c430b5da0ce18f68f35c1dcb',
    workersSubdomain: 'kocoinci',
});
const WORKERS_SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
let mediaAccountOverride = null;

/**
 * Tests only: replaces fields of MEDIA_ACCOUNT for this process (null restores it). The release commands
 * never call it, and the result is validated like MEDIA_ACCOUNT itself.
 */
export function setMediaAccountOverride(fields) {
    mediaAccountOverride = fields ? Object.freeze({ ...MEDIA_ACCOUNT, ...fields }) : null;
}

/** The media account id alone, checked: 32 hex digits, not all zeros. It does not need the subdomain. */
export function mediaAccountId() {
    const { accountId } = mediaAccountOverride ?? MEDIA_ACCOUNT;
    if (!/^[a-f0-9]{32}$/.test(accountId ?? '') || /^0+$/.test(accountId)) fail('media_account_unconfigured');
    return accountId;
}

/** The media account, checked: a valid account id and a registered workers.dev subdomain. */
export function mediaAccount() {
    const account = mediaAccountOverride ?? MEDIA_ACCOUNT;
    mediaAccountId();
    if (!WORKERS_SUBDOMAIN.test(account.workersSubdomain ?? '')) fail('media_account_unconfigured');
    return account;
}

export function workersDevHost(worker) {
    return `${worker}.${mediaAccount().workersSubdomain}.workers.dev`;
}

/** Where a component answers: its custom domain, or its workers.dev host in the media account. */
export function componentHost(spec) {
    return spec.domain ?? workersDevHost(spec.worker);
}

export function readModelD1Id(value) {
    if (!D1_ID.test(value ?? '')) fail('read_model_d1_id_invalid');
    if (value === V1_READ_MODEL_D1_ID) fail('read_model_d1_is_v1');
    return value;
}

// The payment service's refund request inbox. Created by the owner like the read model's database; its
// id is the repository variable V2_PAYMENTS_D1_ID. The repository config carries an all-zero placeholder.
export const PAYMENTS_D1_NAME = 'youtick-payments-v2-testnet';
export const PAYMENTS_D1_BINDING = 'REFUNDS';

export function paymentsD1Id(value) {
    if (!D1_ID.test(value ?? '') || /^[0-]+$/.test(value)) fail('payments_d1_id_invalid');
    if (value === V1_READ_MODEL_D1_ID) fail('payments_d1_is_v1_read_model');
    return value;
}

export const COMPONENTS = Object.freeze({
    relayer: Object.freeze({
        dir: 'workers/relayer',
        worker: 'youtick-relayer-v2-testnet',
        domain: 'relayer-v2-testnet.youtick.net',
        flags: Object.freeze(['RELAYER_ENABLED', 'RELAYER_MUTATIONS_ENABLED']),
        vars: Object.freeze({
            NEAR_NETWORK: 'testnet',
            RELAYER_ACCOUNT_ID: RELAYER,
            NEAR_AUTH_CLIENT_ID: 'np8paqIpMWmNbzT4xAvOOapZBjsOpptl',
            CKD_GATE_ACCOUNT_IDS: CKD_GATE,
            MARKET_V2_CONTRACT_ID: MARKET_V2,
            ALLOWED_ORIGINS: ACCEPTANCE_ORIGIN,
            // Device links (`add_device`, decision O12): without both the device routes answer devices_disabled.
            // Renewals are charged per ticket only; at most 30 TGas each.
            DAILY_DEVICE_LIMIT: '1000',
            TICKET_DAILY_DEVICE_LIMIT: '6',
            // Gate M2-G7: the profile hashes an upload may name, comma-separated 64 hex. Empty = any hash (the
            // relayer's behaviour before M2-G7). Filled on 2026-10-22 (M3) with the `hash` of
            // protocol/paid-media-v1/stream-profile.json (`node scripts/check-paid-media-v1.mjs` prints it), deployed
            // with the Bridge's Stream flag (docs/v2-testnet-runbook.md, Stream cutover inputs): from then on only a
            // web build with NEXT_PUBLIC_V2_MEDIA_PROFILE=stream can start a V2 upload.
            UPLOAD_PROFILE_HASH_ALLOWLIST: '1128da32be3187c804326ef68a3c4c5344b47fc956a09ee88f8c0779ea5f4c64',
        }),
        secrets: Object.freeze(['NEAR_RPC_URL', 'RELAYER_PRIVATE_KEY', 'RELAYER_ADMIN_TOKEN', 'PRIVATE_TICKET_KEY_V1']),
        smokePath: '/v1/ckd',
        disabledError: 'relayer_disabled',
    }),
    'payment-service': Object.freeze({
        dir: 'workers/payment-service',
        worker: 'youtick-payment-service-v2-testnet',
        domain: 'pay-v2-testnet.youtick.net',
        flags: Object.freeze(['PAYMENT_SERVICE_ENABLED']),
        vars: Object.freeze({
            NEAR_NETWORK: 'testnet',
            MARKET_V2_CONTRACT_ID: MARKET_V2,
            VAT_KEY_VERSION,
            ALLOWED_ORIGINS: ACCEPTANCE_ORIGIN,
        }),
        secrets: Object.freeze(['NEAR_RPC_URL', 'VAT_SIGNER_PRIVATE_KEY', 'REFUND_ADMIN_TOKEN', 'CARD_EARNINGS_TOKEN', 'CARD_PAYOUT_REVIEWER_ID']),
        smokePath: '/v1/vat-attestations',
        disabledError: 'payment_service_disabled',
        d1: Object.freeze({ binding: PAYMENTS_D1_BINDING, name: PAYMENTS_D1_NAME, idEnv: 'PAYMENTS_D1_ID', validate: paymentsD1Id }),
    }),
    // W3: the derived read model of Market V2; the Bridge's 30-day release job reads its D1 directly.
    // M1.5: it lives in the media account with the Bridge and its D1, and serves from workers.dev.
    'read-model': Object.freeze({
        dir: 'read-model',
        worker: 'youtick-market-read-model-v2-testnet',
        account: 'media',
        workersDev: true,
        flags: Object.freeze(['READ_MODEL_ENABLED', 'READ_MODEL_INGESTION_ENABLED']),
        vars: Object.freeze({
            VIDEO_ENVIRONMENT: 'v2-testnet',
            MARKET_CONTRACT_ID: MARKET_V2,
            READ_MODEL_NETWORK: 'testnet',
            READ_MODEL_CONTRACT_ID: MARKET_V2,
            READ_MODEL_START_BLOCK_HEIGHT,
            READ_MODEL_MAX_BLOCKS_PER_RUN: '180',
            READ_MODEL_WEB_ORIGIN: ACCEPTANCE_ORIGIN,
            READ_MODEL_CURRENT_CATALOG_ENABLED: 'false',
            READ_MODEL_BACKFILL_ENABLED: 'false',
            READ_MODEL_BACKFILL_CONTINUE_ENABLED: 'false',
        }),
        secrets: Object.freeze(['READ_MODEL_NEAR_RPC_URL']),
        smokePath: '/__health',
        disabledError: null,
        d1: Object.freeze({ binding: READ_MODEL_D1_BINDING, name: READ_MODEL_D1_NAME, idEnv: 'READ_MODEL_D1_ID', validate: readModelD1Id }),
    }),
});

function fail(message) {
    throw new Error(`v2_testnet_release_${message}`);
}

/**
 * The deployed config is the repository wrangler.toml with three changes: the bundled `index.js` as entry,
 * no preview URLs and workers.dev only for a `workersDev` component (the others serve from their custom
 * domain alone), and NEAR_RPC_URL removed from [vars] because it is uploaded as a secret. Every remaining
 * placeholder must be overridden by the release vars.
 */
export function sanitizeWranglerConfig(source, component, { d1Id, privateLogin = false } = {}) {
    const spec = COMPONENTS[component] ?? fail('component_unknown');
    const lines = source.split('\n');
    let section = '';
    let mainSeen = false;
    let d1Seen = false;
    const out = [];
    for (const line of lines) {
        const header = /^\s*\[+([^\]]+)\]+\s*$/.exec(line);
        if (header) section = header[1].trim();
        if (!section && /^main\s*=/.test(line)) {
            out.push('main = "index.js"', `workers_dev = ${spec.workersDev ? 'true' : 'false'}`, 'preview_urls = false');
            mainSeen = true;
            continue;
        }
        // The read model's config already turns these off; the sanitizer writes them next to `main`.
        if (!section && /^(workers_dev|preview_urls)\s*=\s*false\s*$/.test(line)) continue;
        if (!section && spec.workersDev && /^workers_dev\s*=\s*true\s*$/.test(line)) continue;
        if (!section && /^(workers_dev|preview_urls|routes|route)\s*=/.test(line)) fail('config_routing_unexpected');
        if (section === 'services') fail('config_binding_unexpected');
        if (section === 'd1_databases') {
            // Each V2 component has its own database; the repository config names a V1 or placeholder one.
            if (!spec.d1) fail('config_binding_unexpected');
            const entry = /^(binding|database_name|database_id)\s*=/.exec(line);
            if (entry?.[1] === 'binding') out.push(`binding = ${JSON.stringify(spec.d1.binding)}`);
            else if (entry?.[1] === 'database_name') out.push(`database_name = ${JSON.stringify(spec.d1.name)}`);
            else if (entry?.[1] === 'database_id') {
                out.push(`database_id = ${JSON.stringify(spec.d1.validate(d1Id))}`);
                d1Seen = true;
            } else out.push(line);
            continue;
        }
        if (section === 'vars') {
            const entry = /^([A-Z0-9_]+)\s*=\s*"(.*)"\s*$/.exec(line);
            if (entry?.[1] === 'NEAR_RPC_URL') continue;
            if (entry && /<[^>]*>/.test(entry[2]) && !Object.hasOwn(spec.vars, entry[1])) fail(`config_placeholder_${entry[1]}`);
            if (entry && (spec.secrets.includes(entry[1]) || /^PRIVATE_TICKET_KEY_V/.test(entry[1]))) fail(`config_secret_in_vars_${entry[1]}`);
        }
        out.push(line);
    }
    if (!mainSeen) fail('config_main_missing');
    if (spec.d1 && !d1Seen) fail('config_d1_missing');
    if (component === 'relayer' && privateLogin) {
        out.push('[[services]]', 'binding = "PRIVATE_TICKET_RECOVERY"', 'service = "youtick-card-recovery-v2-testnet"', '');
    }
    return out.join('\n');
}

export function cardPath(mode, card = 'off') {
    if (!CARD_PATHS.includes(card)) fail('card_path_invalid');
    if (card !== 'off' && mode !== 'acceptance') fail('card_path_requires_acceptance');
    return card;
}

/** The relayer's UPLOAD_PROFILE_HASH_ALLOWLIST: empty, or distinct comma-separated lowercase SHA-256 hex digests. */
export function uploadProfileHashAllowlist(value) {
    if (value === '') return value;
    const hashes = value.split(',');
    if (!hashes.every((hash) => /^[0-9a-f]{64}$/.test(hash)) || new Set(hashes).size !== hashes.length) fail('upload_profile_hash_allowlist_invalid');
    return value;
}

function checkPrivateLogin(mode, card, enabled) {
    if (typeof enabled !== 'boolean' || (enabled && (mode !== 'acceptance' || card !== 'sandbox'))) {
        fail('private_login_requires_sandbox');
    }
}

export function releaseVars(component, mode, card = 'off', privateLogin = false) {
    checkPrivateLogin(mode, card, privateLogin);
    const spec = COMPONENTS[component] ?? fail('component_unknown');
    if (!MODES.includes(mode)) fail('mode_invalid');
    if (component === 'relayer') uploadProfileHashAllowlist(spec.vars.UPLOAD_PROFILE_HASH_ALLOWLIST);
    const flags = Object.fromEntries(spec.flags.map((flag) => [flag, mode === 'closed' ? 'false' : 'true']));
    if (mode === 'preview' && component !== 'read-model') flags.ALLOWED_ORIGINS = PREVIEW_ORIGINS;
    if (component === 'relayer' && privateLogin) {
        flags.PRIVATE_LOGIN_ENABLED = 'true';
        flags.CKD_GATE_ACCOUNT_IDS = '';
    }
    if (component !== 'payment-service') return { ...spec.vars, ...flags };
    // The card path is its own switch: an acceptance release without it keeps every card route at 503.
    const cardVars = cardPath(mode, card) === 'sandbox'
        ? { CARD_PATH_ENABLED: 'true', PAYMENT_OPERATOR_ID: PAYMENT_OPERATOR, CLEENG_ENVIRONMENT: 'sandbox',
            CLEENG_PUBLISHER_ID: CLEENG_SANDBOX_PUBLISHER_ID, CARD_PAYOUTS_ENABLED: 'false' }
        : { CARD_PATH_ENABLED: 'false' };
    return { ...spec.vars, ...flags, ...cardVars };
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Decode(value) {
    if (typeof value !== 'string' || !value || [...value].some((char) => !B58.includes(char))) fail('base58_invalid');
    let number = 0n;
    for (const char of value) number = number * 58n + BigInt(B58.indexOf(char));
    const bytes = [];
    while (number > 0n) {
        bytes.unshift(Number(number % 256n));
        number /= 256n;
    }
    for (const char of value) {
        if (char !== '1') break;
        bytes.unshift(0);
    }
    return Uint8Array.from(bytes);
}

export function base58Encode(bytes) {
    let number = BigInt(`0x${Buffer.from(bytes).toString('hex') || '0'}`);
    let out = '';
    while (number > 0n) {
        out = B58[Number(number % 58n)] + out;
        number /= 58n;
    }
    for (const byte of bytes) {
        if (byte !== 0) break;
        out = `1${out}`;
    }
    return out;
}

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** NEAR `ed25519:<base58 seed||public>` secret key -> `ed25519:<base58 public>`, checking both halves agree. */
export function nearPublicKey(secret) {
    if (typeof secret !== 'string' || !/^ed25519:[1-9A-HJ-NP-Za-km-z]{80,100}$/.test(secret)) fail('near_secret_key_invalid');
    const bytes = base58Decode(secret.slice('ed25519:'.length));
    if (bytes.length !== 64) fail('near_secret_key_invalid');
    const derived = createPublicKey(createPrivateKey({
        key: Buffer.concat([ED25519_PKCS8_PREFIX, bytes.subarray(0, 32)]), format: 'der', type: 'pkcs8',
    })).export({ format: 'jwk' }).x;
    if (Buffer.from(derived, 'base64url').compare(Buffer.from(bytes.subarray(32))) !== 0) fail('near_secret_key_mismatch');
    return `ed25519:${base58Encode(bytes.subarray(32))}`;
}

// Overwrite a previous binding when the owner removes this optional permission.
// Both Workers reject the short sentinel before authenticating or issuing a request.
export function cardEarningsToken(env) {
    const token = env.CARD_EARNINGS_TOKEN;
    if (!token) return 'disabled';
    if (!/^[A-Za-z0-9_+\/=-]{32,256}$/.test(token) || [env.RELAYER_ADMIN_TOKEN, env.REFUND_ADMIN_TOKEN, env.CARD_REFERENCE_SECRET,
        env.CLEENG_PUBLISHER_TOKEN, env.CLEENG_WEBHOOK_SECRET, env.MEDIA_OPERATOR_TOKEN, env.STREAM_API_TOKEN,
        env.STREAM_WEBHOOK_SECRET, env.STREAM_WEBHOOK_SECRET_PREVIOUS, env.CLOUDFLARE_API_TOKEN, env.MEDIA_CLOUDFLARE_API_TOKEN,
        env.CARD_PAYOUT_REVIEWER_ID].includes(token)) fail('card_earnings_token_invalid');
    return token;
}

export function validateRpcUrl(value) {
    let url;
    try {
        url = new URL(value);
    } catch {
        fail('near_rpc_url_invalid');
    }
    if (value !== value.trim() || /[<>\s]|replace|placeholder/i.test(value) || url.protocol !== 'https:'
        || url.username || url.password || url.hash || url.hostname === 'rpc.testnet.near.org') fail('near_rpc_url_invalid');
    return value;
}

/**
 * Reads and checks the deploy job's environment; nothing here is echoed. The media account's credentials
 * are only read here; deployRelease checks them with mediaCredentials() before the preflight, because
 * every release deploys the read model.
 */
export function releaseSecrets(env, card = 'off', privateLogin = false) {
    // The deployment job never receives the managed root. A disabled marker clears its legacy binding.
    const pin = env.PRIVATE_TICKET_FINGERPRINT;
    if (env.PRIVATE_TICKET_KEY_V1 || env.PRIVATE_TICKET_KEY_V2 || (privateLogin && (card !== 'sandbox'
        || !/^[a-f0-9]{64}$/.test(pin ?? '') || /^0+$/.test(pin)
        || [env.RELAYER_ADMIN_TOKEN, env.REFUND_ADMIN_TOKEN, env.CARD_REFERENCE_SECRET, env.CARD_EARNINGS_TOKEN,
            env.CLEENG_PUBLISHER_TOKEN, env.CARD_PAYOUT_REVIEWER_ID, env.CLOUDFLARE_API_TOKEN,
            env.MEDIA_CLOUDFLARE_API_TOKEN].includes(pin)))) {
        fail('private_ticket_key_invalid');
    }
    if (!/^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? '') || !env.CLOUDFLARE_API_TOKEN?.trim()) fail('cloudflare_credentials_invalid');
    if (env.CLOUDFLARE_ACCOUNT_ID === mediaAccountId()) fail('cloudflare_default_account_is_media');
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(env.RELAYER_ADMIN_TOKEN ?? '')) fail('relayer_admin_token_invalid');
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(env.REFUND_ADMIN_TOKEN ?? '')) fail('refund_admin_token_invalid');
    if (env.REFUND_ADMIN_TOKEN === env.RELAYER_ADMIN_TOKEN) fail('admin_tokens_must_differ');
    const rpc = validateRpcUrl(env.NEAR_RPC_URL ?? '');
    const payment = { NEAR_RPC_URL: rpc, VAT_SIGNER_PRIVATE_KEY: env.VAT_SIGNER_PRIVATE_KEY, REFUND_ADMIN_TOKEN: env.REFUND_ADMIN_TOKEN };
    const relayerPublicKey = nearPublicKey(env.RELAYER_PRIVATE_KEY);
    const vatPublicKey = nearPublicKey(env.VAT_SIGNER_PRIVATE_KEY);
    let cardOperatorPublicKeys = [];
    if (card === 'sandbox') {
        const keys = (env.PAYMENT_OPERATOR_PRIVATE_KEY ?? '').split(',');
        if (keys.length > 4) fail('card_operator_key_count');
        cardOperatorPublicKeys = keys.map(nearPublicKey);
        if (new Set(cardOperatorPublicKeys).size !== keys.length
            || cardOperatorPublicKeys.some(key => key === relayerPublicKey || key === vatPublicKey)) fail('card_operator_key_reused');
        if (!/^[0-9a-f]{64}$/.test(env.CARD_REFERENCE_SECRET ?? '')) fail('card_reference_secret_invalid');
        if (!/^[\x21-\x7e]{16,4096}$/.test(env.CLEENG_PUBLISHER_TOKEN ?? '')) fail('cleeng_publisher_token_invalid');
        if (!/^whsec_[A-Za-z0-9+/=_-]{16,200}$/.test(env.CLEENG_WEBHOOK_SECRET ?? '')) fail('cleeng_webhook_secret_invalid');
        if (env.CARD_PAYOUT_REVIEWER_ID && !/^[a-f0-9]{64}$/.test(env.CARD_PAYOUT_REVIEWER_ID)) fail('card_reviewer_invalid');
        Object.assign(payment, {
            CARD_EARNINGS_TOKEN: cardEarningsToken(env), CARD_PAYOUT_REVIEWER_ID: env.CARD_PAYOUT_REVIEWER_ID || 'disabled',
            PAYMENT_OPERATOR_PRIVATE_KEY: env.PAYMENT_OPERATOR_PRIVATE_KEY, CARD_REFERENCE_SECRET: env.CARD_REFERENCE_SECRET,
            CLEENG_PUBLISHER_TOKEN: env.CLEENG_PUBLISHER_TOKEN, CLEENG_WEBHOOK_SECRET: env.CLEENG_WEBHOOK_SECRET,
        });
    }
    return {
        cloudflare: { accountId: env.CLOUDFLARE_ACCOUNT_ID, apiToken: env.CLOUDFLARE_API_TOKEN },
        mediaCloudflare: { accountId: env.MEDIA_CLOUDFLARE_ACCOUNT_ID, apiToken: env.MEDIA_CLOUDFLARE_API_TOKEN },
        rpc,
        relayerPublicKey, vatPublicKey, cardOperatorPublicKeys,
        relayer: { NEAR_RPC_URL: rpc, RELAYER_PRIVATE_KEY: env.RELAYER_PRIVATE_KEY, RELAYER_ADMIN_TOKEN: env.RELAYER_ADMIN_TOKEN,
            PRIVATE_TICKET_KEY_V1: 'disabled', ...(privateLogin ? { PRIVATE_TICKET_FINGERPRINT: pin } : {}) },
        'payment-service': payment,
        'read-model': { READ_MODEL_NEAR_RPC_URL: rpc },
    };
}

async function rpcQuery(fetchImpl, rpc, params) {
    const response = await fetchImpl(rpc, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'v2-testnet-release', method: 'query', params: { finality: 'final', ...params } }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body) fail('rpc_unavailable');
    return body;
}

/** Refuses to deploy keys the chain does not already hold: relayer full access, VAT key version 1 on Market V2. */
export async function preflight(secrets, fetchImpl) {
    const status = await (await fetchImpl(secrets.rpc, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'v2-testnet-release', method: 'status', params: [] }),
    })).json().catch(() => null);
    if (status?.result?.chain_id !== 'testnet') fail('rpc_network');
    const key = await rpcQuery(fetchImpl, secrets.rpc, {
        request_type: 'view_access_key', account_id: RELAYER, public_key: secrets.relayerPublicKey,
    });
    if (key.result?.permission !== 'FullAccess') fail('relayer_key_not_on_chain');
    const vat = await rpcQuery(fetchImpl, secrets.rpc, {
        request_type: 'call_function', account_id: MARKET_V2, method_name: 'get_vat_public_key',
        args_base64: Buffer.from(JSON.stringify({ key_version: Number(VAT_KEY_VERSION) })).toString('base64'),
    });
    let registered = null;
    try {
        registered = JSON.parse(Buffer.from(vat.result.result).toString());
    } catch {
        fail('vat_key_unreadable');
    }
    if (registered !== secrets.vatPublicKey) fail('vat_key_not_registered');
    for (const [index, publicKey] of secrets.cardOperatorPublicKeys.entries()) {
        const card = await rpcQuery(fetchImpl, secrets.rpc, {
            request_type: 'view_access_key', account_id: PAYMENT_OPERATOR, public_key: publicKey,
        });
        const call = card.result?.permission?.FunctionCall;
        if (!call) fail(card.result?.permission === 'FullAccess' ? 'card_operator_key_full_access' : 'card_operator_key_not_on_chain');
        const allowed = [CARD_OPERATOR_METHODS];
        if (index === 0) allowed.push([...CARD_OPERATOR_METHODS, 'issue_card_upload', 'void_card_upload']);
        if (call.receiver_id !== MARKET_V2 || !Array.isArray(call.method_names)
            || !allowed.some(scope => scope.length === call.method_names.length && scope.every(name => call.method_names.includes(name)))
            || (index > 0 && !/^[1-9][0-9]*$/.test(call.allowance ?? ''))) fail('card_operator_key_scope');
    }
}

export function wranglerArgs(component, releaseDir, sha, mode, card = 'off', privateLogin = false) {
    const spec = COMPONENTS[component] ?? fail('component_unknown');
    const dir = join(releaseDir, component);
    return [
        'deploy', join(dir, 'index.js'), '--no-bundle', '--config', join(dir, 'wrangler.toml'),
        '--name', spec.worker, ...(spec.domain ? ['--domain', spec.domain] : []),
        ...Object.entries(releaseVars(component, mode, card, privateLogin)).flatMap(([key, value]) => ['--var', `${key}:${value}`]),
        '--tag', sha, '--message', `YouTick v2-testnet ${mode}${card === 'off' ? '' : ` card-${card}`} ${sha}`,
    ];
}

export function runProcess(command, args, env) {
    return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stdout.on('data', (chunk) => process.stdout.write(chunk));
        child.stderr.on('data', (chunk) => {
            stderr += chunk;
            process.stderr.write(chunk);
        });
        child.once('error', rejectPromise);
        child.once('close', (code) => resolvePromise({ code, stderr }));
    });
}

/** Runs wrangler with only the Cloudflare credentials in its environment and returns the `deploy` output event. */
export function wranglerRunner(binary, cloudflare, tempRoot) {
    let call = 0;
    return async (args) => {
        call += 1;
        const output = join(tempRoot, `wrangler-${call}.ndjson`);
        const env = {
            PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true', WRANGLER_SEND_METRICS: 'false',
            WRANGLER_OUTPUT_FILE_PATH: output,
            CLOUDFLARE_ACCOUNT_ID: cloudflare.accountId, CLOUDFLARE_API_TOKEN: cloudflare.apiToken,
        };
        const result = await runProcess(binary, args, env);
        if (result.code !== 0) fail(`wrangler_failed_${call}`);
        const events = (await readFile(output, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
        const deploys = events.filter((event) => event.type === 'deploy');
        if (deploys.length !== 1) fail('wrangler_deploy_output_invalid');
        return deploys[0];
    };
}

export async function request(fetchImpl, url, init) {
    try {
        const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
        const text = await response.text();
        let body = null;
        try {
            body = text ? JSON.parse(text) : null;
        } catch {
            body = null;
        }
        return { status: response.status, origin: response.headers.get('access-control-allow-origin'), body };
    } catch {
        return { status: 0, origin: null, body: null };
    }
}

export async function checkPreviewOrigin(fetchImpl, url) {
    const result = await request(fetchImpl, url, { method: 'OPTIONS', headers: { Origin: PREVIEW_ORIGIN } });
    if (result.status !== 204 || result.origin !== PREVIEW_ORIGIN) fail(`preview_cors_${result.status}`);
}

/**
 * Closed: every route answers 503 with the Worker's disabled error.
 * Acceptance: the allowed origin gets a CORS preflight, another origin is refused, and the payment
 * service reaches the chain with a registered VAT key (an unknown publication returns 404, not 503).
 */
export async function smoke(component, mode, fetchImpl, card = 'off', reviewer = false, privateLogin = false) {
    const spec = COMPONENTS[component];
    const host = componentHost(spec);
    const url = `https://${host}${spec.smokePath}`;
    if (component === 'read-model') {
        // The read model has no POST route to probe; its health names the instance it serves.
        const health = await request(fetchImpl, url, { method: 'GET' });
        if (health.status !== 200) fail(`read-model_smoke_health_${health.status}`);
        if (mode === 'closed') {
            if (health.body?.stage !== 'DISABLED') fail('read-model_smoke_closed');
            return { closed_status: health.status, stage: health.body.stage };
        }
        if (health.body?.stage !== 'ENABLED' || health.body.network !== 'testnet' || health.body.contractId !== MARKET_V2
            || health.body.startBlockHeight !== READ_MODEL_START_BLOCK_HEIGHT || health.body.ingestionEnabled !== true) {
            fail('read-model_smoke_identity');
        }
        return { health_status: health.status, stage: health.body.stage, ingestion_enabled: true };
    }
    const allowed = await request(fetchImpl, url, { method: 'OPTIONS', headers: { Origin: ACCEPTANCE_ORIGIN } });
    if (mode === 'closed') {
        if (allowed.status !== 503 || allowed.body?.error !== spec.disabledError) fail(`${component}_smoke_closed`);
        return { closed_status: allowed.status };
    }
    if (allowed.status !== 204 || allowed.origin !== ACCEPTANCE_ORIGIN) fail(`${component}_smoke_cors_${allowed.status}`);
    if (mode === 'preview') await checkPreviewOrigin(fetchImpl, url);
    const denied = await request(fetchImpl, url, { method: 'OPTIONS', headers: { Origin: DENIED_ORIGIN } });
    if (denied.status !== 403 || denied.body?.error !== 'origin_denied') fail(`${component}_smoke_denied_${denied.status}`);
    const result = { allowed_origin_status: allowed.status, denied_origin_status: denied.status };
    if (component === 'relayer') {
        // The device routes are on: an unknown link id is 404, not 503 devices_disabled. Nothing is signed.
        const device = await request(fetchImpl, `https://${host}/v1/devices/status`, {
            method: 'POST', headers: { Origin: ACCEPTANCE_ORIGIN, 'Content-Type': 'application/json' },
            body: JSON.stringify({ device_request_id: randomBytes(32).toString('hex') }),
        });
        if (device.status !== 404 || device.body?.error !== 'device_request_not_found') fail(`relayer_smoke_devices_${device.status}`);
        result.unknown_device_request_status = device.status;
        if (privateLogin) {
            for (const [route, status, error] of [
                ['private-login', 400, 'invalid_request'], ['ckd', 503, 'public_login_disabled'], ['purchases', 503, 'crypto_tickets_disabled'],
            ]) {
                const probe = await request(fetchImpl, `https://${host}/v1/${route}`, {
                    method: 'POST', headers: { Origin: ACCEPTANCE_ORIGIN, 'Content-Type': 'application/json' }, body: '{}',
                });
                if (probe.status !== status || probe.body?.error !== error) fail(`relayer_smoke_private_${route}_${probe.status}`);
                result[route.replace('-', '_') + '_status'] = probe.status;
            }
        }
    }
    if (component === 'payment-service') {
        const vat = await request(fetchImpl, url, {
            method: 'POST', headers: { Origin: ACCEPTANCE_ORIGIN, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket_id: randomBytes(32).toString('hex'), publication_id: 'release-smoke' }),
        });
        if (vat.status !== 404 || vat.body?.error !== 'publication_not_found') fail(`payment-service_smoke_vat_${vat.status}`);
        result.unknown_publication_status = vat.status;
        // An unsigned webhook: 503 while the card path is off, 401 from the Cleeng adapter once it is on.
        const webhook = await request(fetchImpl, `https://${host}/webhooks/card`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        const expected = card === 'sandbox' ? [401, 'invalid_webhook'] : [503, 'card_path_disabled'];
        if (webhook.status !== expected[0] || webhook.body?.error !== expected[1]) fail(`payment-service_smoke_card_${webhook.status}`);
        result.card_webhook_status = webhook.status;
        if (reviewer) {
            const review = await request(fetchImpl, `https://${host}/v1/payout-review`, {
                method: 'POST', headers: { Origin: ACCEPTANCE_ORIGIN, 'Content-Type': 'application/json' }, body: '{}',
            });
            // The legacy release cannot activate manual review with only an audit ID.
            if (review.status !== 503 || review.body?.error !== 'review_unavailable') fail(`payment-service_smoke_review_${review.status}`);
            result.payout_review_status = review.status;
        }
    }
    return result;
}

export async function retry(fn, delays, sleep) {
    let last;
    for (const delay of delays) {
        if (delay) await sleep(delay);
        try {
            return await fn();
        } catch (error) {
            last = error;
        }
    }
    throw last;
}

// A new custom domain needs DNS and a certificate before it answers. A new workers.dev host needs no
// certificate of its own; how long its first deploy takes to answer is UNPROVEN (M1.5-G3 measures it).
export const SMOKE_DELAYS_MS = [0, 5_000, 10_000, 15_000, 30_000, 30_000, 60_000];

/** The media account's credentials: a registered media account and a pair for exactly that account. */
function mediaCredentials(secrets) {
    const { accountId } = mediaAccount();
    const media = secrets.mediaCloudflare;
    if (!media?.accountId || !media.apiToken?.trim()) fail('media_credentials_missing');
    if (media.accountId !== accountId) fail('cloudflare_account_not_media');
    return media;
}

export async function deployRelease({
    sha, releaseDir, receiptPath, mode, card = 'off', privateLogin = false, env = process.env, fetchImpl = fetch,
    sleep = (ms) => new Promise((done) => setTimeout(done, ms)), makeRunner,
}) {
    if (!/^[a-f0-9]{40}$/.test(sha ?? '')) fail('sha_invalid');
    if (!MODES.includes(mode)) fail('mode_invalid');
    cardPath(mode, card);
    checkPrivateLogin(mode, card, privateLogin);
    const secrets = releaseSecrets(env, card, privateLogin);
    // Every release deploys the read model, so the media account and its pair are checked before the
    // preflight and before any Worker deploys: a wrong pair never leaves a half-done release.
    const credentials = { default: secrets.cloudflare, media: mediaCredentials(secrets) };
    await preflight(secrets, fetchImpl);
    const receipt = { schema: 'youtick.v2-testnet-workers-receipt.v1', sha, mode, card, private_login: privateLogin, status: 'IN_PROGRESS', workers: [] };
    if (privateLogin) receipt.private_key_fingerprint = env.PRIVATE_TICKET_FINGERPRINT;
    const save = () => writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o644 });
    const tempRoot = await mkdtemp(join(tmpdir(), 'youtick-v2-testnet-release-'));
    // One runner per Cloudflare account, each with its own output directory, created when first needed.
    const runners = new Map();
    const runnerFor = async (account) => {
        if (!runners.has(account)) {
            const cloudflare = credentials[account] ?? fail('component_account_unknown');
            const root = join(tempRoot, account);
            await mkdir(root, { mode: 0o700 });
            runners.set(account, makeRunner ? makeRunner(cloudflare, root) : wranglerRunner(
                resolve('workers/relayer/node_modules/.bin/wrangler'), cloudflare, root,
            ));
        }
        return runners.get(account);
    };
    try {
        for (const component of Object.keys(COMPONENTS)) {
            const spec = COMPONENTS[component];
            const account = spec.account ?? 'default';
            const run = await runnerFor(account);
            const entry = { component, worker: spec.worker, account, host: componentHost(spec), status: 'DEPLOYING' };
            receipt.workers.push(entry);
            await save();
            const secretsFile = join(tempRoot, `${component}-secrets.json`);
            await writeFile(secretsFile, JSON.stringify(secrets[component]), { flag: 'wx', mode: 0o600 });
            if (((await stat(secretsFile)).mode & 0o777) !== 0o600) fail('secrets_file_mode_invalid');
            let event;
            try {
                event = await run([...wranglerArgs(component, releaseDir, sha, mode, card, privateLogin), '--secrets-file', secretsFile]);
            } finally {
                await rm(secretsFile, { force: true });
            }
            if (event.worker_name !== spec.worker || typeof event.version_id !== 'string') fail(`${component}_deploy_output_invalid`);
            entry.version_id = event.version_id;
            entry.status = 'DEPLOYED';
            await save();
            const reviewer = card === 'sandbox' && Boolean(env.CARD_PAYOUT_REVIEWER_ID);
            entry.smoke = await retry(() => smoke(component, mode, fetchImpl, card, reviewer, privateLogin), SMOKE_DELAYS_MS, sleep);
            entry.status = 'VERIFIED';
            await save();
        }
        receipt.status = 'PASS';
        await save();
        return receipt;
    } catch (error) {
        receipt.status = 'FAILED';
        receipt.error = error instanceof Error ? error.message : 'unknown';
        await save();
        throw error;
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
}

async function main(argv) {
    const [command, ...args] = argv;
    const privateLogin = process.env.PRIVATE_LOGIN === 'true';
    if (command === 'write-config' && args.length === 2) {
        const [component, outdir] = args;
        const spec = COMPONENTS[component] ?? fail('component_unknown');
        await stat(join(outdir, 'index.js'));
        const source = await readFile(join(spec.dir, 'wrangler.toml'), 'utf8');
        const options = spec.d1 ? { d1Id: process.env[spec.d1.idEnv] } : {};
        if (spec.d1 && process.env.PAYMENTS_D1_ID && process.env.PAYMENTS_D1_ID === process.env.READ_MODEL_D1_ID) fail('d1_ids_must_differ');
        await writeFile(join(outdir, 'wrangler.toml'), sanitizeWranglerConfig(source, component, { ...options, privateLogin }), { flag: 'wx', mode: 0o644 });
        return;
    }
    if (command === 'check' && (args.length === 3 || args.length === 4)) {
        // Prepare job: the exact deploy invocation, as a dry run with no Cloudflare credentials.
        const [releaseDir, sha, mode, card = 'off'] = args;
        cardPath(mode, card);
        // The read model's host needs the registered workers.dev subdomain; stop the prepare job here.
        mediaAccount();
        const binary = resolve('workers/relayer/node_modules/.bin/wrangler');
        for (const component of Object.keys(COMPONENTS)) {
            const result = await runProcess(binary, [...wranglerArgs(component, resolve(releaseDir), sha, mode, card, privateLogin), '--dry-run'], {
                PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true', WRANGLER_SEND_METRICS: 'false',
            });
            if (result.code !== 0) fail(`${component}_dry_run_failed`);
        }
        return;
    }
    if (command === 'deploy' && (args.length === 4 || args.length === 5)) {
        const [sha, releaseDir, receiptPath, mode, card = 'off'] = args;
        const receipt = await deployRelease({ sha, releaseDir: resolve(releaseDir), receiptPath, mode, card, privateLogin });
        console.log(JSON.stringify({ status: receipt.status, private_key_fingerprint: receipt.private_key_fingerprint, workers: receipt.workers.map(({ worker, version_id }) => ({ worker, version_id })) }));
        return;
    }
    fail('usage');
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
    main(process.argv.slice(2)).catch((error) => {
        console.error(error instanceof Error ? error.message : 'v2_testnet_release_failed');
        process.exitCode = 1;
    });
}
