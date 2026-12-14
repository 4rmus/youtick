#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import {
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    readlink,
    realpath,
    rename,
    rm,
    stat,
    writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { runFormsSmoke, runReleaseSmoke, runRootSmoke } from './release-smoke.mjs';
import { PUBLIC_TESTNET_TARGET, PUBLIC_TESTNET_BRIDGE_KEYS, PUBLIC_TESTNET_READ_MODEL, publicTestnetMode, validatePublicTestnetConfig } from './release-metadata.mjs';

const WRANGLER_VERSION = '4.173.1';
const GIT_SHA_RE = /^[a-f0-9]{40}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const VERSION_RE = /^[A-Za-z0-9-]+$/;
const JOB_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const RPC_PLACEHOLDER_RE = /<[^>]+>|placeholder|replace|change[-_\s]?me|todo|dummy|generic|example/i;
const GENERIC_NEAR_RPC_HOSTS = new Set(['rpc.mainnet.near.org', 'rpc.testnet.near.org']);
const POST_PROMOTION_SMOKE_RETRY_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

const TARGETS = Object.freeze({
    preview: Object.freeze({
        web: Object.freeze({ worker: 'youtick-web-preview', domain: 'preview.youtick.net' }),
        bridge: Object.freeze({
            worker: 'youtick-livepeer-bridge-preview',
            domain: 'bridge-preview.youtick.net',
        }),
    }),
    production: Object.freeze({
        web: Object.freeze({ worker: 'youtick-web', domain: 'app.youtick.net' }),
        bridge: Object.freeze({ worker: 'youtick-livepeer-bridge', domain: 'bridge.youtick.net' }),
    }),
    'public-testnet': PUBLIC_TESTNET_TARGET,
});

const ALL_TARGETS = Object.freeze({
    preview: TARGETS.preview,
    production: TARGETS.production,
});

const READ_MODEL_TARGET = Object.freeze({ worker: 'youtick-market-read-model-testnet' });
const PUBLIC_READ_MODEL_TARGET = PUBLIC_TESTNET_READ_MODEL;
// The public root (launch path K10a). Only the production web Worker may serve these hosts, behind the
// public-route gate that PUBLIC_ROOT_HOSTS switches on. This flow never attaches or detaches them: the
// owner moves the root in the Cloudflare dashboard, and a production release verifies what it finds.
const ROOT_HOSTS = Object.freeze(['youtick.net', 'www.youtick.net']);
const ROOT_HOSTS_VAR = ROOT_HOSTS.join(',');
// The public forms (launch path L2): creator application, content report and opening notice. Each route
// mails the youtick inbox through its own Email Sending binding and reads a `<prefix>_FROM`,
// `<prefix>_TO`, rate limiter and Turnstile secret. The bindings are plain, as Cloudflare's "Connect to
// Email Service" example declares them: bindings restricted with `destination_address` and
// `allowed_sender_addresses` answered a real submission with success on 2026-11-27 while no mail reached
// Email Sending. The recipient comes only from the fixed `<prefix>_TO` variable. Addresses are
// fixed here and compared exactly; only the Turnstile secret comes from the environment. A form is shown
// to visitors only when its site key is set in the release config, so a set site key requires the secret.
// All three mail the same verified inbox address; the subject line tells them apart. The address the site
// shows for content reports (abuse@youtick.net) is not used as a binding recipient because Cloudflare's
// destination-address verification mail never reached it (2026-11-27).
const FORMS_FROM = 'forms@youtick.net';
const FORMS = Object.freeze([
    Object.freeze({
        prefix: 'CREATOR_APPLICATION',
        to: 'contact@youtick.net',
        path: '/api/creator-applications',
        siteKey: 'NEXT_PUBLIC_CREATOR_APPLICATION_TURNSTILE_SITE_KEY',
    }),
    Object.freeze({
        prefix: 'CONTENT_REPORT',
        to: 'contact@youtick.net',
        path: '/api/content-reports',
        siteKey: 'NEXT_PUBLIC_CONTENT_REPORT_TURNSTILE_SITE_KEY',
    }),
    Object.freeze({
        prefix: 'OPENING_NOTICE',
        to: 'contact@youtick.net',
        path: '/api/opening-notices',
        siteKey: 'NEXT_PUBLIC_OPENING_NOTICE_TURNSTILE_SITE_KEY',
    }),
]);
const FORM_SEND_EMAIL = FORMS.map(({ prefix }) => ({ name: `${prefix}_EMAIL` }));
// Workers Logs for the web Worker's own lines (lib/form-mail.ts leaves one per form mail: form, outcome,
// message id or error code). Invocation logs, which record every request, stay off.
const WEB_OBSERVABILITY = Object.freeze({ logs: Object.freeze({ enabled: true, invocation_logs: false }) });
const FORM_VARS = Object.fromEntries(FORMS.flatMap(({ prefix, to }) => [
    [`${prefix}_FROM`, FORMS_FROM],
    [`${prefix}_TO`, to],
]));
// Rate limiter namespaces are account-wide counters, so each form gets its own per environment.
const formRateLimits = (firstNamespace) => FORMS.map(({ prefix }, index) => ({
    name: `${prefix}_RATE_LIMITER`, namespace_id: String(firstNamespace + index), simple: { limit: 5, period: 60 },
}));
// A real widget secret. Cloudflare's published test secrets start with 1x, 2x or 3x.
const TURNSTILE_SECRET_RE = /^0x[0-9A-Za-z_-]+$/;
const LEGACY_BRIDGE_WORKER = 'youtick-livepeer-bridge-c3-4ea2011';
const MANAGED_WORKERS = new Set([
    ...Object.values(TARGETS).flatMap((environment) => Object.values(environment).map((entry) => entry.worker)),
    READ_MODEL_TARGET.worker,
    PUBLIC_READ_MODEL_TARGET.worker,
]);
const PREVIEW_READ_MODEL_ORIGIN = 'https://read-preview.youtick.net';

// Chrome can reject the HTML 404 page as JavaScript. Only retry when the same
// route also reports a 404 and a chunk load failure for this site's exact URL.
function isHtmlChunk404(entry, entries, webUrl) {
    const match = /^(\/(?:tr)?):console:Refused to execute script from '([^']+)' because its MIME type \('text\/html'\)/.exec(entry);
    if (!match) return false;
    const [, route, url] = match;
    return url.startsWith(webUrl + '/_next/static/chunks/') && url.endsWith('.js')
        && entries.some((line) => line.startsWith(route + ':console:Failed to load resource: the server responded with a status of 404'))
        && entries.some((line) => line.startsWith(route + ':console:')
            && line.includes('ChunkLoadError: Loading chunk ') && line.endsWith('\n(error: ' + url + ')'));
}

function transientWebPropagationError(error, webUrl) {
    const prefix = 'release_smoke_browser_errors\n';
    if (!(error instanceof Error) || !error.message.startsWith(prefix)) return false;
    const entries = error.message.slice(prefix.length)
        .split(/\n(?=\/(?:tr)?:(?:console|pageerror):)/);
    let hasPropagationSignal = false;
    for (const entry of entries) {
        if (/:(?:console|pageerror):.*ChunkLoadError: Loading chunk\b.*\bfailed\b/is.test(entry)) {
            hasPropagationSignal = true;
            continue;
        }
        if (entry.includes(':console:Failed to load resource: the server responded with a status of 404')) {
            hasPropagationSignal = true;
            continue;
        }
        // Chrome reports the same not-yet-propagated asset a second time: a 404 for a script or
        // stylesheet is refused by strict MIME checking before it is reported as a failed load.
        if (/:console:Refused to (?:execute script|apply style) from '[^']*\/_next\/static\/[^']*' because its MIME type \('text\/plain'\)/.test(entry)) {
            hasPropagationSignal = true;
            continue;
        }
        if (isHtmlChunk404(entry, entries, webUrl)) continue;
        if (entry.includes('Content Security Policy directive: "script-src \'self\' \'unsafe-inline\'"')) {
            hasPropagationSignal = true;
            continue;
        }
        return false;
    }
    return hasPropagationSignal;
}

async function runPostPromotionSmoke(smokeFn, input, sleepFn, createdDomains) {
    for (let attempt = 0; attempt < POST_PROMOTION_SMOKE_RETRY_DELAYS_MS.length; attempt += 1) {
        const delay = POST_PROMOTION_SMOKE_RETRY_DELAYS_MS[attempt];
        if (delay) await sleepFn(delay);
        try {
            return await smokeFn(input);
        } catch (error) {
            const pendingDns = error?.cause?.code === 'ENOTFOUND'
                && createdDomains.some((domain) => domain.hostname === error.cause.hostname);
            if ((!transientWebPropagationError(error, input.webUrl) && !pendingDns)
                || attempt === POST_PROMOTION_SMOKE_RETRY_DELAYS_MS.length - 1) throw error;
        }
    }
}

const BRIDGE_PUBLIC_KEYS = Object.freeze([
    'ACCESS_CONTRACT_ID',
    'ALLOWED_ORIGINS',
    'CREATOR_FEE_QUOTE_KEY_VERSION',
    'LIVEPEER_API_TOKEN_NAME',
    'LIVEPEER_BRIDGE_ENABLED',
    'LIVEPEER_NEW_UPLOADS_ENABLED',
    'LIVEPEER_PLAYBACK_ISSUANCE_ENABLED',
    'LIVEPEER_PLAYBACK_V2_ENABLED',
    'LIVEPEER_PLAYBACK_SHADOW_V2_ENABLED',
    'LIVEPEER_WEBHOOK_QUEUE_ENABLED',
    'LIVEPEER_PROVIDER_MUTATIONS_ENABLED',
    'LIVEPEER_OPERATOR_MUTATIONS_ENABLED',
    'LIVEPEER_OPERATOR_JOB_ID',
    'UPLOAD_JOB_ARCHIVE_ENABLED',
    'OPERATOR_OUTBOX_ARCHIVE_ENABLED',
    'LIVEPEER_CREATOR_ALLOWLIST',
    'LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS',
    'LIVEPEER_JWT_ISSUER',
    'LIVEPEER_JWT_PUBLIC_KEY',
    'LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS',
    'LIVEPEER_NEAR_CREATOR_FEE_ENABLED',
    'LIVEPEER_SPONSORED_UPLOADS_ENABLED',
    'LIVEPEER_SPONSOR_RELAYER_MUTATIONS_ENABLED',
    'MULTI_ASSET_PAYMENTS_MODE',
    'MULTI_ASSET_PAYMENT_ASSET_IDS',
    'LIVEPEER_PAID_MEDIA_OPERATOR_ID',
    'LIVEPEER_PROJECT_ID',
    'MARKET_CONTRACT_ID',
    'NEAR_NETWORK',
    'NEAR_OPERATOR_ACCOUNT_ID',
    'NEAR_OPERATOR_KEY_EPOCH',
    'NEAR_SPONSOR_RELAYER_ACCOUNT_ID',
    'NEAR_SPONSOR_RELAYER_KEY_EPOCH',
]);

const FALSE_FLAGS = Object.freeze([
    ['web', 'NEXT_PUBLIC_ENABLE_LIVEPEER_NEAR_CREATOR_FEE'],
    ['web', 'NEXT_PUBLIC_ENABLE_PLAYBACK_SHADOW_V2'],
    ['bridge', 'LIVEPEER_PLAYBACK_SHADOW_V2_ENABLED'],
    ['bridge', 'LIVEPEER_WEBHOOK_QUEUE_ENABLED'],
    ['bridge', 'UPLOAD_JOB_ARCHIVE_ENABLED'],
    ['bridge', 'LIVEPEER_NEAR_CREATOR_FEE_ENABLED'],
]);

const BRIDGE_ARTIFACT_WRANGLER = [
    'name = "youtick-livepeer-bridge"',
    'main = "src/index.ts"',
    'compatibility_date = "2024-09-23"',
    'compatibility_flags = ["nodejs_compat"]',
    '',
    '[vars]',
    'LIVEPEER_BRIDGE_ENABLED = "false"',
    'LIVEPEER_NEW_UPLOADS_ENABLED = "false"',
    'LIVEPEER_PLAYBACK_ISSUANCE_ENABLED = "false"',
    'LIVEPEER_PLAYBACK_V2_ENABLED = "false"',
    'LIVEPEER_PLAYBACK_SHADOW_V2_ENABLED = "false"',
    'LIVEPEER_WEBHOOK_QUEUE_ENABLED = "false"',
    'LIVEPEER_PROVIDER_MUTATIONS_ENABLED = "false"',
    'LIVEPEER_OPERATOR_MUTATIONS_ENABLED = "false"',
    'LIVEPEER_OPERATOR_JOB_ID = ""',
    'UPLOAD_JOB_ARCHIVE_ENABLED = "false"',
    'OPERATOR_OUTBOX_ARCHIVE_ENABLED = "false"',
    'LIVEPEER_NEAR_CREATOR_FEE_ENABLED = "false"',
    'LIVEPEER_SPONSORED_UPLOADS_ENABLED = "false"',
    'LIVEPEER_SPONSOR_RELAYER_MUTATIONS_ENABLED = "false"',
    'MULTI_ASSET_PAYMENTS_MODE = "off"',
    'MULTI_ASSET_PAYMENT_ASSET_IDS = ""',
    '',
    '[version_metadata]',
    'binding = "CF_VERSION_METADATA"',
    '',
    '[[ratelimits]]',
    'name = "PUBLIC_BETA_RATE_LIMITER"',
    'namespace_id = "3001"',
    'simple = { limit = 30, period = 60 }',
    '',
    '[[durable_objects.bindings]]',
    'name = "LIVEPEER_CONTROL"',
    'class_name = "LivepeerControl"',
    '',
    '[[migrations]]',
    'tag = "v1"',
    'new_sqlite_classes = ["LivepeerControl"]',
    '',
].join('\n');

// The history scanner only feeds the v1 reader; with the current catalogue serving Web it is paused.
// The release packet and its post-deploy smoke must agree, so both read this.
export function publicReadModelIngestionEnabled(config) {
    return publicTestnetMode(config) !== 'closed' && config.web?.NEXT_PUBLIC_ENABLE_CURRENT_CATALOG !== 'true';
}

const READ_MODEL_ARTIFACT_WRANGLER = [
    'name = "youtick-market-read-model-testnet"',
    'main = "worker.mjs"',
    'compatibility_date = "2026-08-10"',
    'compatibility_flags = ["nodejs_compat"]',
    'workers_dev = false',
    'preview_urls = false',
    '',
    '[triggers]',
    'crons = ["* * * * *"]',
    '',
    '[observability]',
    'enabled = true',
    'head_sampling_rate = 1',
    '',
    '[vars]',
    'READ_MODEL_ENABLED = "false"',
    'READ_MODEL_CURRENT_CATALOG_ENABLED = "false"',
    'READ_MODEL_INGESTION_ENABLED = "false"',
    'READ_MODEL_BACKFILL_ENABLED = "false"',
    'READ_MODEL_BACKFILL_CONTINUE_ENABLED = "false"',
    'READ_MODEL_NETWORK = "testnet"',
    'READ_MODEL_CONTRACT_ID = "lp-arch-market-v2-260809.youtick-dev-v3.testnet"',
    'READ_MODEL_START_BLOCK_HEIGHT = "263118001"',
    'READ_MODEL_MAX_BLOCKS_PER_RUN = "180"',
    'READ_MODEL_WEB_ORIGIN = "https://preview.youtick.net"',
    '',
    '[[d1_databases]]',
    'binding = "MARKET_READ_MODEL"',
    'database_name = "youtick-market-read-model-v1-testnet"',
    'database_id = "50b1e14f-2b06-444b-98cf-b828f11277ef"',
    'migrations_dir = "d1"',
    '',
].join('\n');

const BRIDGE_PREVIEW_QUEUE_PRODUCER = [
    '',
    '[[queues.producers]]',
    'binding = "LIVEPEER_EVENTS"',
    'queue = "youtick-livepeer-events-testnet"',
    '',
].join('\n');

const BRIDGE_PREVIEW_D1_BINDING = [
    '',
    '[[d1_databases]]',
    'binding = "MARKET_READ_MODEL"',
    'database_name = "youtick-market-read-model-v1-testnet"',
    'database_id = "50b1e14f-2b06-444b-98cf-b828f11277ef"',
    '',
].join('\n');

function fail(message) {
    throw new Error(`cloudflare_release_${message}`);
}

function validateNearRpcUrl(value) {
    if (typeof value !== 'string' || !value || value !== value.trim()
        || /\s/u.test(value) || /\p{Cc}/u.test(value) || RPC_PLACEHOLDER_RE.test(value)) {
        fail('near_rpc_url_invalid');
    }
    let url;
    try {
        url = new URL(value);
    } catch {
        fail('near_rpc_url_invalid');
    }
    const hostname = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.username || url.password || url.hash
        || hostname === 'localhost' || hostname.endsWith('.localhost')
        || hostname === '127.0.0.1' || hostname === '[::1]'
        || hostname === 'example.com' || hostname.endsWith('.example.com')
        || hostname.endsWith('.example') || hostname.endsWith('.invalid')
        || GENERIC_NEAR_RPC_HOSTS.has(hostname)) {
        fail('near_rpc_url_invalid');
    }
    return value;
}

function validateOneClickApiKey(value, required) {
    if (!value) {
        if (required) fail('oneclick_api_key_missing');
        return null;
    }
    if (typeof value !== 'string' || value.length < 16 || value.length > 4096 || value !== value.trim()
        || /\s/u.test(value) || /\p{Cc}/u.test(value) || RPC_PLACEHOLDER_RE.test(value)) {
        fail('oneclick_api_key_invalid');
    }
    return value;
}

function validatePreviewSecret(value, label, pattern) {
    if (typeof value !== 'string' || value.length < 16 || value.length > 4096
        || value !== value.trim() || /\s/u.test(value) || /\p{Cc}/u.test(value)
        || (pattern && !pattern.test(value))) {
        fail(`${label}_invalid`);
    }
    return value;
}

/** The forms' Turnstile secret, or null when the environment does not provide one. */
function validateFormsTurnstileSecret(value, siteKeys) {
    if (value === undefined || value === null || value === '') return null;
    validatePreviewSecret(value, 'forms_turnstile_secret', TURNSTILE_SECRET_RE);
    // A site key is public and shorter; pasted here it would switch every check off in practice.
    if (siteKeys.includes(value)) fail('forms_turnstile_secret_invalid');
    return value;
}

function canonicalJson(value) {
    return `${JSON.stringify(value, null, 2)}\n`;
}

function sameJson(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}

function directFile(root, value, expected, label) {
    if (typeof value !== 'string' || value !== expected) fail(`${label}_path_invalid`);
    const path = resolve(root, value);
    if (dirname(path) !== root || basename(path) !== expected) fail(`${label}_path_invalid`);
    return path;
}

async function assertRegularFile(path, label) {
    let entry;
    try {
        entry = await lstat(path);
    } catch {
        fail(`${label}_missing`);
    }
    if (!entry.isFile() || entry.isSymbolicLink()) fail(`${label}_not_regular`);
    return entry;
}

async function sha256File(path) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
}

function validateRecord(record, expectedPath, label) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) fail(`${label}_invalid`);
    if (record.path !== expectedPath || !HASH_RE.test(record.sha256 || '')) fail(`${label}_invalid`);
    if (!Number.isSafeInteger(record.bytes) || record.bytes < 1) fail(`${label}_invalid`);
}

async function verifyRecord(root, record, expectedPath, label) {
    validateRecord(record, expectedPath, label);
    const path = directFile(root, record.path, expectedPath, label);
    const file = await assertRegularFile(path, label);
    if (file.size !== record.bytes || await sha256File(path) !== record.sha256) {
        fail(`${label}_checksum_mismatch`);
    }
    return path;
}

function forbiddenTargetString(value) {
    if (typeof value !== 'string') return false;
    if (value.includes('*') || value === LEGACY_BRIDGE_WORKER) return true;
    const candidates = value.split(',').map((entry) => entry.trim());
    return candidates.some((entry) => {
        if (ROOT_HOSTS.includes(entry.toLowerCase())) return true;
        try {
            return ROOT_HOSTS.includes(new URL(entry).hostname.toLowerCase());
        } catch {
            return false;
        }
    });
}

function scanForbiddenTargets(value, key = '') {
    if (typeof value === 'string'
        && !(key === 'LIVEPEER_CREATOR_ALLOWLIST' && value === '*')
        // The exact web config comparison pins this variable to the production environment.
        && !(key === 'PUBLIC_ROOT_HOSTS' && value === ROOT_HOSTS_VAR)
        && forbiddenTargetString(value)) fail('forbidden_target');
    if (Array.isArray(value)) value.forEach((entry) => scanForbiddenTargets(entry));
    else if (value && typeof value === 'object') {
        Object.entries(value).forEach(([childKey, entry]) => scanForbiddenTargets(entry, childKey));
    }
}

function assertExactKeys(value, keys, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label}_invalid`);
    const actual = Object.keys(value).sort();
    const expected = [...keys].sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        fail(`${label}_fields_invalid`);
    }
}

async function readRelease(artifactDir, target, sha) {
    const manifestPath = directFile(artifactDir, 'manifest.json', 'manifest.json', 'manifest');
    await assertRegularFile(manifestPath, 'manifest');
    const manifestText = await readFile(manifestPath, 'utf8');
    let manifest;
    try {
        manifest = JSON.parse(manifestText);
    } catch {
        fail('manifest_json_invalid');
    }
    assertExactKeys(
        manifest,
        ['schemaVersion', 'sha', 'ci', 'targets', 'lockfiles', 'configs', 'bundles'],
        'manifest',
    );
    if (manifest.schemaVersion !== 1 || manifest.sha !== sha || !GIT_SHA_RE.test(manifest.sha || '')) {
        fail('manifest_sha_invalid');
    }
    const publicOnly = Object.keys(manifest.configs ?? {}).join() === 'public-testnet';
    const expectedTargets = publicOnly ? { 'public-testnet': PUBLIC_TESTNET_TARGET } : manifest.configs?.['public-testnet']
        ? { ...ALL_TARGETS, 'public-testnet': PUBLIC_TESTNET_TARGET } : ALL_TARGETS;
    if (!sameJson(manifest.targets, expectedTargets)
        || (target === 'public-testnet' && !manifest.configs?.['public-testnet'])) fail('manifest_targets_invalid');
    scanForbiddenTargets(manifest.targets);

    const configRecord = manifest.configs?.[target];
    const configName = `${target}-config.json`;
    const configPath = await verifyRecord(artifactDir, configRecord, configName, `${target}_config`);
    const webKey = target === 'public-testnet' ? 'webPublicTestnet' : target === 'preview' ? 'webPreview' : 'webProduction';
    const webName = `web-${target}.tar.gz`;
    const webArchive = await verifyRecord(artifactDir, manifest.bundles?.[webKey], webName, 'web_bundle');
    const bridgeArchive = await verifyRecord(
        artifactDir,
        manifest.bundles?.bridge,
        'bridge.tar.gz',
        'bridge_bundle',
    );
    const readModelArchive = await verifyRecord(
        artifactDir,
        manifest.bundles?.readModel,
        'read-model.tar.gz',
        'read_model_bundle',
    );

    let config;
    try {
        config = JSON.parse(await readFile(configPath, 'utf8'));
    } catch {
        fail('target_config_json_invalid');
    }
    assertExactKeys(config, ['schemaVersion', 'environment', 'targets', 'web', 'bridge'], 'target_config');
    if (config.schemaVersion !== 1 || config.environment !== target) fail('target_config_identity_invalid');
    if (!sameJson(config.targets, TARGETS[target])) fail('target_config_targets_invalid');
    scanForbiddenTargets(config);
    if (target === 'public-testnet') validatePublicTestnetConfig(config);
    for (const [section, flag] of FALSE_FLAGS) {
        if (target === 'public-testnet' && flag === 'LIVEPEER_WEBHOOK_QUEUE_ENABLED') continue;
        if (config[section]?.[flag] !== 'false') fail(`${flag.toLowerCase()}_not_false`);
    }
    const baseCanaryFlags = [
        config.web?.NEXT_PUBLIC_ENABLE_PAID_MEDIA_LIVEPEER_V1,
        config.bridge?.LIVEPEER_BRIDGE_ENABLED,
    ];
    const uploadCanaryFlags = [
        config.bridge?.LIVEPEER_NEW_UPLOADS_ENABLED,
        config.bridge?.LIVEPEER_PROVIDER_MUTATIONS_ENABLED,
    ];
    const playbackCanaryFlags = [
        config.web?.NEXT_PUBLIC_ENABLE_PLAYBACK_AUTHORIZER_V2,
        config.bridge?.LIVEPEER_PLAYBACK_ISSUANCE_ENABLED,
        config.bridge?.LIVEPEER_PLAYBACK_V2_ENABLED,
    ];
    const closedCanary = [...baseCanaryFlags, ...uploadCanaryFlags, ...playbackCanaryFlags]
        .every((value) => value === 'false');
    const uploadCanary = baseCanaryFlags.every((value) => value === 'true')
        && uploadCanaryFlags.every((value) => value === 'true')
        && playbackCanaryFlags.every((value) => value === 'false');
    const playbackCanary = baseCanaryFlags.every((value) => value === 'true')
        && uploadCanaryFlags.every((value) => value === 'false')
        && playbackCanaryFlags.every((value) => value === 'true');
    const combinedBeta = [...baseCanaryFlags, ...uploadCanaryFlags, ...playbackCanaryFlags]
        .every((value) => value === 'true');
    if (target === 'production' && !closedCanary) {
        fail('production_livepeer_canary_flags_not_false');
    }
    if (target === 'preview' && !closedCanary && !uploadCanary && !playbackCanary && !combinedBeta) {
        fail('preview_livepeer_canary_flags_invalid');
    }
    const sponsorCanaryFlags = [
        config.web?.NEXT_PUBLIC_ENABLE_SPONSORED_LIVEPEER_UPLOADS,
        config.bridge?.LIVEPEER_SPONSORED_UPLOADS_ENABLED,
        config.bridge?.LIVEPEER_SPONSOR_RELAYER_MUTATIONS_ENABLED,
        config.bridge?.LIVEPEER_OPERATOR_MUTATIONS_ENABLED,
    ];
    if (target === 'production' && sponsorCanaryFlags.some((value) => value !== 'false')) {
        fail('production_sponsor_canary_flags_not_false');
    }
    if (target === 'preview'
        && !(sponsorCanaryFlags.every((value) => value === 'false')
            || sponsorCanaryFlags.every((value) => value === 'true'))) {
        fail('preview_sponsor_canary_flags_invalid');
    }
    if (target === 'preview' && sponsorCanaryFlags[0] === 'true') {
        const relayer = config.bridge?.NEAR_SPONSOR_RELAYER_ACCOUNT_ID;
        if ((!uploadCanary && !combinedBeta)
            || !/^[a-z0-9][a-z0-9._-]{0,62}\.testnet$/.test(relayer || '')
            || [config.bridge?.MARKET_CONTRACT_ID, config.bridge?.ACCESS_CONTRACT_ID,
                config.bridge?.NEAR_OPERATOR_ACCOUNT_ID].includes(relayer)
            || !/^[1-9][0-9]*$/.test(config.bridge?.NEAR_SPONSOR_RELAYER_KEY_EPOCH || '')) {
            fail('preview_sponsor_canary_config_invalid');
        }
        if (!combinedBeta && !JOB_ID_RE.test(config.bridge?.LIVEPEER_OPERATOR_JOB_ID || '')) {
            fail('preview_operator_job_invalid');
        }
        if (combinedBeta && config.bridge?.LIVEPEER_OPERATOR_JOB_ID !== '') {
            fail('preview_public_beta_operator_job_not_empty');
        }
    } else if (config.bridge?.LIVEPEER_OPERATOR_JOB_ID !== '') {
        fail('operator_job_not_empty');
    }
    if (target === 'preview' && (uploadCanary || combinedBeta)) {
        const creators = config.bridge?.LIVEPEER_CREATOR_ALLOWLIST?.split(',') ?? [];
        const publicCreators = combinedBeta
            && (config.bridge?.LIVEPEER_CREATOR_ALLOWLIST === '*'
                || (creators.length === 2
                    && new Set(creators).size === 2
                    && creators.every((creator) => /^[a-z0-9][a-z0-9._-]{0,62}\.testnet$/.test(creator))));
        const expectedCreators = sponsorCanaryFlags[0] === 'true' ? 1 : 2;
        if (!publicCreators && (creators.length !== expectedCreators
            || new Set(creators).size !== expectedCreators
            || creators.some((creator) => !/^[a-z0-9][a-z0-9._-]{0,62}\.testnet$/.test(creator)))) {
            fail('preview_multi_creator_upload_canary_creators_invalid');
        }
        if (config.bridge?.LIVEPEER_MONTHLY_OPERATION_BUDGET_USD_MICROS !== '20000000') {
            fail('preview_multi_creator_upload_canary_monthly_budget_invalid');
        }
        if (config.bridge?.LIVEPEER_JOB_OPERATION_RESERVATION_USD_MICROS !== '2000000') {
            fail('preview_multi_creator_upload_canary_job_reservation_invalid');
        }
    }
    if ((config.bridge?.LIVEPEER_CREATOR_ALLOWLIST || '').includes('*')
        && !(target === 'preview' && combinedBeta
            && config.bridge?.LIVEPEER_CREATOR_ALLOWLIST === '*')) {
        fail('creator_allowlist_wildcard_invalid');
    }
    const operatorArchive = config.bridge?.OPERATOR_OUTBOX_ARCHIVE_ENABLED;
    if (target === 'production' && operatorArchive !== 'false') {
        fail('operator_outbox_archive_enabled_not_false');
    }
    if (target === 'preview' && !['false', 'true'].includes(operatorArchive)) {
        fail('operator_outbox_archive_enabled_invalid');
    }
    if (combinedBeta && operatorArchive !== 'false') {
        fail('preview_public_beta_operator_archive_enabled');
    }
    const derivedReadModel = config.web?.NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL;
    if (target === 'production' && derivedReadModel !== 'false') {
        fail('next_public_enable_derived_read_model_not_false');
    }
    if (target === 'preview' && !['false', 'true'].includes(derivedReadModel)) {
        fail('next_public_enable_derived_read_model_invalid');
    }
    if (derivedReadModel === 'true'
        && config.web?.NEXT_PUBLIC_MARKET_READ_MODEL_URL !== (target === 'public-testnet' ? `https://${PUBLIC_TESTNET_READ_MODEL.domain}` : PREVIEW_READ_MODEL_ORIGIN)) {
        fail('next_public_market_read_model_url_invalid');
    }
    if (target === 'preview' && combinedBeta && derivedReadModel !== 'false') {
        fail('preview_public_beta_derived_read_model_enabled');
    }
    const paymentMode = config.web?.NEXT_PUBLIC_MULTI_ASSET_PAYMENTS_MODE;
    if (paymentMode !== config.bridge?.MULTI_ASSET_PAYMENTS_MODE
        || !['off', 'preview'].includes(paymentMode)
        || (target === 'production' && paymentMode !== 'off')) {
        fail('multi_asset_payments_mode_invalid');
    }
    if (combinedBeta && paymentMode !== 'off') {
        fail('preview_public_beta_multi_asset_payments_enabled');
    }
    assertExactKeys(config.bridge, target === 'public-testnet'
        ? [...BRIDGE_PUBLIC_KEYS, ...PUBLIC_TESTNET_BRIDGE_KEYS,
            ...(Object.hasOwn(config.bridge, 'READ_MODEL_CURRENT_CATALOG_ENABLED') ? ['READ_MODEL_CURRENT_CATALOG_ENABLED'] : [])]
        : BRIDGE_PUBLIC_KEYS, 'bridge_public_config');
    for (const [key, value] of Object.entries(config.bridge)) {
        if (typeof value !== 'string' || /[\0\r\n]/.test(value)) fail(`bridge_var_${key.toLowerCase()}_invalid`);
    }

    return {
        manifest,
        manifestHash: createHash('sha256').update(manifestText).digest('hex'),
        config,
        webArchive,
        bridgeArchive,
        readModelArchive,
    };
}

async function validateWebWrangler(configPath, extractedRoot, target) {
    let config;
    try {
        config = JSON.parse(await readFile(configPath, 'utf8'));
    } catch {
        fail('web_wrangler_json_invalid');
    }
    scanForbiddenTargets(config);
    const expected = {
        $schema: 'node_modules/wrangler/config-schema.json',
        name: 'youtick-web',
        main: '.open-next/worker.js',
        compatibility_date: '2025-03-25',
        compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
        assets: { directory: '.open-next/assets', binding: 'ASSETS' },
        preview_urls: true,
        env: {
            preview: {
                name: TARGETS.preview.web.worker,
                ratelimits: [
                    { name: 'NEAR_RPC_READ_RATE_LIMITER', namespace_id: '1001', simple: { limit: 60, period: 60 } },
                    { name: 'NEAR_RPC_BROADCAST_RATE_LIMITER', namespace_id: '1002', simple: { limit: 10, period: 60 } },
                    ...formRateLimits(1003),
                ],
                routes: [{ pattern: TARGETS.preview.web.domain, custom_domain: true }],
                send_email: FORM_SEND_EMAIL,
                observability: WEB_OBSERVABILITY,
                vars: FORM_VARS,
            },
            production: {
                name: TARGETS.production.web.worker,
                ratelimits: [
                    { name: 'NEAR_RPC_READ_RATE_LIMITER', namespace_id: '2001', simple: { limit: 60, period: 60 } },
                    { name: 'NEAR_RPC_BROADCAST_RATE_LIMITER', namespace_id: '2002', simple: { limit: 10, period: 60 } },
                    ...formRateLimits(2003),
                ],
                routes: [{ pattern: TARGETS.production.web.domain, custom_domain: true }],
                send_email: FORM_SEND_EMAIL,
                observability: WEB_OBSERVABILITY,
                vars: { PUBLIC_ROOT_HOSTS: ROOT_HOSTS_VAR, ...FORM_VARS },
            },
        },
    };
    if (!sameJson(config, expected)) fail('web_wrangler_config_invalid');
    await Promise.all([
        assertRegularFile(join(extractedRoot, '.open-next', 'worker.js'), 'web_worker'),
        stat(join(extractedRoot, '.open-next', 'assets')).then((entry) => {
            if (!entry.isDirectory()) fail('web_assets_missing');
        }),
    ]);
}

async function validateBridgeWrangler(configPath, extractedRoot) {
    const text = await readFile(configPath, 'utf8');
    if (text !== BRIDGE_ARTIFACT_WRANGLER) fail('bridge_wrangler_config_invalid');
    await assertRegularFile(join(extractedRoot, 'index.js'), 'bridge_worker');
}

async function validateReadModelWrangler(configPath, extractedRoot) {
    const text = await readFile(configPath, 'utf8');
    if (text !== READ_MODEL_ARTIFACT_WRANGLER) fail('read_model_wrangler_config_invalid');
    await assertRegularFile(join(extractedRoot, 'worker.js'), 'read_model_worker');
}

export async function writeBridgeArtifactWrangler(outputPath) {
    await writeFile(resolve(outputPath), BRIDGE_ARTIFACT_WRANGLER, { flag: 'wx', mode: 0o600 });
}

export async function writeReadModelArtifactWrangler(outputPath) {
    await writeFile(resolve(outputPath), READ_MODEL_ARTIFACT_WRANGLER, { flag: 'wx', mode: 0o600 });
}

async function writeSanitizedConfigs(extracted, target, config) {
    const expected = TARGETS[target];
    const webBootstrap = join(extracted.web, 'wrangler.bootstrap.json');
    const bridgeBootstrap = join(extracted.bridge, 'wrangler.bootstrap.toml');
    const bridgeCandidate = join(extracted.bridge, 'wrangler.candidate.toml');
    const webRateLimits = target === 'public-testnet' ? [
        { name: 'NEAR_RPC_READ_RATE_LIMITER', namespace_id: '5001', simple: { limit: 60, period: 60 } },
        { name: 'NEAR_RPC_BROADCAST_RATE_LIMITER', namespace_id: '5002', simple: { limit: 10, period: 60 } },
    ] : target === 'preview' ? [
        { name: 'NEAR_RPC_READ_RATE_LIMITER', namespace_id: '1001', simple: { limit: 60, period: 60 } },
        { name: 'NEAR_RPC_BROADCAST_RATE_LIMITER', namespace_id: '1002', simple: { limit: 10, period: 60 } },
    ] : [
        { name: 'NEAR_RPC_READ_RATE_LIMITER', namespace_id: '2001', simple: { limit: 60, period: 60 } },
        { name: 'NEAR_RPC_BROADCAST_RATE_LIMITER', namespace_id: '2002', simple: { limit: 10, period: 60 } },
    ];
    await writeFile(webBootstrap, canonicalJson({
        name: expected.web.worker,
        main: '.open-next/worker.js',
        compatibility_date: '2025-03-25',
        compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
        assets: { directory: '.open-next/assets', binding: 'ASSETS' },
        workers_dev: true,
        preview_urls: true,
        ratelimits: webRateLimits,
    }), { mode: 0o600 });
    await writeFile(bridgeBootstrap, [
        `name = "${expected.bridge.worker}"`,
        'main = "index.js"',
        'compatibility_date = "2024-09-23"',
        'compatibility_flags = ["nodejs_compat"]',
        'workers_dev = true',
        'preview_urls = false',
        '',
        '[vars]',
        'LIVEPEER_BRIDGE_ENABLED = "false"',
        'LIVEPEER_NEW_UPLOADS_ENABLED = "false"',
        'LIVEPEER_PLAYBACK_ISSUANCE_ENABLED = "false"',
        'LIVEPEER_PLAYBACK_V2_ENABLED = "false"',
        'LIVEPEER_PLAYBACK_SHADOW_V2_ENABLED = "false"',
        'LIVEPEER_WEBHOOK_QUEUE_ENABLED = "false"',
        'LIVEPEER_PROVIDER_MUTATIONS_ENABLED = "false"',
        'LIVEPEER_OPERATOR_MUTATIONS_ENABLED = "false"',
        'LIVEPEER_OPERATOR_JOB_ID = ""',
        'UPLOAD_JOB_ARCHIVE_ENABLED = "false"',
        'OPERATOR_OUTBOX_ARCHIVE_ENABLED = "false"',
        'LIVEPEER_NEAR_CREATOR_FEE_ENABLED = "false"',
        'MULTI_ASSET_PAYMENTS_MODE = "off"',
        'MULTI_ASSET_PAYMENT_ASSET_IDS = ""',
        '',
        '[version_metadata]',
        'binding = "CF_VERSION_METADATA"',
        '',
        '[[ratelimits]]',
        'name = "PUBLIC_BETA_RATE_LIMITER"',
        target === 'public-testnet' ? 'namespace_id = "5003"' : 'namespace_id = "3001"',
        'simple = { limit = 30, period = 60 }',
        '',
        '[[durable_objects.bindings]]',
        'name = "LIVEPEER_CONTROL"',
        'class_name = "LivepeerControl"',
        '',
        '[[migrations]]',
        'tag = "v1"',
        'new_sqlite_classes = ["LivepeerControl"]',
        '',
    ].join('\n'), { mode: 0o600 });
    await writeFile(
        bridgeCandidate,
        `${target === 'public-testnet' ? BRIDGE_ARTIFACT_WRANGLER
            .replace('namespace_id = "3001"', 'namespace_id = "5003"')
            .replace('[vars]', [
                '[vars]',
                'LIVEPEER_WEBHOOK_QUEUE_BATCH_SIZE = "10"',
                'LIVEPEER_WEBHOOK_QUEUE_BATCH_TIMEOUT_SECONDS = "5"',
                'LIVEPEER_WEBHOOK_QUEUE_MAX_RETRIES = "3"',
                'LIVEPEER_WEBHOOK_QUEUE_MAX_CONCURRENCY = "1"',
                'LIVEPEER_WEBHOOK_QUEUE_RETENTION_SECONDS = "86400"',
                `LIVEPEER_WEBHOOK_QUEUE_DLQ = "${config.bridge.LIVEPEER_DLQ_NAME}"`,
            ].join('\n')) : BRIDGE_ARTIFACT_WRANGLER}${target === 'preview'
            ? `${BRIDGE_PREVIEW_QUEUE_PRODUCER}${BRIDGE_PREVIEW_D1_BINDING}`
            : target === 'public-testnet' ? [
                '', '[[queues.producers]]', 'binding = "LIVEPEER_EVENTS"',
                `queue = "${config.bridge.LIVEPEER_QUEUE_NAME}"`,
                '', '[[d1_databases]]', 'binding = "MARKET_READ_MODEL"',
                `database_name = "${config.bridge.MARKET_READ_MODEL_DATABASE_NAME}"`,
                `database_id = "${config.bridge.MARKET_READ_MODEL_DATABASE_ID}"`, '',
            ].join('\n') : ''}`,
        { mode: 0o600 },
    );
    let readModelCandidate;
    if (target === 'public-testnet') {
        readModelCandidate = join(extracted.readModel, 'wrangler.candidate.json');
        await writeFile(readModelCandidate, canonicalJson({
            name: PUBLIC_READ_MODEL_TARGET.worker, main: 'worker.js',
            compatibility_date: '2026-08-10', compatibility_flags: ['nodejs_compat'],
            workers_dev: false, preview_urls: false,
            triggers: { crons: ['* * * * *'] },
            version_metadata: { binding: 'CF_VERSION_METADATA' },
            observability: { enabled: true, head_sampling_rate: 1 },
            vars: {
                VIDEO_ENVIRONMENT: 'public-testnet', MARKET_CONTRACT_ID: config.bridge.MARKET_CONTRACT_ID,
                READ_MODEL_ENABLED: String(publicTestnetMode(config) !== 'closed'),
                // The history scanner only feeds the v1 reader; with the current catalogue serving Web it is paused.
                READ_MODEL_INGESTION_ENABLED: String(publicReadModelIngestionEnabled(config)),
                READ_MODEL_CURRENT_CATALOG_ENABLED: config.bridge.READ_MODEL_CURRENT_CATALOG_ENABLED ?? 'false',
                READ_MODEL_BACKFILL_ENABLED: 'false', READ_MODEL_BACKFILL_CONTINUE_ENABLED: 'false',
                READ_MODEL_NETWORK: 'testnet', READ_MODEL_CONTRACT_ID: config.bridge.MARKET_CONTRACT_ID,
                READ_MODEL_START_BLOCK_HEIGHT: config.bridge.READ_MODEL_START_BLOCK_HEIGHT,
                READ_MODEL_MAX_BLOCKS_PER_RUN: '180', READ_MODEL_WEB_ORIGIN: `https://${expected.web.domain}`,
                READ_MODEL_NEAR_RPC_URL: 'https://test.rpc.fastnear.com',
            },
            d1_databases: [{ binding: 'MARKET_READ_MODEL',
                database_name: config.bridge.MARKET_READ_MODEL_DATABASE_NAME,
                database_id: config.bridge.MARKET_READ_MODEL_DATABASE_ID, migrations_dir: 'd1' }],
        }), { mode: 0o600 });
    }
    return { webBootstrap, bridgeBootstrap, bridgeCandidate, readModelCandidate };
}

function runProcess(command, args, { cwd, env = process.env, echo = false } = {}) {
    return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let outputBytes = 0;
        const collect = (chunk, stream) => {
            outputBytes += chunk.length;
            if (outputBytes > MAX_OUTPUT_BYTES) {
                child.kill('SIGKILL');
                return;
            }
            if (stream === 'stdout') stdout += chunk;
            else stderr += chunk;
            if (echo) (stream === 'stdout' ? process.stdout : process.stderr).write(chunk);
        };
        child.stdout.on('data', (chunk) => collect(chunk, 'stdout'));
        child.stderr.on('data', (chunk) => collect(chunk, 'stderr'));
        child.once('error', rejectPromise);
        child.once('close', (code, signal) => {
            if (outputBytes > MAX_OUTPUT_BYTES) {
                rejectPromise(new Error(`command_output_too_large: ${basename(command)}`));
                return;
            }
            resolvePromise({ code, signal, stdout, stderr });
        });
    });
}

function successful(result, label) {
    if (result.code !== 0) {
        const detail = result.stderr.trim().split('\n').at(-1) || `exit_${result.code}`;
        fail(`${label}_failed: ${detail}`);
    }
    return result;
}

function safeArchivePath(value) {
    if (!value || /[\0\r\n\\]/.test(value) || value.startsWith('/')) return false;
    let path = value;
    while (path.startsWith('./')) path = path.slice(2);
    path = path.replace(/\/$/, '');
    if (!path) return true;
    if (posix.isAbsolute(path) || path.split('/').some((part) => !part || part === '..')) return false;
    return posix.normalize(path) === path;
}

function safeArchiveSymlink(entry, target) {
    if (!target || /[\0\r\n\\]/.test(target) || posix.isAbsolute(target)) return false;
    let path = entry;
    while (path.startsWith('./')) path = path.slice(2);
    path = path.replace(/\/$/, '');
    const resolved = posix.normalize(posix.join(posix.dirname(path), target));
    return resolved !== '..' && !resolved.startsWith('../') && !posix.isAbsolute(resolved);
}

async function inspectExtracted(root) {
    const visit = async (directory) => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name);
            const fromRoot = relative(root, path);
            if (!fromRoot || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) fail('archive_path_escape');
            const metadata = await lstat(path);
            if (metadata.isSymbolicLink()) {
                const target = await readlink(path);
                const resolved = resolve(dirname(path), target);
                const targetRelative = relative(root, resolved);
                if (isAbsolute(target) || targetRelative === '..' || targetRelative.startsWith(`..${sep}`)) {
                    fail('archive_symlink_escape');
                }
            } else if (metadata.isDirectory()) await visit(path);
            else if (!metadata.isFile()) fail('archive_special_file');
        }
    };
    await visit(root);
}

async function extractArchive(archive, destination) {
    const list = successful(await runProcess('tar', ['-tzf', archive]), 'archive_list').stdout;
    const entries = list.split('\n').filter(Boolean);
    if (!entries.length || entries.some((entry) => !safeArchivePath(entry))) fail('archive_path_invalid');
    const verbose = successful(await runProcess('tar', ['-tvzf', archive]), 'archive_verbose_list').stdout;
    const verboseEntries = verbose.split('\n').filter(Boolean);
    if (verboseEntries.length !== entries.length
        || verboseEntries.some((entry) => !['-', 'd', 'l'].includes(entry[0]))) {
        fail('archive_entry_type_invalid');
    }
    for (let index = 0; index < verboseEntries.length; index += 1) {
        if (verboseEntries[index][0] !== 'l') continue;
        const marker = verboseEntries[index].lastIndexOf(' -> ');
        if (marker < 0 || !safeArchiveSymlink(entries[index], verboseEntries[index].slice(marker + 4))) {
            fail('archive_symlink_escape');
        }
    }
    await mkdir(destination, { recursive: true });
    successful(await runProcess(
        'tar',
        ['--no-same-owner', '--no-same-permissions', '-xzf', archive, '-C', destination],
    ), 'archive_extract');
    await inspectExtracted(destination);
}

function parseEvents(text, label) {
    if (!text.trim()) return [];
    return text.trimEnd().split('\n').map((line) => {
        try {
            const event = JSON.parse(line);
            if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error();
            return event;
        } catch {
            fail(`${label}_wrangler_output_invalid`);
        }
    });
}

async function makeWranglerRunner(binary, tempRoot, { echo, label }) {
    await assertRegularFile(await realpath(binary), 'wrangler_binary');
    const version = successful(await runProcess(binary, ['--version']), 'wrangler_version').stdout;
    if (!new RegExp(`(^|\\s)${WRANGLER_VERSION.replaceAll('.', '\\.')}($|\\s)`).test(version)) {
        fail('wrangler_version_invalid');
    }
    let call = 0;
    return async (args, { cwd, allowFailure = false } = {}) => {
        call += 1;
        const outputPath = join(tempRoot, `wrangler-${label}-${call}.ndjson`);
        const childEnvironment = {
            ...process.env,
            CI: 'true',
            WRANGLER_OUTPUT_FILE_PATH: outputPath,
            WRANGLER_SEND_METRICS: 'false',
        };
        delete childEnvironment.NEAR_RPC_URL;
        delete childEnvironment.ONECLICK_API_KEY;
        delete childEnvironment.FORMS_TURNSTILE_SECRET;
        delete childEnvironment.LIVEPEER_API_KEY;
        delete childEnvironment.LIVEPEER_WEBHOOK_SECRET;
        delete childEnvironment.LIVEPEER_JWT_PRIVATE_KEY;
        delete childEnvironment.LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN;
        delete childEnvironment.NEAR_OPERATOR_PRIVATE_KEY;
        delete childEnvironment.CREATOR_FEE_QUOTE_PRIVATE_KEY;
        delete childEnvironment.NEAR_SPONSOR_RELAYER_PRIVATE_KEY;
        const result = await runProcess(binary, args, {
            cwd,
            echo,
            env: childEnvironment,
        });
        let output = '';
        try {
            output = await readFile(outputPath, 'utf8');
        } catch {
            // Read-only commands do not emit structured output.
        }
        const response = { ...result, events: parseEvents(output, `call_${call}`), args };
        if (!allowFailure && result.code !== 0) {
            const detail = result.stderr.trim().split('\n').at(-1) || `exit_${result.code}`;
            fail(`wrangler_command_failed: ${detail}`);
        }
        return response;
    };
}

function exactBootstrapFailure(result) {
    const failures = result.events.filter((event) => event.type === 'command-failed');
    return result.code !== 0 && failures.length === 1 && failures[0].code === 10007;
}

function exactNoDeploymentsFailure(result, worker) {
    const failures = result.events.filter((event) => event.type === 'command-failed');
    return result.code !== 0 && failures.length === 1
        && failures[0].code === undefined
        && failures[0].message === `The Worker ${worker} has no deployments.`;
}

function outputEvent(result, type) {
    const events = result.events.filter((event) => event.type === type);
    if (result.code !== 0 || events.length !== 1) fail(`${type.replaceAll('-', '_')}_output_invalid`);
    return events[0];
}

function versionId(value, label) {
    if (typeof value !== 'string' || !VERSION_RE.test(value)) fail(`${label}_version_invalid`);
    return value;
}

function parseDeployment(stdout, label) {
    let deployment;
    try {
        deployment = JSON.parse(stdout);
    } catch {
        fail(`${label}_deployment_json_invalid`);
    }
    if (!deployment || !Array.isArray(deployment.versions) || !deployment.versions.length) {
        fail(`${label}_deployment_invalid`);
    }
    return deployment.versions.map((entry) => ({
        version: versionId(entry?.version_id, label),
        percentage: entry?.percentage,
    }));
}

function assertTraffic(actual, expected, label) {
    const normalize = (traffic) => [...traffic]
        .map(({ version, percentage }) => ({ version, percentage }))
        .sort((left, right) => left.version.localeCompare(right.version));
    if (!sameJson(normalize(actual), normalize(expected))) fail(`${label}_traffic_invalid`);
}

function componentArgs(component, target, extracted, releaseConfig, sanitized, bridgeSecretsFile, webSecretsFile = null) {
    const expected = component === 'readModel' ? (target === 'public-testnet' ? PUBLIC_READ_MODEL_TARGET : READ_MODEL_TARGET) : TARGETS[target][component];
    const config = component === 'web'
        ? target === 'public-testnet' ? sanitized.webBootstrap : join(extracted, 'wrangler.jsonc')
        : component === 'bridge'
            ? sanitized.bridgeCandidate
            : sanitized.readModelCandidate ?? join(extracted, 'wrangler.toml');
    const entry = join(
        extracted,
        component === 'web' ? '.open-next/worker.js' : component === 'bridge' ? 'index.js' : 'worker.js',
    );
    const base = ['--config', config, '--name', expected.worker];
    if (component === 'web' && target !== 'public-testnet') base.push('--env', target);
    const bootstrapConfig = component === 'web'
        ? sanitized.webBootstrap
        : component === 'bridge'
            ? sanitized.bridgeBootstrap
            : config;
    const bootstrapBase = ['--config', bootstrapConfig, '--name', expected.worker];
    const vars = component === 'bridge'
        ? (target === 'public-testnet' ? [...BRIDGE_PUBLIC_KEYS, ...PUBLIC_TESTNET_BRIDGE_KEYS] : BRIDGE_PUBLIC_KEYS)
            .flatMap((key) => ['--var', `${key}:${releaseConfig.bridge[key]}`])
        : [];
    const uploadMode = component === 'web' ? [] : ['--no-bundle'];
    // Wrangler adds a secrets file to the secrets of earlier versions and never deletes one that is left out.
    const secrets = component === 'bridge'
        ? ['--secrets-file', bridgeSecretsFile]
        : component === 'web' && webSecretsFile ? ['--secrets-file', webSecretsFile] : [];
    return {
        expected,
        config,
        entry,
        base,
        bootstrapBase,
        vars,
        uploadMode,
        secrets,
    };
}

async function currentTraffic(run, args, label, { allowFailure = false } = {}) {
    const result = await run(
        ['deployments', 'status', '--json', ...args.base],
        { cwd: dirname(args.config), allowFailure },
    );
    if (result.code !== 0) return { result, traffic: null };
    return { result, traffic: parseDeployment(result.stdout, label) };
}

async function requireTraffic(run, args, expected, label, attempts = 1) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        const { traffic } = await currentTraffic(run, args, label);
        try {
            assertTraffic(traffic, expected, label);
            return;
        } catch (error) {
            if (attempt === attempts - 1) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
}

async function prepareComponent({ component, target, sha, run, args, bootstrapAllowed }) {
    const before = await currentTraffic(run, args, `${component}_before`, { allowFailure: true });
    let previousVersion;
    if (before.traffic) {
        const stable = before.traffic.filter(({ percentage }) => percentage === 100);
        if (stable.length !== 1
            || before.traffic.some(({ percentage }) => ![0, 100].includes(percentage))
            || new Set(before.traffic.map(({ version }) => version)).size !== before.traffic.length) {
            fail(`${component}_existing_deployment_not_stable`);
        }
        previousVersion = stable[0].version;
    } else if (!bootstrapAllowed || (!exactBootstrapFailure(before.result)
        && !exactNoDeploymentsFailure(before.result, args.expected.worker))) {
        fail(`${component}_previous_deployment_unverified`);
    }

    const uploadVersion = (message, allowFailure) => run([
        'versions', 'upload', args.entry, ...args.uploadMode, ...args.base, ...args.vars, ...args.secrets,
        '--tag', sha, '--message', message,
    ], { cwd: dirname(args.config), allowFailure });
    // A Worker the status call proved missing (10007) goes straight to its bootstrap deploy: Wrangler
    // refuses `versions upload` for it with an error that carries no code.
    const workerMissing = !before.traffic && exactBootstrapFailure(before.result);
    if ((component !== 'bridge' || before.traffic) && !workerMissing) {
        const upload = await uploadVersion(`YouTick ${target} ${sha}`, true);

        if (upload.code === 0) {
            const event = outputEvent(upload, 'version-upload');
            if (event.worker_name !== args.expected.worker) fail(`${component}_uploaded_worker_invalid`);
            if (before.traffic) {
                return {
                    component,
                    previous: previousVersion,
                    candidate: versionId(event.version_id, component),
                    previewUrl: event.preview_url,
                    bootstrap: false,
                };
            }
        } else if (!exactBootstrapFailure(upload) || before.traffic || !bootstrapAllowed) {
            const code = upload.events.find((event) => event.type === 'command-failed')?.code ?? 'unknown';
            fail(`${component}_upload_failed_${code}`);
        }
    }
    const deployed = await run([
        'deploy',
        args.entry,
        ...args.uploadMode,
        ...args.bootstrapBase,
        ...args.vars,
        ...args.secrets,
        '--tag',
        sha,
        '--message',
        `YouTick ${target} bootstrap ${sha}`,
    ], { cwd: dirname(args.config) });
    const event = outputEvent(deployed, 'deploy');
    if (event.worker_name !== args.expected.worker) fail(`${component}_bootstrapped_worker_invalid`);
    const bootstrapVersion = versionId(event.version_id, component);
    const bootstrapUrl = component === 'readModel'
        ? null
        : bootstrapWorkersDevUrl(event.targets, args.expected.worker, component);
    await requireTraffic(
        run,
        args,
        [{ version: bootstrapVersion, percentage: 100 }],
        `${component}_bootstrap`,
    );
    const candidateUpload = await uploadVersion(`YouTick ${target} candidate ${sha}`, false);
    const candidateEvent = outputEvent(candidateUpload, 'version-upload');
    if (candidateEvent.worker_name !== args.expected.worker) {
        fail(`${component}_uploaded_worker_invalid`);
    }
    return {
        component,
        previous: bootstrapVersion,
        candidate: versionId(candidateEvent.version_id, component),
        previewUrl: candidateEvent.preview_url,
        bootstrapUrl,
        bootstrap: true,
    };
}

function bootstrapWorkersDevUrl(targets, worker, label) {
    if (!Array.isArray(targets) || targets.length !== 1 || typeof targets[0] !== 'string') {
        fail(`${label}_bootstrap_targets_invalid`);
    }
    let url;
    try {
        url = new URL(targets[0]);
    } catch {
        fail(`${label}_bootstrap_targets_invalid`);
    }
    const prefix = `${worker}.`;
    const suffix = '.workers.dev';
    const accountSubdomain = url.hostname.slice(prefix.length, -suffix.length);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/'
        || url.search || url.hash || !url.hostname.startsWith(prefix)
        || !url.hostname.endsWith(suffix) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(accountSubdomain)) {
        fail(`${label}_bootstrap_targets_invalid`);
    }
    return url.origin;
}

function webPreviewUrl(value, worker, accountSubdomain, version) {
    let url;
    try {
        url = new URL(value);
    } catch {
        fail('web_preview_url_invalid');
    }
    const expectedHostname = `${version.slice(0, 8)}-${worker}.${accountSubdomain}.workers.dev`;
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/'
        || url.search || url.hash || url.hostname !== expectedHostname) {
        fail('web_preview_url_invalid');
    }
    return url.origin;
}

async function deployTraffic(run, args, traffic, message) {
    const specs = traffic.map(({ version, percentage }) => `${version}@${percentage}`);
    outputEvent(await run([
        'versions', 'deploy', ...specs, '--yes', ...args.base, '--message', message,
    ], { cwd: dirname(args.config) }), 'version-deploy');
    await requireTraffic(run, args, traffic, args.expected.worker, 5);
}

function smokeInput(target, webUrl, override = {}) {
    const expected = TARGETS[target];
    return {
        webUrl,
        bridgeUrl: `https://${expected.bridge.domain}`,
        allowedOrigin: `https://${expected.web.domain}`,
        deniedOrigin: 'https://release-smoke.invalid',
        ...override,
    };
}

function createCloudflareApi(fetchImpl, accountId, apiToken) {
    if (typeof fetchImpl !== 'function') fail('cloudflare_fetch_invalid');
    if (!/^[a-f0-9]{32}$/.test(accountId || '') || typeof apiToken !== 'string' || !apiToken.trim()) {
        fail('cloudflare_api_credentials_invalid');
    }
    return async (path, { method = 'GET', body } = {}) => {
        let response;
        try {
            response = await fetchImpl(`https://api.cloudflare.com/client/v4${path}`, {
                method,
                headers: {
                    Authorization: `Bearer ${apiToken}`,
                    Accept: 'application/json',
                    ...(body ? { 'Content-Type': 'application/json' } : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
            });
        } catch {
            fail('cloudflare_api_unreachable');
        }
        let payload;
        try {
            payload = await response.json();
        } catch {
            fail('cloudflare_api_json_invalid');
        }
        if (!response.ok || payload?.success !== true || payload.result === undefined) {
            fail(`cloudflare_api_status_${response.status}`);
        }
        return payload.result;
    };
}

function domainTargets(target) {
    return target === 'public-testnet' ? { ...TARGETS[target], readModel: PUBLIC_TESTNET_READ_MODEL } : TARGETS[target];
}

async function requirePublicQueue(api, accountId, config) {
    const names = [config.bridge.LIVEPEER_QUEUE_NAME, config.bridge.LIVEPEER_DLQ_NAME];
    const queues = [];
    for (const name of names) {
        const records = await api(`/accounts/${accountId}/queues?name=${encodeURIComponent(name)}`);
        const matches = Array.isArray(records) ? records.filter((entry) => entry.queue_name === name) : [];
        if (matches.length !== 1 || !/^[a-f0-9]{32}$/.test(matches[0].queue_id)) fail('public_queue_binding_unproven');
        queues.push(matches[0]);
    }
    if (queues[0].queue_id === queues[1].queue_id) fail('public_queue_binding_unproven');
    const consumers = await api(`/accounts/${accountId}/queues/${queues[0].queue_id}/consumers`);
    const consumer = consumers?.[0];
    const workerNames = [consumer?.script_name, consumer?.script].filter((name) => name !== undefined);
    if (!Array.isArray(consumers) || consumers.length !== 1 || consumer.type !== 'worker'
        || workerNames.length === 0 || workerNames.some((name) => name !== PUBLIC_TESTNET_TARGET.bridge.worker)
        || consumer.dead_letter_queue !== names[1]
        || consumer.settings?.batch_size !== 10 || consumer.settings?.max_concurrency !== 1
        || consumer.settings?.max_retries !== 3 || consumer.settings?.max_wait_time_ms !== 5000) fail('public_queue_consumer_unproven');
}

function validDomainRecord(record) {
    return record && typeof record.id === 'string' && VERSION_RE.test(record.id)
        && typeof record.hostname === 'string'
        && record.hostname === record.hostname.toLowerCase()
        && typeof record.service === 'string'
        && (record.environment === undefined || record.environment === 'production')
        && /^[a-f0-9]{32}$/.test(record.zone_id || '');
}

async function listDomains(api, accountId, filter, value) {
    const query = new URLSearchParams({ [filter]: value });
    const records = await api(`/accounts/${accountId}/workers/domains?${query}`);
    if (!Array.isArray(records) || records.some((record) => !validDomainRecord(record))) {
        fail('worker_domain_record_invalid');
    }
    if (records.some((record) => record[filter] !== value)) fail('worker_domain_filter_invalid');
    return records;
}

// The Custom Domains of one release component. Root hosts on the production web Worker are not part of
// its own domain and are inspected separately.
async function componentDomains(api, accountId, wanted) {
    const [byHostname, byWorker] = await Promise.all([
        listDomains(api, accountId, 'hostname', wanted.domain),
        listDomains(api, accountId, 'service', wanted.worker),
    ]);
    return [
        byHostname,
        wanted.worker === TARGETS.production.web.worker
            ? byWorker.filter((record) => !ROOT_HOSTS.includes(record.hostname))
            : byWorker,
    ];
}

async function inspectDomainBindings(api, accountId, zoneId, target, phase) {
    const expected = domainTargets(target);
    const rootHosts = [];
    for (const root of ROOT_HOSTS) {
        for (const record of await listDomains(api, accountId, 'hostname', root)) {
            if (record.service === TARGETS.production.web.worker && record.zone_id === zoneId) {
                rootHosts.push(root);
            } else if (MANAGED_WORKERS.has(record.service) || record.service === LEGACY_BRIDGE_WORKER) {
                fail('worker_domain_root_or_legacy_forbidden');
            }
        }
    }

    const states = {};
    const zoneIds = new Set();
    for (const component of Object.keys(expected)) {
        const wanted = expected[component];
        const [byHostname, byWorker] = await componentDomains(api, accountId, wanted);
        if (!byHostname.length && !byWorker.length) {
            states[component] = 'missing';
        } else {
            if (byHostname.length !== 1 || byWorker.length !== 1
                || byHostname[0].hostname !== wanted.domain
                || byHostname[0].service !== wanted.worker
                || byWorker[0].hostname !== wanted.domain
                || byWorker[0].service !== wanted.worker
                || byHostname[0].zone_id !== zoneId
                || byWorker[0].zone_id !== zoneId) {
                fail(`${component}_worker_domain_drift`);
            }
            states[component] = 'attached';
            zoneIds.add(byHostname[0].zone_id);
        }
        if (phase === 'after' && states[component] !== 'attached') {
            fail(`${component}_worker_domain_missing`);
        }
    }
    return { states, zoneIds: [...zoneIds], rootHosts };
}

async function exactTargetDomain(api, accountId, zoneId, wanted) {
    const [byHostname, byWorker] = await componentDomains(api, accountId, wanted);
    if (!byHostname.length && !byWorker.length) return null;
    if (byHostname.length !== 1 || byWorker.length !== 1
        || byHostname[0].id !== byWorker[0].id
        || byHostname[0].hostname !== wanted.domain
        || byHostname[0].service !== wanted.worker
        || byHostname[0].zone_id !== zoneId) {
        return null;
    }
    return {
        id: byHostname[0].id,
        hostname: wanted.domain,
        service: wanted.worker,
        zone_id: zoneId,
    };
}

async function reconcileCreatedDomains(
    api, accountId, zoneId, target, beforeStates, attempted, created,
) {
    const known = new Set(created.map((domain) => domain.id));
    for (const component of Object.keys(domainTargets(target)).reverse()) {
        if (beforeStates[component] !== 'missing' || !attempted.has(component)) continue;
        const domain = await exactTargetDomain(api, accountId, zoneId, domainTargets(target)[component]);
        if (domain && !known.has(domain.id)) {
            created.push(domain);
            known.add(domain.id);
        }
    }
}

async function attachDomains(api, accountId, zoneId, target, states, attempted, created) {
    const expected = domainTargets(target);
    for (const component of Object.keys(domainTargets(target)).reverse()) {
        if (states[component] === 'attached') continue;
        const wanted = expected[component];
        const [byHostname, byWorker] = await componentDomains(api, accountId, wanted);
        if (byHostname.length || byWorker.length) fail(`${component}_worker_domain_attach_race`);
        attempted.add(component);
        let result;
        try {
            result = await api(`/accounts/${accountId}/workers/domains`, {
                method: 'PUT',
                body: {
                    environment: 'production',
                    hostname: wanted.domain,
                    service: wanted.worker,
                    zone_id: zoneId,
                },
            });
        } catch (error) {
            const reconciled = await exactTargetDomain(api, accountId, zoneId, wanted);
            if (!reconciled) throw error;
            result = reconciled;
        }
        if (!validDomainRecord(result)
            || result.hostname !== wanted.domain
            || result.service !== wanted.worker
            || result.zone_id !== zoneId) {
            fail(`${component}_worker_domain_attach_invalid`);
        }
        created.push({ id: result.id, hostname: result.hostname, service: result.service });
    }
}

async function accountWorkersDevSubdomain(api, accountId) {
    const account = await api(`/accounts/${accountId}/workers/subdomain`);
    if (!account || typeof account.subdomain !== 'string'
        || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(account.subdomain)) {
        fail('workers_dev_account_subdomain_invalid');
    }
    return account.subdomain;
}

async function workersDevUrls(api, accountId, accountSubdomain, target, prepared, bridgeRequired) {
    const urls = {};
    for (const component of bridgeRequired ? ['web', 'bridge'] : ['web']) {
        const worker = TARGETS[target][component].worker;
        const settings = await api(
            `/accounts/${accountId}/workers/scripts/${encodeURIComponent(worker)}/subdomain`,
        );
        if (!settings || settings.enabled !== true
            || typeof settings.previews_enabled !== 'boolean'
            || (component === 'web' && settings.previews_enabled !== true)) {
            fail(`${component}_workers_dev_disabled`);
        }
        urls[component] = `https://${worker}.${accountSubdomain}.workers.dev`;
        if (prepared[component].bootstrap && prepared[component].bootstrapUrl !== urls[component]) {
            fail(`${component}_bootstrap_target_mismatch`);
        }
    }
    return urls;
}

async function detachCreatedDomains(api, accountId, created) {
    const errors = [];
    for (const domain of [...created].reverse()) {
        try {
            const [byHostname, byWorker] = await Promise.all([
                listDomains(api, accountId, 'hostname', domain.hostname),
                listDomains(api, accountId, 'service', domain.service),
            ]);
            if (byHostname.length !== 1 || byWorker.length !== 1
                || byHostname[0].id !== domain.id || byWorker[0].id !== domain.id) {
                fail('created_domain_identity_changed');
            }
            await api(`/accounts/${accountId}/workers/domains/${domain.id}`, { method: 'DELETE' });
            const [remainingHostname, remainingWorker] = await Promise.all([
                listDomains(api, accountId, 'hostname', domain.hostname),
                listDomains(api, accountId, 'service', domain.service),
            ]);
            if (remainingHostname.length || remainingWorker.length) fail('created_domain_detach_unverified');
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length) throw new AggregateError(errors, 'cloudflare_release_domain_cleanup_failed');
}

function routeHostname(pattern) {
    if (typeof pattern !== 'string') return null;
    const match = /^(?:https?:\/\/)?([^/*]+)(?:\/.*)?$/.exec(pattern.trim());
    return match?.[1]?.toLowerCase() ?? null;
}

async function verifyClassicRoutes(api, zoneIds, target, rootHosts = []) {
    const expected = domainTargets(target);
    const targetWorkers = new Set(Object.values(expected).map((entry) => entry.worker));
    for (const zoneId of zoneIds) {
        const routes = await api(`/zones/${zoneId}/workers/routes`);
        for (const route of routes) {
            if (!route || typeof route.pattern !== 'string'
                || (route.script !== null && typeof route.script !== 'string')) {
                fail('worker_route_record_invalid');
            }
            const hostname = routeHostname(route.pattern);
            if (targetWorkers.has(route.script)
                || Object.values(expected).some((entry) => entry.domain === hostname)
                || (ROOT_HOSTS.includes(hostname) && route.script === LEGACY_BRIDGE_WORKER)) {
                fail('worker_classic_route_forbidden');
            }
            // A route takes precedence over a Custom Domain on the same hostname.
            if (rootHosts.includes(hostname)) fail('worker_classic_route_shadows_root');
        }
    }
}

async function restorePrevious(runByComponent, argsByComponent, prepared, reason) {
    const errors = [];
    const restore = async (component) => {
        const state = prepared[component];
        if (!state?.previous) return;
        try {
            await deployTraffic(
                runByComponent[component],
                argsByComponent[component],
                [{ version: state.previous, percentage: 100 }],
                `YouTick rollback ${reason}`,
            );
        } catch (error) {
            errors.push(`${component}: ${error instanceof Error ? error.message : 'rollback_failed'}`);
        }
    };
    await restore('readModel');
    await restore('bridge');
    await restore('web');
    if (errors.length) fail(`rollback_failed: ${errors.join('; ')}`);
}

async function runProductionRollbackTest({ runByComponent, argsByComponent, prepared, smokeFn, target }) {
    if (!prepared.web.previous || !prepared.bridge.previous) {
        fail('production_rollback_test_not_possible');
    }
    let testError;
    try {
        await deployTraffic(
            runByComponent.bridge,
            argsByComponent.bridge,
            [{ version: prepared.bridge.previous, percentage: 100 }],
            'YouTick dark production rollback test (bridge old)',
        );
        await deployTraffic(
            runByComponent.web,
            argsByComponent.web,
            [{ version: prepared.web.previous, percentage: 100 }],
            'YouTick dark production rollback test (web old)',
        );
        await smokeFn(smokeInput(target, `https://${TARGETS[target].web.domain}`, {
            expectedBridgeVersion: prepared.bridge.previous,
            includePlaybackV2: false,
        }));
    } catch (error) {
        testError = error;
    }

    let restoreError;
    try {
        await deployTraffic(
            runByComponent.bridge,
            argsByComponent.bridge,
            [{ version: prepared.bridge.candidate, percentage: 100 }],
            'YouTick dark production rollback test (bridge restore)',
        );
        await deployTraffic(
            runByComponent.web,
            argsByComponent.web,
            [{ version: prepared.web.candidate, percentage: 100 }],
            'YouTick dark production rollback test (web restore)',
        );
        await smokeFn(smokeInput(target, `https://${TARGETS[target].web.domain}`, {
            expectedBridgeVersion: prepared.bridge.candidate,
        }));
    } catch (error) {
        restoreError = error;
    }
    if (restoreError) throw restoreError;
    if (testError) throw testError;
    return true;
}

export async function deployRelease({
    target,
    sha,
    artifactDir: artifactValue,
    receiptOutput: receiptValue,
    repoRoot: repoValue = resolve(import.meta.dirname, '..'),
    wranglerPaths,
    smokeFn = runReleaseSmoke,
    rootSmokeFn = runRootSmoke,
    formsSmokeFn = runFormsSmoke,
    echoWrangler = true,
    rollbackTest = process.env.RELEASE_ROLLBACK_TEST,
    cloudflareFetch = fetch,
    cloudflareAccountId = process.env.CLOUDFLARE_ACCOUNT_ID,
    cloudflareApiToken = process.env.CLOUDFLARE_API_TOKEN,
    cloudflareZoneId = process.env.CLOUDFLARE_ZONE_ID,
    nearRpcUrl: nearRpcUrlValue = process.env.NEAR_RPC_URL,
    oneClickApiKey: oneClickApiKeyValue = process.env.ONECLICK_API_KEY,
    formsTurnstileSecret: formsTurnstileSecretValue = process.env.FORMS_TURNSTILE_SECRET,
    livepeerApiKey: livepeerApiKeyValue = process.env.LIVEPEER_API_KEY,
    livepeerWebhookSecret: livepeerWebhookSecretValue = process.env.LIVEPEER_WEBHOOK_SECRET,
    livepeerJwtPrivateKey: livepeerJwtPrivateKeyValue = process.env.LIVEPEER_JWT_PRIVATE_KEY,
    paidMediaOperatorToken: paidMediaOperatorTokenValue = process.env.LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN,
    nearOperatorPrivateKey: nearOperatorPrivateKeyValue = process.env.NEAR_OPERATOR_PRIVATE_KEY,
    creatorFeeQuotePrivateKey: creatorFeeQuotePrivateKeyValue = process.env.CREATOR_FEE_QUOTE_PRIVATE_KEY,
    nearSponsorRelayerPrivateKey: nearSponsorRelayerPrivateKeyValue = process.env.NEAR_SPONSOR_RELAYER_PRIVATE_KEY,
    sleepFn = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)),
} = {}) {
    if (!Object.hasOwn(TARGETS, target)) fail('target_invalid');
    if (!GIT_SHA_RE.test(sha || '')) fail('sha_invalid');
    if (rollbackTest && !['true', 'false'].includes(rollbackTest)) fail('rollback_test_flag_invalid');
    const nearRpcUrl = validateNearRpcUrl(nearRpcUrlValue);
    const artifactDir = resolve(artifactValue || '');
    const receiptOutput = resolve(receiptValue || '');
    const repoRoot = await realpath(resolve(repoValue));
    const release = await readRelease(artifactDir, target, sha);
    const oneClickApiKey = target === 'public-testnet' ? null : validateOneClickApiKey(oneClickApiKeyValue, true);
    const publicMode = target === 'public-testnet' ? publicTestnetMode(release.config) : null;
    // The public-testnet web Worker has no mail bindings: it gets no forms secret and shows no form.
    const shownForms = target === 'public-testnet' ? [] : FORMS.filter(({ siteKey }) => release.config.web?.[siteKey]);
    const formsTurnstileSecret = target === 'public-testnet' ? null : validateFormsTurnstileSecret(
        formsTurnstileSecretValue,
        FORMS.map(({ siteKey }) => release.config.web?.[siteKey]).filter(Boolean),
    );
    if (shownForms.length && !formsTurnstileSecret) fail('forms_turnstile_secret_missing');
    const sponsorCanary = release.config.bridge.LIVEPEER_SPONSORED_UPLOADS_ENABLED === 'true';
    const previewSecrets = target !== 'production' ? {
        LIVEPEER_API_KEY: validatePreviewSecret(livepeerApiKeyValue, 'livepeer_api_key'),
        LIVEPEER_WEBHOOK_SECRET: validatePreviewSecret(
            livepeerWebhookSecretValue,
            'livepeer_webhook_secret',
        ),
        LIVEPEER_JWT_PRIVATE_KEY: validatePreviewSecret(
            livepeerJwtPrivateKeyValue,
            'livepeer_jwt_private_key',
        ),
        LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN: validatePreviewSecret(
            paidMediaOperatorTokenValue,
            'paid_media_operator_token',
            /^.{32,4096}$/u,
        ),
        NEAR_OPERATOR_PRIVATE_KEY: validatePreviewSecret(
            nearOperatorPrivateKeyValue,
            'near_operator_private_key',
            /^ed25519:[1-9A-HJ-NP-Za-km-z]{80,100}$/,
        ),
        ...((sponsorCanary || publicMode === 'drain') ? {
            CREATOR_FEE_QUOTE_PRIVATE_KEY: validatePreviewSecret(
                creatorFeeQuotePrivateKeyValue,
                'creator_fee_quote_private_key',
                /^(?=.{64,}$)[A-Za-z0-9+/]+={0,2}$/,
            ),
            NEAR_SPONSOR_RELAYER_PRIVATE_KEY: validatePreviewSecret(
                nearSponsorRelayerPrivateKeyValue,
                'near_sponsor_relayer_private_key',
                /^ed25519:[1-9A-HJ-NP-Za-km-z]{80,100}$/,
            ),
        } : {}),
    } : {};

    const tempRoot = await mkdtemp(join(tmpdir(), 'youtick-cloudflare-release-'));
    try {
        const bridgeSecretsFile = join(tempRoot, 'bridge-secrets.json');
        await writeFile(
            bridgeSecretsFile,
            canonicalJson({
                NEAR_RPC_URL: nearRpcUrl,
                ...(oneClickApiKey ? { ONECLICK_API_KEY: oneClickApiKey } : {}),
                ...previewSecrets,
            }),
            { flag: 'wx', mode: 0o600 },
        );
        if (((await stat(bridgeSecretsFile)).mode & 0o777) !== 0o600) {
            fail('near_rpc_secrets_file_mode_invalid');
        }
        // One widget protects the three forms, so the same secret goes in under each route's name.
        const webSecretsFile = formsTurnstileSecret ? join(tempRoot, 'web-secrets.json') : null;
        if (webSecretsFile) {
            await writeFile(
                webSecretsFile,
                canonicalJson(Object.fromEntries(FORMS.map(({ prefix }) => [`${prefix}_TURNSTILE_SECRET`, formsTurnstileSecret]))),
                { flag: 'wx', mode: 0o600 },
            );
            if (((await stat(webSecretsFile)).mode & 0o777) !== 0o600) fail('forms_secrets_file_mode_invalid');
        }
        const extracted = {
            web: join(tempRoot, 'web'),
            bridge: join(tempRoot, 'bridge'),
            readModel: join(tempRoot, 'read-model'),
        };
        await extractArchive(release.webArchive, extracted.web);
        await extractArchive(release.bridgeArchive, extracted.bridge);
        await extractArchive(release.readModelArchive, extracted.readModel);
        await validateWebWrangler(join(extracted.web, 'wrangler.jsonc'), extracted.web, target);
        await validateBridgeWrangler(join(extracted.bridge, 'wrangler.toml'), extracted.bridge);
        await validateReadModelWrangler(
            join(extracted.readModel, 'wrangler.toml'),
            extracted.readModel,
        );
        const sanitized = await writeSanitizedConfigs(extracted, target, release.config);
        if (!/^[a-f0-9]{32}$/.test(cloudflareZoneId || '')) fail('cloudflare_zone_id_invalid');
        const api = createCloudflareApi(cloudflareFetch, cloudflareAccountId, cloudflareApiToken);
        if (publicMode === 'acceptance') await requirePublicQueue(api, cloudflareAccountId, release.config);
        const beforeDomains = await inspectDomainBindings(
            api,
            cloudflareAccountId,
            cloudflareZoneId,
            target,
            'before',
        );
        if (publicMode && publicMode !== 'closed' && Object.values(beforeDomains.states).some((state) => state !== 'attached')) fail('public_testnet_closed_bootstrap_required');
        await verifyClassicRoutes(
            api, [cloudflareZoneId], target, target === 'production' ? beforeDomains.rootHosts : [],
        );
        const accountSubdomain = await accountWorkersDevSubdomain(api, cloudflareAccountId);

        const defaultWrangler = join(repoRoot, 'apps', 'web', 'node_modules', '.bin', 'wrangler');
        const binaries = wranglerPaths || {
            web: defaultWrangler,
            bridge: defaultWrangler,
            readModel: defaultWrangler,
        };
        const runByComponent = {
            web: await makeWranglerRunner(binaries.web, tempRoot, { echo: echoWrangler, label: 'web' }),
            bridge: await makeWranglerRunner(binaries.bridge, tempRoot, { echo: echoWrangler, label: 'bridge' }),
            ...(['preview', 'public-testnet'].includes(target) ? {
                readModel: await makeWranglerRunner(
                    binaries.readModel ?? binaries.bridge,
                    tempRoot,
                    { echo: echoWrangler, label: 'read-model' },
                ),
            } : {}),
        };
        const argsByComponent = {
            web: componentArgs(
                'web', target, extracted.web, release.config, sanitized, bridgeSecretsFile, webSecretsFile,
            ),
            bridge: componentArgs(
                'bridge', target, extracted.bridge, release.config, sanitized, bridgeSecretsFile,
            ),
            ...(['preview', 'public-testnet'].includes(target) ? {
                readModel: componentArgs(
                    'readModel', target, extracted.readModel, release.config, sanitized, bridgeSecretsFile,
                ),
            } : {}),
        };
        const prepared = {
            web: await prepareComponent({
                component: 'web', target, sha, run: runByComponent.web, args: argsByComponent.web,
                bootstrapAllowed: beforeDomains.states.web === 'missing',
            }),
            bridge: await prepareComponent({
                component: 'bridge', target, sha, run: runByComponent.bridge, args: argsByComponent.bridge,
                bootstrapAllowed: beforeDomains.states.bridge === 'missing',
            }),
            ...(['preview', 'public-testnet'].includes(target) ? {
                readModel: await prepareComponent({
                    component: 'readModel', target, sha,
                    run: runByComponent.readModel,
                    args: argsByComponent.readModel,
                    bootstrapAllowed: true,
                }),
            } : {}),
        };
        const workersDev = await workersDevUrls(
            api,
            cloudflareAccountId,
            accountSubdomain,
            target,
            prepared,
            beforeDomains.states.bridge === 'missing',
        );

        const candidateWebUrl = webPreviewUrl(
            prepared.web.previewUrl,
            TARGETS[target].web.worker,
            accountSubdomain,
            prepared.web.candidate,
        );
        const candidateBridgeUrl = beforeDomains.states.bridge === 'missing'
            ? workersDev.bridge
            : `https://${TARGETS[target].bridge.domain}`;

        let promotionStarted = false;
        let rollbackPerformed = false;
        let attachedRootHosts = [];
        const createdDomains = [];
        const attemptedDomains = new Set();
        try {
            if (prepared.readModel) {
                await deployTraffic(
                    runByComponent.readModel,
                    argsByComponent.readModel,
                    [
                        { version: prepared.readModel.previous, percentage: 100 },
                        { version: prepared.readModel.candidate, percentage: 0 },
                    ],
                    `YouTick ${target} read model candidate ${sha}`,
                );
            }
            await deployTraffic(
                runByComponent.bridge,
                argsByComponent.bridge,
                [
                    { version: prepared.bridge.previous, percentage: 100 },
                    { version: prepared.bridge.candidate, percentage: 0 },
                ],
                `YouTick ${target} candidate ${sha}`,
            );

            // Closing must still apply when the old backend is unhealthy; never reopen on failed verification.
            if (!publicMode || publicMode === 'acceptance') {
                await smokeFn(smokeInput(target, candidateWebUrl, {
                    bridgeUrl: candidateBridgeUrl,
                    expectedBridgeVersion: prepared.bridge.previous,
                    expectedBridgeEnabled: null,
                    ...(publicMode ? { publicTestnetMode: 'observe',
                        ...(beforeDomains.states.readModel === 'attached' ? { expectedReadModel: {
                            url: `https://${PUBLIC_TESTNET_READ_MODEL.domain}`, versionId: prepared.readModel.previous,
                            contractId: release.config.bridge.MARKET_CONTRACT_ID, startBlockHeight: release.config.bridge.READ_MODEL_START_BLOCK_HEIGHT, enabled: null,
                        } } : {}),
                    } : {}),
                    expectedSponsoredUploadReady: null,
                    bridgeBootstrap: prepared.bridge.bootstrap,
                    includePlaybackV2: false,
                    includeProviderAssetDelete: false,
                }));
                await smokeFn(smokeInput(target, candidateWebUrl, {
                    bridgeUrl: candidateBridgeUrl,
                    overrideWorker: TARGETS[target].bridge.worker,
                    overrideVersion: prepared.bridge.candidate,
                    expectedBridgeVersion: prepared.bridge.candidate,
                    expectedBridgeEnabled: release.config.bridge.LIVEPEER_BRIDGE_ENABLED === 'true',
                    expectedUploadReady:
                        release.config.bridge.LIVEPEER_NEW_UPLOADS_ENABLED === 'true',
                    expectedPlaybackReady:
                        release.config.bridge.LIVEPEER_PLAYBACK_V2_ENABLED === 'true',
                    expectedSponsoredUploadReady:
                        release.config.bridge.LIVEPEER_SPONSORED_UPLOADS_ENABLED === 'true',
                    expectedPublicBetaRateLimitReady:
                        (target === 'public-testnet' || release.config.bridge.LIVEPEER_NEW_UPLOADS_ENABLED === 'true'
                        && release.config.bridge.LIVEPEER_PLAYBACK_V2_ENABLED === 'true'
                        && release.config.bridge.LIVEPEER_SPONSORED_UPLOADS_ENABLED === 'true'),
                    ...(publicMode ? { publicTestnetMode: publicMode } : {}),
                }));
            }

            promotionStarted = true;
            if (prepared.readModel) {
                await deployTraffic(
                    runByComponent.readModel,
                    argsByComponent.readModel,
                    [{ version: prepared.readModel.candidate, percentage: 100 }],
                    `YouTick ${target} read model ${sha}`,
                );
            }
            await deployTraffic(
                runByComponent.bridge,
                argsByComponent.bridge,
                [{ version: prepared.bridge.candidate, percentage: 100 }],
                `YouTick ${target} ${sha}`,
            );
            await deployTraffic(
                runByComponent.web,
                argsByComponent.web,
                [{ version: prepared.web.candidate, percentage: 100 }],
                `YouTick ${target} ${sha}`,
            );
            await attachDomains(
                api,
                cloudflareAccountId,
                cloudflareZoneId,
                target,
                beforeDomains.states,
                attemptedDomains,
                createdDomains,
            );
            const afterDomains = await inspectDomainBindings(
                api,
                cloudflareAccountId,
                cloudflareZoneId,
                target,
                'after',
            );
            if (target === 'production') attachedRootHosts = afterDomains.rootHosts;
            await verifyClassicRoutes(api, [cloudflareZoneId], target, attachedRootHosts);
            await requireTraffic(
                runByComponent.bridge,
                argsByComponent.bridge,
                [{ version: prepared.bridge.candidate, percentage: 100 }],
                'bridge_promoted',
            );
            await requireTraffic(
                runByComponent.web,
                argsByComponent.web,
                [{ version: prepared.web.candidate, percentage: 100 }],
                'web_promoted',
            );
            if (prepared.readModel) {
                await requireTraffic(
                    runByComponent.readModel,
                    argsByComponent.readModel,
                    [{ version: prepared.readModel.candidate, percentage: 100 }],
                    'read_model_promoted',
                );
            }
            if (publicMode === 'acceptance') await requirePublicQueue(api, cloudflareAccountId, release.config);
            await runPostPromotionSmoke(
                smokeFn,
                smokeInput(target, `https://${TARGETS[target].web.domain}`, {
                    expectedBridgeVersion: prepared.bridge.candidate,
                    expectedBridgeEnabled: release.config.bridge.LIVEPEER_BRIDGE_ENABLED === 'true',
                    expectedUploadReady:
                        release.config.bridge.LIVEPEER_NEW_UPLOADS_ENABLED === 'true',
                    expectedPlaybackReady:
                        release.config.bridge.LIVEPEER_PLAYBACK_V2_ENABLED === 'true',
                    expectedSponsoredUploadReady:
                        release.config.bridge.LIVEPEER_SPONSORED_UPLOADS_ENABLED === 'true',
                    expectedPublicBetaRateLimitReady:
                        target === 'public-testnet' || release.config.bridge.LIVEPEER_NEW_UPLOADS_ENABLED === 'true'
                        && release.config.bridge.LIVEPEER_PLAYBACK_V2_ENABLED === 'true'
                        && release.config.bridge.LIVEPEER_SPONSORED_UPLOADS_ENABLED === 'true',
                    ...(publicMode ? { publicTestnetMode: publicMode, expectedReadModel: {
                        url: `https://${PUBLIC_TESTNET_READ_MODEL.domain}`, versionId: prepared.readModel.candidate,
                        contractId: release.config.bridge.MARKET_CONTRACT_ID,
                        startBlockHeight: release.config.bridge.READ_MODEL_START_BLOCK_HEIGHT, enabled: publicMode !== 'closed',
                        ingestionEnabled: publicReadModelIngestionEnabled(release.config),
                    } } : {}),
                }),
                sleepFn,
                createdDomains,
            );
            if (attachedRootHosts.length) {
                await runPostPromotionSmoke(
                    rootSmokeFn,
                    { origins: attachedRootHosts.map((host) => `https://${host}`) },
                    sleepFn,
                    [],
                );
            }
            if (shownForms.length) {
                await runPostPromotionSmoke(
                    formsSmokeFn,
                    { origin: `https://${TARGETS[target].web.domain}`, paths: shownForms.map(({ path }) => path) },
                    sleepFn,
                    [],
                );
            }
            rollbackPerformed = target === 'production' && rollbackTest === 'true'
                ? await runProductionRollbackTest({
                    runByComponent, argsByComponent, prepared, smokeFn, target,
                })
                : false;
        } catch (error) {
            const recoveryErrors = [];
            try {
                await reconcileCreatedDomains(
                    api,
                    cloudflareAccountId,
                    cloudflareZoneId,
                    target,
                    beforeDomains.states,
                    attemptedDomains,
                    createdDomains,
                );
            } catch (reconcileError) {
                recoveryErrors.push(reconcileError);
            }
            if (createdDomains.length) {
                try {
                    await detachCreatedDomains(api, cloudflareAccountId, createdDomains);
                } catch (cleanupError) {
                    recoveryErrors.push(cleanupError);
                }
            }
            if (promotionStarted && (!publicMode || publicMode === 'acceptance')) {
                try {
                    await restorePrevious(runByComponent, argsByComponent, prepared, sha);
                } catch (rollbackError) {
                    recoveryErrors.push(rollbackError);
                }
            }
            if (recoveryErrors.length) {
                throw new AggregateError([error, ...recoveryErrors], 'cloudflare_release_and_rollback_failed');
            }
            throw error;
        }

        const receipt = {
            schemaVersion: 1,
            sha,
            environment: target,
            ...(publicMode ? { mode: publicMode } : {}),
            manifestSha256: release.manifestHash,
            web: {
                worker: TARGETS[target].web.worker,
                domain: TARGETS[target].web.domain,
                previousVersionId: prepared.web.previous,
                versionId: prepared.web.candidate,
                bootstrap: prepared.web.bootstrap,
            },
            bridge: {
                worker: TARGETS[target].bridge.worker,
                domain: TARGETS[target].bridge.domain,
                previousVersionId: prepared.bridge.previous,
                versionId: prepared.bridge.candidate,
                bootstrap: prepared.bridge.bootstrap,
            },
            ...(prepared.readModel ? {
                readModel: {
                    worker: argsByComponent.readModel.expected.worker,
                    ...(publicMode ? { domain: PUBLIC_TESTNET_READ_MODEL.domain,
                        contractId: release.config.bridge.MARKET_CONTRACT_ID,
                        startBlockHeight: release.config.bridge.READ_MODEL_START_BLOCK_HEIGHT } : {}),
                    previousVersionId: prepared.readModel.previous,
                    versionId: prepared.readModel.candidate,
                    bootstrap: prepared.readModel.bootstrap,
                },
            } : {}),
            rollbackTest: {
                requested: target === 'production' && rollbackTest === 'true',
                performed: rollbackPerformed,
            },
            ...(target === 'production' ? { rootHosts: { attached: attachedRootHosts } } : {}),
            ...(target === 'public-testnet' ? {} : {
                forms: { secret: Boolean(formsTurnstileSecret), ready: shownForms.map(({ path }) => path) },
            }),
        };
        await mkdir(dirname(receiptOutput), { recursive: true });
        const temporaryReceipt = `${receiptOutput}.tmp-${process.pid}`;
        await writeFile(temporaryReceipt, canonicalJson(receipt), { flag: 'wx', mode: 0o600 });
        await rename(temporaryReceipt, receiptOutput);
        return receipt;
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
}

async function main(args = process.argv.slice(2)) {
    if (args.length === 2 && args[0] === 'write-bridge-wrangler') {
        await writeBridgeArtifactWrangler(args[1]);
        return;
    }
    if (args.length === 2 && args[0] === 'write-read-model-wrangler') {
        await writeReadModelArtifactWrangler(args[1]);
        return;
    }
    if (args.length !== 5 || args[0] !== 'deploy') {
        throw new Error('usage: cloudflare-release.mjs <write-bridge-wrangler <output>|write-read-model-wrangler <output>|deploy <preview|production|public-testnet> <sha> <artifact-dir> <receipt-output>>');
    }
    await deployRelease({
        target: args[1],
        sha: args[2],
        artifactDir: args[3],
        receiptOutput: args[4],
    });
}

if (import.meta.main) {
    main().catch((error) => {
        if (error instanceof AggregateError) {
            process.stderr.write(`${error.message}\n${error.errors.map((entry) => entry.message).join('\n')}\n`);
        } else {
            process.stderr.write(`${error instanceof Error ? error.message : 'cloudflare_release_failed'}\n`);
        }
        process.exitCode = 1;
    });
}
