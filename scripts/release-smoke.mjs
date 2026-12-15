import { publicTestnetFlags } from './release-metadata.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const REQUEST_TIMEOUT_MS = 30_000;
const VERSION_RE = /^[A-Za-z0-9-]+$/;
const VERSION_IDENTITY_RETRY_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000];
const BOOTSTRAP_HEALTH_RETRY_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
const BOOTSTRAP_PROPAGATION_STATUSES = new Set([404, 523]);
const STABLE_HEADERS = [
    'cache-control',
    'content-security-policy',
    'content-type',
    'location',
    'server',
    'x-proxy',
    'x-web4-origin',
];
const DISABLED_BRIDGE_MUTATIONS = [
    { path: '/v1/livepeer-webhooks', cors: false },
    { path: '/v1/operations/admission-reopen', cors: false },
    { path: '/v1/operations/provider-assets/delete', cors: false },
    { path: '/v1/upload-intents', cors: true },
    { path: '/v1/playback-tokens', cors: true },
    { path: '/v2/playback-tokens', cors: true },
    { path: '/v1/creator-fee-quotes/near', cors: true },
    { path: '/v1/sponsored-upload-quotes', cors: true },
    { path: '/v1/sponsored-upload-relays', cors: true },
];

// Root hosts (youtick.net, www.youtick.net) serve only the public set of apps/web/lib/public-routes.ts.
// ROOT_PUBLIC_PAGES mirrors PUBLIC_ROOT_SITEMAP_PATHS there; release-smoke.test.mjs keeps the two equal.
export const ROOT_PUBLIC_PAGES = Object.freeze([
    '/', '/tr', '/apply', '/tr/apply', '/notify', '/tr/notify',
    '/privacy', '/terms', '/refund-policy', '/report', '/tr/report', '/faq', '/tr/faq',
]);
export const ROOT_GATED_PATHS = Object.freeze([
    '/discover', '/watch', '/upload', '/profile', '/studio', '/tickets', '/invite',
]);
// Marks of the pre-#76 root deployment: its proxy headers and the claims and tag its landing carried.
const ROOT_LEGACY_HEADERS = ['x-proxy', 'x-web4-origin'];
const ROOT_LEGACY_CONTENT = /lighthouse|ipfs|googletagmanager/i;
const CSP_NONCE_RE = /'nonce-[A-Za-z0-9+/_=-]+'/;
const ROOT_STABLE_PATH = '/robots.txt';
// next/font names a face's classes `__className_<hash>` and `__variable_<hash>` after a sha1 of the font
// CSS it downloaded (next/dist/build/webpack/loaders/next-font-loader/index.js). The server and client
// compilations each run the loader, so the HTML and the CSS can name one face differently, as the CI build
// of Deploy Preview run 46243684866 (2026-11-29) did for Geist Mono on the Turkish landing.
const NEXT_FONT_CLASS = String.raw`__(?:className|variable)_[0-9a-f]+(?![\w-])`;
const NEXT_FONT_CLASS_RE = new RegExp(String.raw`(?<![\w-])${NEXT_FONT_CLASS}`, 'g');
const CSS_FONT_RULE_RE = new RegExp(String.raw`\.(${NEXT_FONT_CLASS})`, 'g');
const HTML_ENTITIES = Object.freeze({
    '&amp;': '&', '&quot;': '"', '&#x27;': "'", '&#39;': "'", '&lt;': '<', '&gt;': '>',
});

export function canonicalJson(value) {
    const sort = (entry) => {
        if (Array.isArray(entry)) return entry.map(sort);
        if (!entry || typeof entry !== 'object') return entry;
        return Object.fromEntries(Object.keys(entry).sort().map((key) => [key, sort(entry[key])]));
    };
    return `${JSON.stringify(sort(value), null, 2)}\n`;
}

function httpUrl(value, label, originOnly = false) {
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error(`release_smoke_${label}_invalid`);
    }
    if (!['http:', 'https:'].includes(url.protocol)
        || url.username
        || url.password
        || (originOnly && (url.pathname !== '/' || url.search || url.hash))) {
        throw new Error(`release_smoke_${label}_invalid`);
    }
    return originOnly ? url.origin : url.toString();
}

function overrideHeaders(worker, version) {
    if (!worker && !version) return {};
    if (!/^[A-Za-z0-9_-]+$/.test(worker || '') || !VERSION_RE.test(version || '')) {
        throw new Error('release_smoke_version_override_invalid');
    }
    return { 'Cloudflare-Workers-Version-Overrides': `${worker}="${version}"` };
}

export function browserOverrideHeaders(requestUrl, webUrl, headers) {
    try {
        return new URL(requestUrl).origin === webUrl ? headers : {};
    } catch {
        return {};
    }
}

async function fetchBody(url, init, fetchImpl) {
    const response = await fetchImpl(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...init,
    });
    return { response, body: new Uint8Array(await response.arrayBuffer()) };
}

export async function fingerprintUrl(value, { fetchImpl = fetch } = {}) {
    const url = httpUrl(value, 'fingerprint_url');
    const { response, body } = await fetchBody(url, {}, fetchImpl);
    const headers = Object.fromEntries(STABLE_HEADERS.map((name) => [name, response.headers.get(name)]));
    const fingerprint = {
        status: response.status,
        final_url: response.url || url,
        body_sha256: createHash('sha256').update(body).digest('hex'),
        headers,
    };
    const csp = headers['content-security-policy'];
    if (!csp || !CSP_NONCE_RE.test(csp)) return fingerprint;
    // A page with a per-request nonce (the youtick web) never hashes the same twice. Its origin is
    // fingerprinted by the robots.txt it serves for this host and by the policy with the nonce masked.
    const stable = await fetchBody(new URL(ROOT_STABLE_PATH, fingerprint.final_url), {}, fetchImpl);
    return {
        ...fingerprint,
        body_sha256: createHash('sha256').update(stable.body).digest('hex'),
        body_source: { path: ROOT_STABLE_PATH, status: stable.response.status },
        headers: { ...headers, 'content-security-policy': csp.replace(new RegExp(CSP_NONCE_RE, 'g'), "'nonce-*'") },
    };
}

function validFingerprint(value) {
    return value
        && typeof value === 'object'
        && Number.isInteger(value.status)
        && typeof value.final_url === 'string'
        && /^[0-9a-f]{64}$/.test(value.body_sha256 || '')
        && value.headers
        && STABLE_HEADERS.every((name) => value.headers[name] === null
            || typeof value.headers[name] === 'string');
}

export function compareFingerprints(before, after) {
    if (!validFingerprint(before) || !validFingerprint(after)) {
        throw new Error('release_smoke_fingerprint_invalid');
    }
    if (canonicalJson(before) !== canonicalJson(after)) {
        throw new Error(`release_smoke_fingerprints_differ\n${canonicalJson({ before, after })}`);
    }
    return { equal: true };
}

function text(body) {
    return new TextDecoder().decode(body);
}

function parseJson(body, label) {
    try {
        const value = JSON.parse(text(body));
        if (!value || typeof value !== 'object') throw new Error();
        return value;
    } catch {
        throw new Error(`release_smoke_${label}_json_invalid`);
    }
}

function expectStatus(response, expected, label) {
    if (response.status !== expected) {
        throw new Error(`release_smoke_${label}_status_${response.status}`);
    }
}

function expectJson(response, body, label) {
    if (!(response.headers.get('content-type') || '').toLowerCase().includes('application/json')) {
        throw new Error(`release_smoke_${label}_content_type_invalid`);
    }
    return parseJson(body, label);
}

async function request(baseUrl, path, init, headers, fetchImpl) {
    const merged = new Headers(init.headers);
    for (const [name, value] of Object.entries(headers)) merged.set(name, value);
    return fetchBody(new URL(path, `${baseUrl}/`), { ...init, headers: merged }, fetchImpl);
}

/** The next/font classes a page carries, in its markup or its RSC payload, sorted and once each. */
export function nextFontClasses(html) {
    return [...new Set(html.match(NEXT_FONT_CLASS_RE) ?? [])].sort();
}

function tagAttributes(source) {
    const attributes = {};
    for (const [, name, double, single, bare] of source.matchAll(
        /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
    )) {
        attributes[name.toLowerCase()] = (double ?? single ?? bare ?? '')
            .replace(/&(?:amp|quot|#x27|#39|lt|gt);/g, (entity) => HTML_ENTITIES[entity]);
    }
    return attributes;
}

/** The hrefs of the stylesheets a page links (`rel="stylesheet"` or a style preload), once each. */
export function linkedStylesheets(html) {
    const hrefs = [];
    for (const [, source] of html.matchAll(/<link\b([^>]*)>/gi)) {
        const { rel = '', as = '', href } = tagAttributes(source);
        const rels = rel.toLowerCase().split(/\s+/);
        const style = rels.includes('stylesheet') || (rels.includes('preload') && as.toLowerCase() === 'style');
        if (style && href && !hrefs.includes(href)) hrefs.push(href);
    }
    return hrefs;
}

/** The next/font classes of a page that neither its inline styles nor the given stylesheets define. */
export function undefinedFontClasses(html, stylesheets) {
    const inline = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((match) => match[1]);
    const defined = new Set([...inline, ...stylesheets].flatMap((css) => [
        ...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(CSS_FONT_RULE_RE),
    ].map((match) => match[1])));
    return nextFontClasses(html).filter((name) => !defined.has(name));
}

/**
 * Fails when a page carries a next/font class that the CSS it is served with does not define. Each
 * stylesheet is read once; the version override goes to the web origin only, as in the browser run.
 * Returns the number of next/font classes found on each page.
 */
async function verifyFontClasses(pages, { webUrl, headers, fetchImpl }) {
    const sheets = new Map();
    const counts = {};
    for (const { path, url, html } of pages) {
        const classes = nextFontClasses(html);
        counts[path] = classes.length;
        if (!classes.length) continue;
        const css = [];
        for (const href of linkedStylesheets(html)) {
            let sheetUrl = null;
            try {
                sheetUrl = new URL(href, url);
            } catch {
                // Reported below.
            }
            if (!sheetUrl || !['http:', 'https:'].includes(sheetUrl.protocol)) {
                throw new Error(`release_smoke_font_css_url_invalid path=${path}`);
            }
            if (!sheets.has(sheetUrl.href)) {
                sheets.set(sheetUrl.href, await request(
                    webUrl, sheetUrl.href, {}, browserOverrideHeaders(sheetUrl.href, webUrl, headers), fetchImpl,
                ));
            }
            const sheet = sheets.get(sheetUrl.href);
            if (sheet.response.status !== 200) {
                throw new Error(`release_smoke_font_css_status_${sheet.response.status} path=${path} href=${sheetUrl.href}`);
            }
            css.push(text(sheet.body));
        }
        const missing = undefinedFontClasses(html, css);
        if (missing.length) {
            throw new Error(`release_smoke_font_class_undefined path=${path} classes=${missing.join(',')}`);
        }
    }
    return counts;
}

async function bridgeHealth(
    bridgeUrl, headers, expectedVersion, expectedBridgeEnabled, expectedUploadReady,
    expectedPlaybackReady, expectedSponsoredUploadReady, expectedPublicBetaRateLimitReady,
    bridgeBootstrap, fetchImpl, sleepFn, publicMode,
) {
    const delays = bridgeBootstrap
        ? BOOTSTRAP_HEALTH_RETRY_DELAYS_MS
        : expectedVersion ? VERSION_IDENTITY_RETRY_DELAYS_MS : [0];
    const packet = publicMode && publicMode !== 'observe' ? publicTestnetFlags(publicMode) : null;
    let observedVersion;
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
        const delay = delays[attempt];
        if (delay) await sleepFn(delay);
        const health = await request(bridgeUrl, '/__health', {}, headers, fetchImpl);
        if (health.response.status !== 200) {
            if (bridgeBootstrap
                && BOOTSTRAP_PROPAGATION_STATUSES.has(health.response.status)
                && attempt < delays.length - 1) {
                continue;
            }
            expectStatus(health.response, 200, 'bridge_health');
        }
        const healthJson = expectJson(health.response, health.body, 'bridge_health');
        if (!VERSION_RE.test(healthJson.versionId || '')) {
            throw new Error('release_smoke_bridge_version_invalid');
        }
        observedVersion = healthJson.versionId;
        // A stale deployment must not be checked against the target deployment's policy.
        if (expectedVersion && observedVersion !== expectedVersion) continue;
        const sponsoredUploadsReady = healthJson.sponsoredUploadQuoteReady === true
            && healthJson.sponsoredUploadRelayReady === true;
        const sponsoredUploadsClosed = healthJson.sponsoredUploadQuoteReady === false
            && healthJson.sponsoredUploadRelayReady === false;
        const sponsoredUploadsLegacyClosed = expectedSponsoredUploadReady === null
            && healthJson.sponsoredUploadQuoteReady === undefined
            && healthJson.sponsoredUploadRelayReady === undefined;
        const sponsoredUploadsMatch = expectedSponsoredUploadReady === true
            ? sponsoredUploadsReady
            : expectedSponsoredUploadReady === false
                ? sponsoredUploadsClosed
                : sponsoredUploadsReady || sponsoredUploadsClosed || sponsoredUploadsLegacyClosed;
        const operatorMutationMatch = packet ? healthJson.operatorMutationEnabled === (packet.LIVEPEER_OPERATOR_MUTATIONS_ENABLED === 'true')
            : publicMode === 'observe' ? typeof healthJson.operatorMutationEnabled === 'boolean'
            : expectedSponsoredUploadReady === true
            ? healthJson.operatorMutationEnabled === true
            : expectedSponsoredUploadReady === false
                ? healthJson.operatorMutationEnabled === false
                : healthJson.operatorMutationEnabled === undefined
                    || healthJson.operatorMutationEnabled === false
                    || (healthJson.operatorMutationEnabled === true && sponsoredUploadsReady);
        const publicBetaRateLimitMatch = expectedPublicBetaRateLimitReady === null
            || healthJson.publicBetaRateLimitReady === expectedPublicBetaRateLimitReady;
        const inferredUploadReady = healthJson.providerMutationEnabled === true
            && healthJson.newUploadReady === true;
        const inferredPlaybackReady = (healthJson.providerMutationEnabled === false
            || (publicMode === 'observe' && healthJson.providerMutationEnabled === true && healthJson.operatorMutationEnabled === true))
            && healthJson.newUploadReady === false
            && healthJson.playbackReady === true
            && healthJson.playbackV2Ready === true
            && healthJson.playbackShadowV2Ready === false;
        const inferredEnabled = healthJson.stage === 'ENABLED'
            && (inferredUploadReady || inferredPlaybackReady)
            && sponsoredUploadsMatch
            && operatorMutationMatch
            && publicBetaRateLimitMatch;
        const inferredDisabled = healthJson.stage === 'DISABLED'
            && healthJson.providerMutationEnabled === false
            && healthJson.newUploadReady === false
            && !sponsoredUploadsReady
            && sponsoredUploadsMatch
            && operatorMutationMatch
            && publicBetaRateLimitMatch;
        const explicitPolicyMatch = healthJson.stage === (expectedBridgeEnabled ? 'ENABLED' : 'DISABLED')
            && healthJson.providerMutationEnabled === (packet ? packet.LIVEPEER_PROVIDER_MUTATIONS_ENABLED === 'true' : expectedUploadReady)
            && healthJson.newUploadReady === expectedUploadReady
            && healthJson.playbackReady === expectedPlaybackReady
            && healthJson.playbackV2Ready === expectedPlaybackReady
            && healthJson.playbackShadowV2Ready === false
            && sponsoredUploadsMatch
            && operatorMutationMatch
            && (!packet || healthJson.webhookQueueReady === (packet.LIVEPEER_WEBHOOK_QUEUE_ENABLED === 'true'))
            && publicBetaRateLimitMatch;
        if (expectedBridgeEnabled === null
            ? !inferredEnabled && !inferredDisabled
            : !explicitPolicyMatch) {
            throw new Error(expectedBridgeEnabled === null
                ? 'release_smoke_bridge_policy_invalid'
                : expectedBridgeEnabled
                    ? 'release_smoke_bridge_not_enabled'
                    : 'release_smoke_bridge_not_disabled');
        }
        return healthJson;
    }
    throw new Error(
        `release_smoke_bridge_version_mismatch expected=${expectedVersion} observed=${observedVersion}`,
    );
}

async function runChromeSmoke({ webUrl, headers }) {
    const { chromium } = await import(new URL(
        '../apps/web/node_modules/@playwright/test/index.mjs',
        import.meta.url,
    ));
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
        const page = await browser.newPage();
        await page.route('**/*', async (route) => {
            const requestHeaders = route.request().headers();
            for (const [name, value] of Object.entries(
                browserOverrideHeaders(route.request().url(), webUrl, headers),
            )) requestHeaders[name.toLowerCase()] = value;
            await route.continue({ headers: requestHeaders });
        });
        let route = '/';
        const errors = [];
        page.on('console', (message) => {
            const value = message.text();
            if (message.type() === 'error'
                || /hydration (?:failed|error)|server rendered html.*(?:didn't|did not) match|text content does not match/i.test(value)) {
                errors.push(`${route}:console:${value.slice(0, 240)}`);
            }
        });
        page.on('pageerror', (error) => errors.push(`${route}:pageerror:${error.message.slice(0, 240)}`));
        for (route of ['/', '/tr']) {
            await page.goto(new URL(route, `${webUrl}/`).toString(), {
                waitUntil: 'networkidle',
                timeout: REQUEST_TIMEOUT_MS,
            });
        }
        if (errors.length) throw new Error(`release_smoke_browser_errors\n${errors.join('\n')}`);
        return { channel: 'chrome', routes: ['/', '/tr'] };
    } finally {
        await browser.close();
    }
}

export async function runReleaseSmoke({
    webUrl: webValue,
    bridgeUrl: bridgeValue,
    allowedOrigin: allowedValue,
    deniedOrigin: deniedValue,
    overrideWorker,
    overrideVersion,
    expectedBridgeVersion,
    expectedBridgeEnabled = false,
    expectedUploadReady = expectedBridgeEnabled === null ? null : expectedBridgeEnabled,
    expectedPlaybackReady = expectedBridgeEnabled === null ? null : false,
    expectedSponsoredUploadReady = expectedBridgeEnabled === null ? null : false,
    expectedPublicBetaRateLimitReady = null,
    publicTestnetMode: publicMode,
    expectedReadModel,
    previewV2 = false,
    bridgeBootstrap = false,
    includePlaybackV2 = true,
    includeProviderAssetDelete = true,
    fetchImpl = fetch,
    browserRunner = runChromeSmoke,
    sleepFn = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)),
}) {
    if (publicMode && !['closed', 'acceptance', 'drain', 'observe'].includes(publicMode)) throw new Error('release_smoke_public_mode_invalid');
    const webUrl = httpUrl(webValue, 'web_url', true);
    const bridgeUrl = httpUrl(bridgeValue, 'bridge_url', true);
    const allowedOrigin = httpUrl(allowedValue, 'allowed_origin', true);
    const deniedOrigin = httpUrl(deniedValue, 'denied_origin', true);
    if (allowedOrigin === deniedOrigin) throw new Error('release_smoke_origins_not_distinct');
    const headers = overrideHeaders(overrideWorker, overrideVersion);
    if (expectedBridgeVersion !== undefined && !VERSION_RE.test(expectedBridgeVersion)) {
        throw new Error('release_smoke_bridge_version_invalid');
    }
    if (overrideVersion && expectedBridgeVersion && overrideVersion !== expectedBridgeVersion) {
        throw new Error('release_smoke_bridge_version_expectation_conflict');
    }
    const expectedVersion = expectedBridgeVersion ?? overrideVersion;
    if (expectedBridgeEnabled !== null && typeof expectedBridgeEnabled !== 'boolean') {
        throw new Error('release_smoke_bridge_policy_invalid');
    }
    if ((expectedUploadReady !== null && typeof expectedUploadReady !== 'boolean')
        || (expectedPlaybackReady !== null && typeof expectedPlaybackReady !== 'boolean')
        || ((expectedUploadReady === null || expectedPlaybackReady === null)
            && expectedBridgeEnabled !== null)
        || (expectedUploadReady === true && expectedBridgeEnabled !== true)
        || (expectedPlaybackReady === true && expectedBridgeEnabled !== true)) {
        throw new Error('release_smoke_bridge_policy_invalid');
    }
    if ((expectedSponsoredUploadReady !== null
        && typeof expectedSponsoredUploadReady !== 'boolean')
        || (expectedSponsoredUploadReady === null && expectedBridgeEnabled !== null)
        || (expectedSponsoredUploadReady === true && expectedBridgeEnabled !== true)) {
        throw new Error('release_smoke_bridge_policy_invalid');
    }
    if (expectedPublicBetaRateLimitReady !== null
        && typeof expectedPublicBetaRateLimitReady !== 'boolean') {
        throw new Error('release_smoke_bridge_policy_invalid');
    }
    if (typeof bridgeBootstrap !== 'boolean' || (bridgeBootstrap && !expectedVersion)) {
        throw new Error('release_smoke_bridge_bootstrap_invalid');
    }

    const root = await request(webUrl, '/', {}, headers, fetchImpl);
    expectStatus(root.response, 200, 'web_root');
    const tr = await request(webUrl, '/tr', {}, headers, fetchImpl);
    expectStatus(tr.response, 200, 'web_tr');
    if (previewV2) {
        for (const route of ['studio', 'tickets', 'discover']) {
            const page = await request(webUrl, `/${route}`, {}, headers, fetchImpl);
            expectStatus(page.response, 200, `web_${route}`);
        }
    }
    const rpc = await request(webUrl, '/api/near-rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'release-smoke', method: 'status', params: [] }),
    }, headers, fetchImpl);
    expectStatus(rpc.response, 200, 'near_rpc');
    expectJson(rpc.response, rpc.body, 'near_rpc');
    const browser = await browserRunner({ webUrl, headers });
    // After the browser run: a stylesheet still propagating after promotion shows there first, as a 404
    // the post-promotion retry knows. A class the served CSS never defines fails here.
    const fontClasses = await verifyFontClasses([
        { path: '/', url: root.response.url || `${webUrl}/`, html: text(root.body) },
        { path: '/tr', url: tr.response.url || `${webUrl}/tr`, html: text(tr.body) },
    ], { webUrl, headers, fetchImpl });

    const healthJson = await bridgeHealth(
        bridgeUrl, headers, expectedVersion, expectedBridgeEnabled, expectedUploadReady,
        expectedPlaybackReady, expectedSponsoredUploadReady, expectedPublicBetaRateLimitReady,
        bridgeBootstrap, fetchImpl, sleepFn, publicMode,
    );

    if (expectedReadModel) {
        const origin = httpUrl(expectedReadModel.url, 'read_model_url', true);
        const result = await request(origin, '/__health', {}, {}, fetchImpl);
        expectStatus(result.response, 200, 'read_model_health');
        const health = expectJson(result.response, result.body, 'read_model_health');
        if (health.status !== 'ok' || health.versionId !== expectedReadModel.versionId
            || health.network !== 'testnet' || health.contractId !== expectedReadModel.contractId
            || health.startBlockHeight !== expectedReadModel.startBlockHeight
            || (expectedReadModel.enabled !== null
                && health.ingestionEnabled !== (expectedReadModel.ingestionEnabled ?? expectedReadModel.enabled))
            || health.backfillEnabled !== false
            || (expectedReadModel.enabled !== null && health.stage !== (expectedReadModel.enabled ? 'ENABLED' : 'DISABLED'))) throw new Error('release_smoke_read_model_mismatch');
    }

    const retired = healthJson.mediaRuntime === 'retired';
    const mutationStatuses = {};
    const mutationRetryDelays = overrideVersion
        && expectedBridgeEnabled === false
        && healthJson.versionId === overrideVersion
        ? VERSION_IDENTITY_RETRY_DELAYS_MS.slice(1)
        : [];
    let mutationRetry = 0;
    for (const mutation of healthJson.stage === 'ENABLED' ? [] : DISABLED_BRIDGE_MUTATIONS) {
        if (!includePlaybackV2 && mutation.path === '/v2/playback-tokens') continue;
        if (!includeProviderAssetDelete
            && mutation.path === '/v1/operations/provider-assets/delete') continue;
        let result;
        while (true) {
            result = await request(bridgeUrl, mutation.path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Origin: allowedOrigin },
                body: '{}',
            }, headers, fetchImpl);
            if (result.response.status === (retired ? 404 : 503)) break;
            if (result.response.status !== 403 || mutationRetry >= mutationRetryDelays.length) {
                throw new Error(
                    `release_smoke_bridge_mutation_status_${result.response.status} path=${mutation.path}`,
                );
            }
            await sleepFn(mutationRetryDelays[mutationRetry]);
            mutationRetry += 1;
        }
        const resultJson = expectJson(result.response, result.body, 'bridge_mutation');
        const corsOrigin = result.response.headers.get('access-control-allow-origin');
        if (resultJson.error !== (retired ? 'not_found' : 'control_plane_disabled')
            || corsOrigin !== (!retired && mutation.cors ? allowedOrigin : null)) {
            throw new Error('release_smoke_bridge_mutation_contract_invalid');
        }
        mutationStatuses[mutation.path] = result.response.status;
    }

    const preflightHeaders = {
        Origin: allowedOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type, X-Youtick-Signature',
    };
    const allowed = await request(bridgeUrl, '/v1/upload-intents', {
        method: 'OPTIONS', headers: preflightHeaders,
    }, headers, fetchImpl);
    expectStatus(allowed.response, retired ? 404 : 204, 'bridge_allowed_preflight');
    if (allowed.response.headers.get('access-control-allow-origin') !== (retired ? null : allowedOrigin)) {
        throw new Error('release_smoke_bridge_allowed_origin_invalid');
    }
    const denied = await request(bridgeUrl, '/v1/upload-intents', {
        method: 'OPTIONS', headers: { ...preflightHeaders, Origin: deniedOrigin },
    }, headers, fetchImpl);
    expectStatus(denied.response, retired ? 404 : 403, 'bridge_denied_preflight');
    if (denied.response.headers.has('access-control-allow-origin')) {
        throw new Error('release_smoke_bridge_denied_origin_reflected');
    }

    return {
        schema: 'youtick.release-smoke.v1',
        web: { root_status: 200, tr_status: 200, near_rpc_status: 200, browser, font_classes: fontClasses },
        bridge: {
            health_status: 200,
            stage: healthJson.stage,
            version_id: healthJson.versionId,
            mutation_statuses: mutationStatuses,
            allowed_preflight_status: allowed.response.status,
            denied_preflight_status: denied.response.status,
        },
    };
}

export async function runRootSmoke({
    origins,
    fetchImpl = fetch,
    browserRunner = runChromeSmoke,
} = {}) {
    if (!Array.isArray(origins) || !origins.length) throw new Error('release_smoke_root_origins_invalid');
    const results = [];
    for (const value of origins) {
        const origin = httpUrl(value, 'root_origin', true);
        const pages = [];
        const send = async (path, init = {}) => {
            const result = await request(origin, path, { redirect: 'manual', ...init }, {}, fetchImpl);
            if (ROOT_LEGACY_HEADERS.some((name) => result.response.headers.has(name))) {
                throw new Error(`release_smoke_root_legacy_proxy path=${path}`);
            }
            return result;
        };
        for (const path of ROOT_PUBLIC_PAGES) {
            const page = await send(path);
            if (page.response.status !== 200) {
                throw new Error(`release_smoke_root_public_status_${page.response.status} path=${path}`);
            }
            const html = text(page.body);
            const lang = path === '/tr' || path.startsWith('/tr/') ? 'tr' : 'en';
            if (!new RegExp(`<html[^>]*\\slang="${lang}"`).test(html)) {
                throw new Error(`release_smoke_root_lang_invalid path=${path}`);
            }
            if ((path === '/' || path === '/tr') && ROOT_LEGACY_CONTENT.test(html)) {
                throw new Error(`release_smoke_root_legacy_content path=${path}`);
            }
            pages.push({ path, url: new URL(path, `${origin}/`).href, html });
        }
        const robots = await send('/robots.txt');
        if (robots.response.status !== 200) {
            throw new Error(`release_smoke_root_public_status_${robots.response.status} path=/robots.txt`);
        }
        const gated = [
            ...ROOT_GATED_PATHS.map((path) => ({ path, init: {} })),
            {
                path: '/api/near-rpc',
                init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
            },
        ];
        for (const { path, init } of gated) {
            const { response } = await send(path, init);
            if (response.status !== 404
                || !(response.headers.get('x-robots-tag') || '').toLowerCase().includes('noindex')) {
                throw new Error(`release_smoke_root_gate_open path=${path} status=${response.status}`);
            }
        }
        const browser = await browserRunner({ webUrl: origin, headers: {} });
        const fontClasses = await verifyFontClasses(pages, { webUrl: origin, headers: {}, fetchImpl });
        results.push({
            origin,
            public_pages: ROOT_PUBLIC_PAGES.length,
            gated_paths: gated.length,
            browser,
            font_classes: fontClasses,
        });
    }
    return { schema: 'youtick.root-smoke.v1', origins: results };
}

/** The public form routes (apps/web/lib/public-routes.ts, PUBLIC_ROOT_API). */
export const FORM_ROUTES = Object.freeze(['/api/creator-applications', '/api/content-reports', '/api/opening-notices']);

/**
 * Readiness of the shown forms, without sending anything. A form route answers 503 until its mail
 * binding, sender and recipient addresses, rate limiter and Turnstile secret are all present; only then
 * does it look at the request, and it refuses one without an Origin header with 403 `invalid_request`.
 * That refusal comes before the rate limiter, the Turnstile check and the mail, so the probe leaves no
 * trace. It does not prove that the secret is the widget's or that mail is delivered.
 */
export async function runFormsSmoke({ origin: originValue, paths, fetchImpl = fetch } = {}) {
    const origin = httpUrl(originValue, 'forms_origin', true);
    if (!Array.isArray(paths) || !paths.length || paths.some((path) => !FORM_ROUTES.includes(path))
        || new Set(paths).size !== paths.length) {
        throw new Error('release_smoke_forms_paths_invalid');
    }
    for (const path of paths) {
        const probe = await request(origin, path, {
            method: 'POST',
            redirect: 'manual',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        }, {}, fetchImpl);
        if (probe.response.status === 503) throw new Error(`release_smoke_form_unavailable path=${path}`);
        if (probe.response.status !== 403) throw new Error(`release_smoke_form_status_${probe.response.status} path=${path}`);
        let refusal = null;
        try {
            refusal = JSON.parse(new TextDecoder().decode(probe.body));
        } catch {
            // Not the route's own answer.
        }
        if (refusal?.error !== 'invalid_request') throw new Error(`release_smoke_form_refusal_invalid path=${path}`);
    }
    return { schema: 'youtick.forms-smoke.v1', origin, ready: [...paths] };
}

async function main(args = process.argv.slice(2)) {
    const [command, ...values] = args;
    if (command === 'fingerprint' && values.length === 1) {
        process.stdout.write(canonicalJson(await fingerprintUrl(values[0])));
        return;
    }
    if (command === 'compare' && values.length === 2) {
        const [before, after] = await Promise.all(values.map(async (path) => JSON.parse(await readFile(path, 'utf8'))));
        process.stdout.write(canonicalJson(compareFingerprints(before, after)));
        return;
    }
    if (command === 'run' && [4, 6].includes(values.length)) {
        const [webUrl, bridgeUrl, allowedOrigin, deniedOrigin, overrideWorker, overrideVersion] = values;
        process.stdout.write(canonicalJson(await runReleaseSmoke({
            webUrl,
            bridgeUrl,
            allowedOrigin,
            deniedOrigin,
            overrideWorker,
            overrideVersion,
        })));
        return;
    }
    if (command === 'root' && values.length >= 1) {
        process.stdout.write(canonicalJson(await runRootSmoke({ origins: values })));
        return;
    }
    if (command === 'forms' && values.length >= 2) {
        const [origin, ...paths] = values;
        process.stdout.write(canonicalJson(await runFormsSmoke({ origin, paths })));
        return;
    }
    throw new Error('usage: release-smoke.mjs fingerprint <url> | compare <before.json> <after.json> | root <origin>... | forms <origin> <path>... | run <web-url> <bridge-url> <allowed-origin> <denied-origin> [override-worker override-version]');
}

if (import.meta.main) {
    main().catch((error) => {
        process.stderr.write(`${error instanceof Error ? error.message : 'release_smoke_failed'}\n`);
        process.exitCode = 1;
    });
}
