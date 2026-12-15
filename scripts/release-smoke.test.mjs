import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import {
    FORM_ROUTES,
    ROOT_GATED_PATHS,
    ROOT_PUBLIC_PAGES,
    browserOverrideHeaders,
    canonicalJson,
    compareFingerprints,
    fingerprintUrl,
    linkedStylesheets,
    nextFontClasses,
    runFormsSmoke,
    runReleaseSmoke,
    runRootSmoke,
    undefinedFontClasses,
} from './release-smoke.mjs';

async function serve(handler) {
    const server = createServer(handler);
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    return {
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((resolve) => {
            server.closeAllConnections?.();
            server.close(resolve);
        }),
    };
}

function json(response, status, body, headers = {}) {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
    response.end(JSON.stringify(body));
}

test('fingerprint follows redirects and retains only canonical stable evidence', async () => {
    const body = 'stable release body';
    const server = await serve((request, response) => {
        if (request.url === '/') {
            response.writeHead(302, { Location: '/final' });
            response.end();
            return;
        }
        response.writeHead(201, {
            'Cache-Control': 'public, max-age=60',
            'Content-Security-Policy': "default-src 'self'",
            'Content-Type': 'text/plain; charset=utf-8',
            Location: '/next',
            Server: 'fixture',
            'X-Proxy': 'web4',
            'X-Web4-Origin': 'fixture.near',
            'X-Unstable': 'ignored',
        });
        response.end(body);
    });
    try {
        const fingerprint = await fingerprintUrl(`${server.origin}/`);
        assert.deepEqual(fingerprint, {
            status: 201,
            final_url: `${server.origin}/final`,
            body_sha256: createHash('sha256').update(body).digest('hex'),
            headers: {
                'cache-control': 'public, max-age=60',
                'content-security-policy': "default-src 'self'",
                'content-type': 'text/plain; charset=utf-8',
                location: '/next',
                server: 'fixture',
                'x-proxy': 'web4',
                'x-web4-origin': 'fixture.near',
            },
        });
        assert.equal(canonicalJson(fingerprint), `${JSON.stringify({
            body_sha256: fingerprint.body_sha256,
            final_url: fingerprint.final_url,
            headers: fingerprint.headers,
            status: 201,
        }, null, 2)}\n`);
    } finally {
        await server.close();
    }
});

test('fingerprint comparison is key-order independent and rejects drift', () => {
    const base = {
        status: 200,
        final_url: 'https://youtick.net/',
        body_sha256: 'a'.repeat(64),
        headers: Object.fromEntries([
            ...['server', 'x-web4-origin', 'x-proxy', 'location'].map((name) => [name, null]),
            ['content-type', 'text/html'],
            ['content-security-policy', null],
            ['cache-control', 'public'],
        ]),
    };
    assert.deepEqual(compareFingerprints(base, JSON.parse(canonicalJson(base))), { equal: true });
    assert.throws(
        () => compareFingerprints(base, { ...base, status: 201 }),
        /release_smoke_fingerprints_differ/,
    );
});

test('browser override header is limited to the exact Preview web origin', () => {
    const headers = { 'Cloudflare-Workers-Version-Overrides': 'bridge="candidate"' };
    assert.deepEqual(
        browserOverrideHeaders('https://preview.example/tr', 'https://preview.example', headers),
        headers,
    );
    for (const requestUrl of [
        'https://raw.githubusercontent.com/hot-dao/near-selector/manifest.json',
        'https://cdn.jsdelivr.net/gh/azbang/hot-connector/manifest.json',
        'https://preview.example.evil.test/',
        'data:text/plain,fixture',
        'not-a-url',
    ]) {
        assert.deepEqual(
            browserOverrideHeaders(requestUrl, 'https://preview.example', headers),
            {},
        );
    }
});

test('release smoke retries workers.dev propagation and proves disabled Bridge contracts', async () => {
    const override = 'bridge-worker="version-123"';
    const mutationCors = new Map([
        ['/v1/livepeer-webhooks', false],
        ['/v1/operations/admission-reopen', false],
        ['/v1/operations/provider-assets/delete', false],
        ['/v1/upload-intents', true],
        ['/v1/playback-tokens', true],
        ['/v2/playback-tokens', true],
        ['/v1/creator-fee-quotes/near', true],
        ['/v1/sponsored-upload-quotes', true],
        ['/v1/sponsored-upload-relays', true],
    ]);
    const seen = [];
    const web = await serve(async (request, response) => {
        seen.push(`web:${request.method}:${request.url}`);
        assert.equal(request.headers['cloudflare-workers-version-overrides'], override);
        if (request.method === 'POST' && request.url === '/api/near-rpc') {
            let body = '';
            for await (const chunk of request) body += chunk;
            assert.deepEqual(JSON.parse(body), {
                jsonrpc: '2.0', id: 'release-smoke', method: 'status', params: [],
            });
            json(response, 200, { jsonrpc: '2.0', result: { chain_id: 'testnet' } });
            return;
        }
        if (request.method === 'GET' && ['/', '/tr'].includes(request.url)) {
            response.writeHead(200, { 'Content-Type': 'text/html' });
            response.end('<!doctype html><main>ok</main>');
            return;
        }
        json(response, 404, { error: 'not_found' });
    });
    const allowedOrigin = 'https://preview.youtick.net';
    const deniedOrigin = 'https://denied.example';
    const delays = [];
    let healthRequests = 0;
    let admissionReopenRequests = 0;
    const bridge = await serve((request, response) => {
        seen.push(`bridge:${request.method}:${request.url}`);
        assert.equal(request.headers['cloudflare-workers-version-overrides'], override);
        if (request.method === 'GET' && request.url === '/__health') {
            healthRequests += 1;
            if (healthRequests === 1) {
                json(response, 404, { error: 'not_found' });
                return;
            }
            json(response, 200, {
                stage: 'DISABLED',
                providerMutationEnabled: false,
                newUploadReady: false,
                playbackReady: false,
                playbackV2Ready: false,
                playbackShadowV2Ready: false,
                operatorMutationEnabled: false,
                sponsoredUploadQuoteReady: false,
                sponsoredUploadRelayReady: false,
                versionId: 'version-123',
            });
            return;
        }
        if (request.method === 'POST' && mutationCors.has(request.url)) {
            assert.equal(request.headers.origin, allowedOrigin);
            if (request.url === '/v1/operations/admission-reopen'
                && admissionReopenRequests++ === 0) {
                json(response, 403, { error: 'forbidden' });
                return;
            }
            json(response, 503, { error: 'control_plane_disabled' }, mutationCors.get(request.url)
                ? { 'Access-Control-Allow-Origin': allowedOrigin }
                : {});
            return;
        }
        if (request.method === 'OPTIONS' && request.url === '/v1/upload-intents') {
            assert.equal(request.headers['access-control-request-method'], 'POST');
            if (request.headers.origin === allowedOrigin) {
                response.writeHead(204, { 'Access-Control-Allow-Origin': allowedOrigin });
                response.end();
                return;
            }
            assert.equal(request.headers.origin, deniedOrigin);
            json(response, 403, { error: 'origin_denied' });
            return;
        }
        json(response, 404, { error: 'not_found' });
    });
    let browserInput;
    try {
        const result = await runReleaseSmoke({
            webUrl: web.origin,
            bridgeUrl: bridge.origin,
            allowedOrigin,
            deniedOrigin,
            overrideWorker: 'bridge-worker',
            overrideVersion: 'version-123',
            bridgeBootstrap: true,
            browserRunner: async (input) => {
                browserInput = input;
                return { channel: 'fixture', routes: ['/', '/tr'] };
            },
            sleepFn: async (milliseconds) => delays.push(milliseconds),
        });
        assert.deepEqual(browserInput, {
            webUrl: web.origin,
            headers: { 'Cloudflare-Workers-Version-Overrides': override },
        });
        assert.deepEqual(result, {
            schema: 'youtick.release-smoke.v1',
            web: {
                root_status: 200,
                tr_status: 200,
                near_rpc_status: 200,
                browser: { channel: 'fixture', routes: ['/', '/tr'] },
                font_classes: { '/': 0, '/tr': 0 },
            },
            bridge: {
                health_status: 200,
                stage: 'DISABLED',
                version_id: 'version-123',
                mutation_statuses: Object.fromEntries(
                    [...mutationCors.keys()].map((path) => [path, 503]),
                ),
                allowed_preflight_status: 204,
                denied_preflight_status: 403,
            },
        });
        assert.deepEqual(seen, [
            'web:GET:/',
            'web:GET:/tr',
            'web:POST:/api/near-rpc',
            'bridge:GET:/__health',
            'bridge:GET:/__health',
            'bridge:POST:/v1/livepeer-webhooks',
            'bridge:POST:/v1/operations/admission-reopen',
            'bridge:POST:/v1/operations/admission-reopen',
            'bridge:POST:/v1/operations/provider-assets/delete',
            'bridge:POST:/v1/upload-intents',
            'bridge:POST:/v1/playback-tokens',
            'bridge:POST:/v2/playback-tokens',
            'bridge:POST:/v1/creator-fee-quotes/near',
            'bridge:POST:/v1/sponsored-upload-quotes',
            'bridge:POST:/v1/sponsored-upload-relays',
            'bridge:OPTIONS:/v1/upload-intents',
            'bridge:OPTIONS:/v1/upload-intents',
        ]);
        assert.deepEqual(delays, [1_000, 1_000]);
    } finally {
        await Promise.all([web.close(), bridge.close()]);
    }
});

test('release smoke can exclude candidate-only mutations and still identifies their failures', async () => {
    const allowedOrigin = 'https://allowed.test';
    const mutationDelays = [];
    let admissionReopenRequests = 0;
    let admissionReopenError = 'control_plane_disabled';
    let admissionReopenStatus = 503;
    let providerDeleteStatus = 503;
    let sponsorHealth = {
        operatorMutationEnabled: false,
        sponsoredUploadQuoteReady: false,
        sponsoredUploadRelayReady: false,
    };
    const fetchImpl = async (value, init = {}) => {
        const url = new URL(value);
        if (url.hostname === 'web.test') {
            if (url.pathname === '/api/near-rpc') {
                return Response.json({ jsonrpc: '2.0', result: { chain_id: 'testnet' } });
            }
            return new Response('<!doctype html><main>ok</main>', {
                headers: { 'Content-Type': 'text/html' },
            });
        }
        if (url.pathname === '/__health') {
            return Response.json({
                stage: 'DISABLED',
                providerMutationEnabled: false,
                newUploadReady: false,
                playbackReady: false,
                playbackV2Ready: false,
                playbackShadowV2Ready: false,
                ...sponsorHealth,
                versionId: 'bridge-version',
            });
        }
        if (init.method === 'OPTIONS' && url.pathname === '/v1/upload-intents') {
            return init.headers.get('Origin') === allowedOrigin
                ? new Response(null, {
                    status: 204,
                    headers: { 'Access-Control-Allow-Origin': allowedOrigin },
                })
                : Response.json({ error: 'origin_denied' }, { status: 403 });
        }
        if (init.method === 'POST' && url.pathname === '/v1/operations/admission-reopen') {
            admissionReopenRequests += 1;
            return Response.json(
                { error: admissionReopenError },
                { status: admissionReopenStatus },
            );
        }
        if (init.method === 'POST' && url.pathname === '/v1/operations/provider-assets/delete') {
            return Response.json(
                { error: 'control_plane_disabled' },
                { status: providerDeleteStatus },
            );
        }
        const cors = [
            '/v1/upload-intents',
            '/v1/playback-tokens',
            '/v1/creator-fee-quotes/near',
            '/v1/sponsored-upload-quotes',
            '/v1/sponsored-upload-relays',
        ].includes(url.pathname)
            ? { 'Access-Control-Allow-Origin': allowedOrigin }
            : {};
        return Response.json(
            { error: url.pathname === '/v2/playback-tokens' ? 'not_found' : 'control_plane_disabled' },
            { status: url.pathname === '/v2/playback-tokens' ? 404 : 503, headers: cors },
        );
    };
    const input = {
        webUrl: 'https://web.test',
        bridgeUrl: 'https://bridge.test',
        allowedOrigin,
        deniedOrigin: 'https://denied.test',
        fetchImpl,
        browserRunner: async () => ({ channel: 'fixture', routes: ['/', '/tr'] }),
    };

    const retired = await runReleaseSmoke({
        ...input,
        expectedBridgeEnabled: false,
        fetchImpl: async (value, init) => {
            const url = new URL(value);
            if (url.hostname === 'web.test') return fetchImpl(value, init);
            if (url.pathname === '/__health') {
                const health = await (await fetchImpl(value, init)).json();
                return Response.json({ ...health, mediaRuntime: 'retired' });
            }
            return Response.json({ error: 'not_found' }, { status: 404 });
        },
    });
    assert.equal(retired.bridge.mutation_statuses['/v1/livepeer-webhooks'], 404);
    assert.equal(retired.bridge.allowed_preflight_status, 404);
    assert.equal(retired.bridge.denied_preflight_status, 404);

    const previous = await runReleaseSmoke({
        ...input,
        includePlaybackV2: false,
        includeProviderAssetDelete: false,
    });
    assert.equal('/v2/playback-tokens' in previous.bridge.mutation_statuses, false);
    assert.equal(
        '/v1/operations/provider-assets/delete' in previous.bridge.mutation_statuses,
        false,
    );
    await assert.rejects(
        runReleaseSmoke(input),
        /release_smoke_bridge_mutation_status_404 path=\/v2\/playback-tokens/,
    );
    providerDeleteStatus = 404;
    await assert.rejects(
        runReleaseSmoke({ ...input, includePlaybackV2: false }),
        /release_smoke_bridge_mutation_status_404 path=\/v1\/operations\/provider-assets\/delete/,
    );
    providerDeleteStatus = 503;
    admissionReopenStatus = 403;
    admissionReopenRequests = 0;
    await assert.rejects(runReleaseSmoke({
        ...input,
        includePlaybackV2: false,
        overrideWorker: 'bridge-worker',
        overrideVersion: 'bridge-version',
        sleepFn: async (milliseconds) => mutationDelays.push(milliseconds),
    }), /release_smoke_bridge_mutation_status_403 path=\/v1\/operations\/admission-reopen/);
    assert.equal(admissionReopenRequests, 6);
    assert.deepEqual(mutationDelays, [1_000, 2_000, 4_000, 8_000, 15_000]);
    admissionReopenRequests = 0;
    mutationDelays.length = 0;
    await assert.rejects(
        runReleaseSmoke({ ...input, includePlaybackV2: false }),
        /release_smoke_bridge_mutation_status_403 path=\/v1\/operations\/admission-reopen/,
    );
    assert.equal(admissionReopenRequests, 1);
    assert.deepEqual(mutationDelays, []);
    admissionReopenStatus = 404;
    admissionReopenRequests = 0;
    await assert.rejects(runReleaseSmoke({
        ...input,
        includePlaybackV2: false,
        overrideWorker: 'bridge-worker',
        overrideVersion: 'bridge-version',
        sleepFn: async (milliseconds) => mutationDelays.push(milliseconds),
    }), /release_smoke_bridge_mutation_status_404 path=\/v1\/operations\/admission-reopen/);
    assert.equal(admissionReopenRequests, 1);
    assert.deepEqual(mutationDelays, []);
    admissionReopenStatus = 503;
    admissionReopenError = 'operator_unauthorized';
    admissionReopenRequests = 0;
    await assert.rejects(runReleaseSmoke({
        ...input,
        includePlaybackV2: false,
        overrideWorker: 'bridge-worker',
        overrideVersion: 'bridge-version',
        sleepFn: async (milliseconds) => mutationDelays.push(milliseconds),
    }), /release_smoke_bridge_mutation_contract_invalid/);
    assert.equal(admissionReopenRequests, 1);
    assert.deepEqual(mutationDelays, []);
    admissionReopenError = 'control_plane_disabled';
    sponsorHealth = {
        operatorMutationEnabled: true,
        sponsoredUploadQuoteReady: false,
        sponsoredUploadRelayReady: false,
    };
    await assert.rejects(
        runReleaseSmoke({ ...input, expectedBridgeEnabled: null, includePlaybackV2: false }),
        /release_smoke_bridge_policy_invalid/,
    );
    sponsorHealth = {
        sponsoredUploadQuoteReady: false,
        sponsoredUploadRelayReady: false,
    };
    await assert.rejects(
        runReleaseSmoke({ ...input, includePlaybackV2: false }),
        /release_smoke_bridge_not_disabled/,
    );
    sponsorHealth = {};
    const legacy = await runReleaseSmoke({
        ...input, expectedBridgeEnabled: null, includePlaybackV2: false,
    });
    assert.equal(legacy.bridge.stage, 'DISABLED');
    await assert.rejects(
        runReleaseSmoke({ ...input, expectedBridgeEnabled: false, includePlaybackV2: false }),
        /release_smoke_bridge_not_disabled/,
    );
});

test('enabled upload canary smoke requires exact ready policy without mutation probes', async () => {
    const allowedOrigin = 'https://allowed.test';
    let bridgePosts = 0;
    let sponsorHealth = {
        operatorMutationEnabled: false,
        sponsoredUploadQuoteReady: false,
        sponsoredUploadRelayReady: false,
    };
    let bridgePolicy = {
        stage: 'ENABLED',
        providerMutationEnabled: true,
        newUploadReady: true,
        playbackReady: false,
        playbackV2Ready: false,
        playbackShadowV2Ready: false,
    };
    const input = {
        webUrl: 'https://web.test',
        bridgeUrl: 'https://bridge.test',
        allowedOrigin,
        deniedOrigin: 'https://denied.test',
        fetchImpl: async (value, init = {}) => {
            const url = new URL(value);
            if (url.hostname === 'web.test') {
                return url.pathname === '/api/near-rpc'
                    ? Response.json({ jsonrpc: '2.0', result: { chain_id: 'testnet' } })
                    : new Response('<!doctype html><main>ok</main>', {
                        headers: { 'Content-Type': 'text/html' },
                    });
            }
            if (url.pathname === '/__health') {
                return Response.json({
                    ...bridgePolicy,
                    ...sponsorHealth,
                    versionId: 'bridge-enabled',
                });
            }
            if (init.method === 'POST') {
                bridgePosts += 1;
                throw new Error('unexpected mutation probe');
            }
            if (init.method === 'OPTIONS' && url.pathname === '/v1/upload-intents') {
                return init.headers.get('Origin') === allowedOrigin
                    ? new Response(null, {
                        status: 204,
                        headers: { 'Access-Control-Allow-Origin': allowedOrigin },
                    })
                    : Response.json({ error: 'origin_denied' }, { status: 403 });
            }
            throw new Error('unexpected fixture request');
        },
        browserRunner: async () => ({ channel: 'fixture', routes: ['/', '/tr'] }),
    };
    const result = await runReleaseSmoke({ ...input, expectedBridgeEnabled: true });
    const inferred = await runReleaseSmoke({ ...input, expectedBridgeEnabled: null });

    assert.equal(bridgePosts, 0);
    assert.equal(result.bridge.stage, 'ENABLED');
    assert.deepEqual(result.bridge.mutation_statuses, {});
    assert.equal(inferred.bridge.stage, 'ENABLED');
    sponsorHealth = {
        operatorMutationEnabled: true,
        sponsoredUploadQuoteReady: false,
        sponsoredUploadRelayReady: false,
    };
    await assert.rejects(
        runReleaseSmoke({ ...input, expectedBridgeEnabled: true }),
        /release_smoke_bridge_not_enabled/,
    );
    await assert.rejects(
        runReleaseSmoke({ ...input, expectedBridgeEnabled: null }),
        /release_smoke_bridge_policy_invalid/,
    );
    sponsorHealth = {
        operatorMutationEnabled: false,
        sponsoredUploadQuoteReady: true,
        sponsoredUploadRelayReady: true,
    };
    await assert.rejects(
        runReleaseSmoke({
            ...input,
            expectedBridgeEnabled: true,
            expectedSponsoredUploadReady: true,
        }),
        /release_smoke_bridge_not_enabled/,
    );
    sponsorHealth = {
        operatorMutationEnabled: true,
        sponsoredUploadQuoteReady: true,
        sponsoredUploadRelayReady: true,
    };
    const sponsored = await runReleaseSmoke({
        ...input,
        expectedBridgeEnabled: true,
        expectedSponsoredUploadReady: true,
    });
    const inferredSponsored = await runReleaseSmoke({ ...input, expectedBridgeEnabled: null });
    assert.equal(sponsored.bridge.stage, 'ENABLED');
    assert.equal(inferredSponsored.bridge.stage, 'ENABLED');
    bridgePolicy = {
        ...bridgePolicy,
        playbackReady: true,
        playbackV2Ready: true,
    };
    sponsorHealth = {
        ...sponsorHealth,
        publicBetaRateLimitReady: true,
    };
    const publicBeta = await runReleaseSmoke({
        ...input,
        expectedBridgeEnabled: true,
        expectedUploadReady: true,
        expectedPlaybackReady: true,
        expectedSponsoredUploadReady: true,
        expectedPublicBetaRateLimitReady: true,
    });
    assert.equal(publicBeta.bridge.stage, 'ENABLED');
    sponsorHealth.publicBetaRateLimitReady = false;
    await assert.rejects(runReleaseSmoke({
        ...input,
        expectedBridgeEnabled: true,
        expectedUploadReady: true,
        expectedPlaybackReady: true,
        expectedSponsoredUploadReady: true,
        expectedPublicBetaRateLimitReady: true,
    }), /release_smoke_bridge_not_enabled/);
    sponsorHealth.publicBetaRateLimitReady = true;
    bridgePolicy = {
        stage: 'DISABLED',
        providerMutationEnabled: false,
        newUploadReady: false,
        playbackReady: false,
        playbackV2Ready: false,
        playbackShadowV2Ready: false,
    };
    await assert.rejects(
        runReleaseSmoke({ ...input, expectedBridgeEnabled: null }),
        /release_smoke_bridge_policy_invalid/,
    );
    bridgePolicy = {
        stage: 'ENABLED',
        providerMutationEnabled: true,
        newUploadReady: true,
        playbackReady: false,
        playbackV2Ready: false,
        playbackShadowV2Ready: false,
    };
    await assert.rejects(
        runReleaseSmoke({ ...input, expectedBridgeEnabled: true }),
        /release_smoke_bridge_not_enabled/,
    );
    await assert.rejects(
        runReleaseSmoke({
            ...input,
            expectedBridgeEnabled: false,
            expectedSponsoredUploadReady: true,
        }),
        /release_smoke_bridge_policy_invalid/,
    );
    sponsorHealth = {};
    const legacy = await runReleaseSmoke({ ...input, expectedBridgeEnabled: null });
    assert.equal(legacy.bridge.stage, 'ENABLED');
    await assert.rejects(
        runReleaseSmoke({ ...input, expectedBridgeEnabled: true }),
        /release_smoke_bridge_not_enabled/,
    );
    for (sponsorHealth of [
        { sponsoredUploadQuoteReady: false },
        { sponsoredUploadRelayReady: false },
        { sponsoredUploadQuoteReady: false, sponsoredUploadRelayReady: true },
        { sponsoredUploadQuoteReady: true, sponsoredUploadRelayReady: false },
        { sponsoredUploadQuoteReady: null, sponsoredUploadRelayReady: null },
    ]) {
        await assert.rejects(
            runReleaseSmoke({ ...input, expectedBridgeEnabled: null }),
            /release_smoke_bridge_policy_invalid/,
        );
    }
});

test('enabled playback canary smoke separates playback from upload readiness', async () => {
    const allowedOrigin = 'https://allowed.test';
    const bridgePolicy = {
        stage: 'ENABLED',
        providerMutationEnabled: false,
        newUploadReady: false,
        playbackReady: true,
        playbackV2Ready: true,
        playbackShadowV2Ready: false,
        operatorMutationEnabled: false,
        sponsoredUploadQuoteReady: false,
        sponsoredUploadRelayReady: false,
        versionId: 'bridge-playback',
    };
    const input = {
        webUrl: 'https://web.test',
        bridgeUrl: 'https://bridge.test',
        allowedOrigin,
        deniedOrigin: 'https://denied.test',
        fetchImpl: async (value, init = {}) => {
            const url = new URL(value);
            if (url.hostname === 'web.test') {
                return url.pathname === '/api/near-rpc'
                    ? Response.json({ jsonrpc: '2.0', result: { chain_id: 'testnet' } })
                    : new Response('<!doctype html><main>ok</main>', {
                        headers: { 'Content-Type': 'text/html' },
                    });
            }
            if (url.pathname === '/__health') return Response.json(bridgePolicy);
            if (init.method === 'OPTIONS' && url.pathname === '/v1/upload-intents') {
                return init.headers.get('Origin') === allowedOrigin
                    ? new Response(null, {
                        status: 204,
                        headers: { 'Access-Control-Allow-Origin': allowedOrigin },
                    })
                    : Response.json({ error: 'origin_denied' }, { status: 403 });
            }
            throw new Error('unexpected fixture request');
        },
        browserRunner: async () => ({ channel: 'fixture', routes: ['/', '/tr'] }),
        expectedBridgeEnabled: true,
        expectedUploadReady: false,
        expectedPlaybackReady: true,
    };

    const result = await runReleaseSmoke(input);
    const inferred = await runReleaseSmoke({
        ...input,
        expectedBridgeEnabled: null,
        expectedUploadReady: null,
        expectedPlaybackReady: null,
    });
    assert.equal(result.bridge.stage, 'ENABLED');
    assert.equal(inferred.bridge.stage, 'ENABLED');
    bridgePolicy.newUploadReady = true;
    await assert.rejects(runReleaseSmoke(input), /release_smoke_bridge_not_enabled/);
    bridgePolicy.newUploadReady = false;
    bridgePolicy.playbackV2Ready = false;
    await assert.rejects(runReleaseSmoke(input), /release_smoke_bridge_not_enabled/);
    await assert.rejects(runReleaseSmoke({
        ...input,
        expectedBridgeEnabled: null,
        expectedUploadReady: null,
        expectedPlaybackReady: null,
    }), /release_smoke_bridge_policy_invalid/);
    await assert.rejects(runReleaseSmoke({
        ...input, expectedUploadReady: true, expectedPlaybackReady: true,
    }), /release_smoke_bridge_not_enabled/);
});

test('Bridge bootstrap propagation retry is bounded and status scoped', async (t) => {
    const retryDelays = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
    for (const fixture of [
        { name: 'bootstrap 404', status: 404, bootstrap: true, requests: 7, delays: retryDelays },
        { name: 'bootstrap 523', status: 523, bootstrap: true, requests: 7, delays: retryDelays },
        { name: 'existing Worker 404', status: 404, bootstrap: false, requests: 1, delays: [] },
        { name: 'bootstrap 403', status: 403, bootstrap: true, requests: 1, delays: [] },
        { name: 'bootstrap 500', status: 500, bootstrap: true, requests: 1, delays: [] },
        {
            name: 'bootstrap old version',
            status: 200,
            bootstrap: true,
            requests: 7,
            delays: retryDelays,
            body: {
                stage: 'DISABLED',
                providerMutationEnabled: false,
                newUploadReady: false,
                playbackReady: false,
                playbackV2Ready: false,
                playbackShadowV2Ready: false,
                operatorMutationEnabled: false,
                sponsoredUploadQuoteReady: false,
                sponsoredUploadRelayReady: false,
                versionId: 'bridge-old',
            },
            error: 'release_smoke_bridge_version_mismatch',
        },
        {
            name: 'bootstrap invalid policy',
            status: 200,
            bootstrap: true,
            requests: 1,
            delays: [],
            body: {
                stage: 'ENABLED', providerMutationEnabled: true,
                newUploadReady: true,
                playbackReady: false, playbackV2Ready: false,
                playbackShadowV2Ready: false,
                operatorMutationEnabled: false,
                sponsoredUploadQuoteReady: false,
                sponsoredUploadRelayReady: false,
                versionId: 'bridge-bootstrap',
            },
            error: 'release_smoke_bridge_not_disabled',
        },
        {
            name: 'enabled candidate invalid policy',
            status: 200,
            bootstrap: false,
            expectedEnabled: true,
            requests: 1,
            delays: [],
            body: {
                stage: 'DISABLED', providerMutationEnabled: false,
                newUploadReady: false,
                playbackReady: false, playbackV2Ready: false,
                playbackShadowV2Ready: false,
                operatorMutationEnabled: false,
                sponsoredUploadQuoteReady: false,
                sponsoredUploadRelayReady: false,
                versionId: 'bridge-bootstrap',
            },
            error: 'release_smoke_bridge_not_enabled',
        },
    ]) {
        await t.test(fixture.name, async () => {
            const delays = [];
            let healthRequests = 0;
            const fetchImpl = async (value) => {
                const url = new URL(value);
                if (url.hostname === 'web.test') {
                    if (url.pathname === '/api/near-rpc') {
                        return Response.json({ jsonrpc: '2.0', result: { chain_id: 'testnet' } });
                    }
                    return new Response('<!doctype html><main>ok</main>', {
                        headers: { 'Content-Type': 'text/html' },
                    });
                }
                if (url.hostname === 'bridge.test' && url.pathname === '/__health') {
                    healthRequests += 1;
                    return Response.json(fixture.body || { error: 'not_ready' }, { status: fixture.status });
                }
                throw new Error('unexpected fixture request');
            };

            await assert.rejects(runReleaseSmoke({
                webUrl: 'https://web.test',
                bridgeUrl: 'https://bridge.test',
                allowedOrigin: 'https://allowed.test',
                deniedOrigin: 'https://denied.test',
                expectedBridgeVersion: 'bridge-bootstrap',
                expectedBridgeEnabled: fixture.expectedEnabled ?? false,
                bridgeBootstrap: fixture.bootstrap,
                fetchImpl,
                browserRunner: async () => ({ channel: 'fixture', routes: ['/', '/tr'] }),
                sleepFn: async (milliseconds) => delays.push(milliseconds),
            }), new RegExp(fixture.error || `release_smoke_bridge_health_status_${fixture.status}`));
            assert.equal(healthRequests, fixture.requests);
            assert.deepEqual(delays, fixture.delays);
        });
    }
});

test('release smoke bounds and diagnoses override version propagation', async () => {
    const delays = [];
    let healthRequests = 0;
    const fetchImpl = async (value) => {
        const url = new URL(value);
        if (url.hostname === 'web.test') {
            if (url.pathname === '/api/near-rpc') {
                return Response.json({ jsonrpc: '2.0', result: { chain_id: 'testnet' } });
            }
            return new Response('<!doctype html><main>ok</main>', {
                headers: { 'Content-Type': 'text/html' },
            });
        }
        if (url.hostname === 'bridge.test' && url.pathname === '/__health') {
            healthRequests += 1;
            return Response.json({
                stage: 'DISABLED',
                providerMutationEnabled: false,
                newUploadReady: false,
                playbackReady: false,
                playbackV2Ready: false,
                playbackShadowV2Ready: false,
                operatorMutationEnabled: false,
                sponsoredUploadQuoteReady: false,
                sponsoredUploadRelayReady: false,
                versionId: 'bridge-old',
            });
        }
        throw new Error('unexpected fixture request');
    };
    await assert.rejects(runReleaseSmoke({
        webUrl: 'https://web.test',
        bridgeUrl: 'https://bridge.test',
        allowedOrigin: 'https://allowed.test',
        deniedOrigin: 'https://denied.test',
        overrideWorker: 'bridge-worker',
        overrideVersion: 'bridge-candidate',
        fetchImpl,
        browserRunner: async () => ({ channel: 'fixture', routes: ['/', '/tr'] }),
        sleepFn: async (milliseconds) => delays.push(milliseconds),
    }), /release_smoke_bridge_version_mismatch expected=bridge-candidate observed=bridge-old/);
    assert.equal(healthRequests, 6);
    assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 15_000]);
});

for (const mode of ['closed', 'acceptance', 'drain']) test(`public ${mode} checks independent provider/operator readiness and read-model identity`, async () => {
    const enabled = mode !== 'closed';
    const accepting = mode === 'acceptance';
    const health = { status: 'ok', versionId: 'bridge-current', stage: enabled ? 'ENABLED' : 'DISABLED',
        providerMutationEnabled: enabled, operatorMutationEnabled: enabled, newUploadReady: accepting,
        playbackReady: enabled, playbackV2Ready: enabled, playbackShadowV2Ready: false,
        sponsoredUploadQuoteReady: accepting, sponsoredUploadRelayReady: accepting,
        webhookQueueReady: enabled, publicBetaRateLimitReady: true };
    let readVersion = 'read-current';
    let readIngestion = enabled;
    const healthResponses = [];
    const delays = [];
    let healthRequests = 0;
    const fetchImpl = async (input, init) => {
        const url = new URL(input);
        const headers = new Headers(init.headers);
        if (url.hostname === 'read.test') return Response.json({ status: 'ok', versionId: readVersion,
            network: 'testnet', contractId: 'public-video.testnet', startBlockHeight: '100',
            ingestionEnabled: readIngestion, backfillEnabled: false, stage: enabled ? 'ENABLED' : 'DISABLED' });
        if (url.pathname === '/__health') {
            healthRequests += 1;
            return Response.json(healthResponses.shift() || health);
        }
        if (url.pathname === '/api/near-rpc') return Response.json({ jsonrpc: '2.0', result: {} });
        if (init.method === 'OPTIONS') {
            const allowed = headers.get('Origin') === 'https://web.test';
            return new Response(null, { status: allowed ? 204 : 403,
                headers: allowed ? { 'Access-Control-Allow-Origin': 'https://web.test' } : {} });
        }
        if (init.method === 'POST') return Response.json({ error: 'control_plane_disabled' }, { status: 503,
            headers: (url.pathname.startsWith('/v1/operations/') || url.pathname === '/v1/livepeer-webhooks') ? {} : { 'Access-Control-Allow-Origin': 'https://web.test' } });
        return new Response('<html>Ready</html>', { headers: { 'Content-Type': 'text/html' } });
    };
    const options = { webUrl: 'https://web.test', bridgeUrl: 'https://bridge.test',
        allowedOrigin: 'https://web.test', deniedOrigin: 'https://denied.test', fetchImpl,
        expectedBridgeVersion: 'bridge-current', expectedBridgeEnabled: enabled,
        expectedUploadReady: accepting, expectedPlaybackReady: enabled, expectedSponsoredUploadReady: accepting,
        expectedPublicBetaRateLimitReady: true, publicTestnetMode: mode, browserRunner: async () => ({}),
        sleepFn: async (milliseconds) => delays.push(milliseconds),
        expectedReadModel: { url: 'https://read.test', versionId: 'read-current', contractId: 'public-video.testnet', startBlockHeight: '100', enabled } };
    await runReleaseSmoke(options);
    readVersion = 'wrong-version';
    await assert.rejects(() => runReleaseSmoke(options), /release_smoke_read_model_mismatch/);
    readVersion = 'read-current';
    if (enabled) {
        // An open read model may run with the history scanner paused when Web serves the current catalogue.
        readIngestion = false;
        await assert.rejects(() => runReleaseSmoke(options), /release_smoke_read_model_mismatch/);
        await runReleaseSmoke({ ...options, expectedReadModel: { ...options.expectedReadModel, ingestionEnabled: false } });
        await assert.rejects(() => runReleaseSmoke({ ...options, expectedReadModel: { ...options.expectedReadModel, ingestionEnabled: true } }),
            /release_smoke_read_model_mismatch/);
        readIngestion = enabled;
    }
    health.operatorMutationEnabled = !enabled;
    healthRequests = 0;
    await assert.rejects(() => runReleaseSmoke(options), /release_smoke_bridge_not_/);
    assert.equal(healthRequests, 1);
    assert.deepEqual(delays, []);
    health.operatorMutationEnabled = enabled;

    // A previous deployment can serve its own valid policy during a mode transition.
    const oldAccepting = mode !== 'acceptance';
    const oldHealth = { ...health, versionId: 'bridge-old', stage: 'ENABLED',
        providerMutationEnabled: true, operatorMutationEnabled: true, newUploadReady: oldAccepting,
        playbackReady: true, playbackV2Ready: true, webhookQueueReady: true,
        sponsoredUploadQuoteReady: oldAccepting, sponsoredUploadRelayReady: oldAccepting };
    healthResponses.push(oldHealth);
    healthRequests = 0;
    await runReleaseSmoke(options);
    assert.equal(healthRequests, 2);
    assert.deepEqual(delays, [1_000]);

    healthResponses.push(...Array(6).fill(oldHealth));
    healthRequests = 0;
    delays.length = 0;
    await assert.rejects(() => runReleaseSmoke(options),
        /release_smoke_bridge_version_mismatch expected=bridge-current observed=bridge-old/);
    assert.equal(healthRequests, 6);
    assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 15_000]);

    healthResponses.push({ ...oldHealth, versionId: '' });
    healthRequests = 0;
    delays.length = 0;
    await assert.rejects(() => runReleaseSmoke(options), /release_smoke_bridge_version_invalid/);
    assert.equal(healthRequests, 1);
    assert.deepEqual(delays, []);
});

// A root host behind the public-route gate: public pages answer 200, everything else 404 with noindex.
// `override(request)` may return { status, headers, body } to replace one answer.
function serveRoot(override = () => null) {
    return serve((request, response) => {
        const path = new URL(request.url, 'http://fixture').pathname;
        const replaced = override({ method: request.method, path });
        if (replaced) {
            response.writeHead(replaced.status, replaced.headers ?? { 'Content-Type': 'text/html; charset=utf-8' });
            response.end(replaced.body ?? '');
            return;
        }
        if (request.method === 'GET' && path === '/robots.txt') {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.end('User-agent: *\n');
            return;
        }
        if (request.method === 'GET' && ROOT_PUBLIC_PAGES.includes(path)) {
            const lang = path === '/tr' || path.startsWith('/tr/') ? 'tr' : 'en';
            response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            response.end(`<!doctype html><html lang="${lang}"><body>youtick</body></html>`);
            return;
        }
        response.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' });
        response.end('<!doctype html><html lang="en"><body>Page not found</body></html>');
    });
}

test('root smoke proves the public set, the closed gate and a clean browser load', async () => {
    const server = await serveRoot();
    const browserInputs = [];
    try {
        const result = await runRootSmoke({
            origins: [server.origin],
            browserRunner: async (input) => {
                browserInputs.push(input);
                return { channel: 'fixture', routes: ['/', '/tr'] };
            },
        });
        assert.deepEqual(browserInputs, [{ webUrl: server.origin, headers: {} }]);
        assert.deepEqual(result, {
            schema: 'youtick.root-smoke.v1',
            origins: [{
                origin: server.origin,
                public_pages: ROOT_PUBLIC_PAGES.length,
                gated_paths: ROOT_GATED_PATHS.length + 1,
                browser: { channel: 'fixture', routes: ['/', '/tr'] },
                font_classes: Object.fromEntries(ROOT_PUBLIC_PAGES.map((path) => [path, 0])),
            }],
        });
    } finally {
        await server.close();
    }
});

test('root smoke rejects a root that is not the gated youtick web', async (t) => {
    const html = (body, lang = 'en') => ({
        status: 200,
        body: `<!doctype html><html lang="${lang}"><body>${body}</body></html>`,
    });
    const cases = [
        {
            name: 'still served through the legacy proxy',
            override: ({ path }) => path === '/' ? {
                ...html('youtick'),
                headers: { 'Content-Type': 'text/html', 'X-Proxy': 'youtick-web4', 'X-Web4-Origin': 'https://old.pages.dev' },
            } : null,
            error: /release_smoke_root_legacy_proxy path=\//,
        },
        {
            name: 'a public page is missing',
            override: ({ path }) => path === '/notify' ? { status: 404, headers: { 'X-Robots-Tag': 'noindex' } } : null,
            error: /release_smoke_root_public_status_404 path=\/notify/,
        },
        {
            name: 'the landing still carries retired claims',
            override: ({ path }) => path === '/' ? html('prepared for Lighthouse/IPFS delivery') : null,
            error: /release_smoke_root_legacy_content path=\//,
        },
        {
            name: 'the landing loads the retired analytics tag',
            override: ({ path }) => path === '/tr' ? html('<script src="https://www.googletagmanager.com/gtag/js"></script>', 'tr') : null,
            error: /release_smoke_root_legacy_content path=\/tr/,
        },
        {
            name: 'the Turkish page is not marked as Turkish',
            override: ({ path }) => path === '/tr' ? html('youtick', 'en') : null,
            error: /release_smoke_root_lang_invalid path=\/tr/,
        },
        {
            name: 'an application route is served on the root',
            override: ({ path }) => path === '/discover' ? html('discover') : null,
            error: /release_smoke_root_gate_open path=\/discover status=200/,
        },
        {
            name: 'a gated answer is indexable',
            override: ({ path }) => path === '/studio' ? { status: 404 } : null,
            error: /release_smoke_root_gate_open path=\/studio status=404/,
        },
        {
            name: 'the RPC proxy is reachable on the root',
            override: ({ method, path }) => method === 'POST' && path === '/api/near-rpc'
                ? { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{}' }
                : null,
            error: /release_smoke_root_gate_open path=\/api\/near-rpc status=200/,
        },
        {
            name: 'a gated path redirects instead of answering 404',
            override: ({ path }) => path === '/upload' ? { status: 302, headers: { Location: '/' } } : null,
            error: /release_smoke_root_gate_open path=\/upload status=302/,
        },
    ];
    for (const entry of cases) {
        await t.test(entry.name, async () => {
            const server = await serveRoot(entry.override);
            try {
                await assert.rejects(runRootSmoke({
                    origins: [server.origin],
                    browserRunner: async () => ({ channel: 'fixture', routes: [] }),
                }), entry.error);
            } finally {
                await server.close();
            }
        });
    }
});

test('root smoke needs at least one valid origin', async () => {
    await assert.rejects(runRootSmoke({ origins: [] }), /release_smoke_root_origins_invalid/);
    await assert.rejects(runRootSmoke({ origins: ['https://youtick.net/tr'] }), /release_smoke_root_origin_invalid/);
});

test('root smoke lists stay inside the web public-route gate', () => {
    const source = readFileSync(new URL('../apps/web/lib/public-routes.ts', import.meta.url), 'utf8');
    const list = (name) => {
        const match = new RegExp(`export const ${name}: readonly string\\[\\] = \\[([^\\]]*)\\]`).exec(source);
        assert.ok(match, `${name} not found`);
        return [...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
    };
    assert.deepEqual([...ROOT_PUBLIC_PAGES].sort(), list('PUBLIC_ROOT_SITEMAP_PATHS').sort());
    const allowed = list('PUBLIC_ROOT_PAGES');
    for (const path of ROOT_GATED_PATHS) assert.equal(allowed.includes(path), false, path);
});

test('a nonce-protected root fingerprints the same twice and still shows a changed origin', async () => {
    let robots = 'User-agent: *\nAllow: /apply$\nDisallow: /\n';
    let requests = 0;
    const server = await serve((request, response) => {
        if (request.url === '/robots.txt') {
            response.writeHead(200, { 'Content-Type': 'text/plain' });
            response.end(robots);
            return;
        }
        requests += 1;
        const nonce = Buffer.from(`nonce-${requests}`).toString('base64');
        response.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': `default-src 'self'; script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
        });
        response.end(`<!doctype html><html lang="en"><script nonce="${nonce}"></script></html>`);
    });
    try {
        const first = await fingerprintUrl(`${server.origin}/`);
        const second = await fingerprintUrl(`${server.origin}/`);
        assert.equal(requests, 2);
        assert.deepEqual(compareFingerprints(first, second), { equal: true });
        assert.deepEqual(first.body_source, { path: '/robots.txt', status: 200 });
        assert.equal(first.body_sha256, createHash('sha256').update(robots).digest('hex'));
        assert.equal(
            first.headers['content-security-policy'],
            "default-src 'self'; script-src 'self' 'nonce-*' 'strict-dynamic'",
        );

        robots = 'User-agent: *\nDisallow: /\n';
        const changed = await fingerprintUrl(`${server.origin}/`);
        assert.throws(() => compareFingerprints(first, changed), /release_smoke_fingerprints_differ/);
    } finally {
        await server.close();
    }
});

// A form route as the web serves it: 503 until its binding, addresses, rate limiter and secret are all
// present, then 403 for a request that carries no Origin header.
function serveForms(answers, seen = []) {
    return serve((request, response) => {
        const path = new URL(request.url, 'http://fixture').pathname;
        seen.push({ method: request.method, path, origin: request.headers.origin ?? null, type: request.headers['content-type'] ?? null });
        const answer = answers[path] ?? { status: 404, body: {} };
        json(response, answer.status, answer.body);
    });
}

test('forms smoke passes when every shown form refuses an origin-less post as a configured route does', async () => {
    const seen = [];
    const server = await serveForms({
        '/api/opening-notices': { status: 403, body: { error: 'invalid_request' } },
        '/api/creator-applications': { status: 403, body: { error: 'invalid_request' } },
    }, seen);
    try {
        const result = await runFormsSmoke({
            origin: server.origin,
            paths: ['/api/creator-applications', '/api/opening-notices'],
        });
        assert.deepEqual(result, {
            schema: 'youtick.forms-smoke.v1',
            origin: server.origin,
            ready: ['/api/creator-applications', '/api/opening-notices'],
        });
        // The probe can never reach the Turnstile check or the mail binding: it sends no Origin header.
        assert.deepEqual(seen, [
            { method: 'POST', path: '/api/creator-applications', origin: null, type: 'application/json' },
            { method: 'POST', path: '/api/opening-notices', origin: null, type: 'application/json' },
        ]);
    } finally {
        await server.close();
    }
});

test('forms smoke rejects a shown form whose route is not configured', async (t) => {
    const cases = {
        'binding, address, limiter or secret missing': [{ status: 503, body: { error: 'unavailable' } }, /release_smoke_form_unavailable path=\/api\/opening-notices/],
        'route missing': [{ status: 404, body: {} }, /release_smoke_form_status_404 path=\/api\/opening-notices/],
        'a 403 from something other than the route': [{ status: 403, body: { error: 'blocked' } }, /release_smoke_form_refusal_invalid path=\/api\/opening-notices/],
        'the probe was accepted': [{ status: 200, body: { ok: true } }, /release_smoke_form_status_200 path=\/api\/opening-notices/],
    };
    for (const [name, [answer, error]] of Object.entries(cases)) {
        await t.test(name, async () => {
            const server = await serveForms({ '/api/opening-notices': answer });
            try {
                await assert.rejects(runFormsSmoke({ origin: server.origin, paths: ['/api/opening-notices'] }), error);
            } finally {
                await server.close();
            }
        });
    }
});

test('forms smoke only posts to the three form routes of one origin', async () => {
    await assert.rejects(runFormsSmoke({ origin: 'https://app.youtick.net/tr', paths: ['/api/opening-notices'] }), /release_smoke_forms_origin_invalid/);
    await assert.rejects(runFormsSmoke({ origin: 'https://app.youtick.net', paths: [] }), /release_smoke_forms_paths_invalid/);
    await assert.rejects(runFormsSmoke({ origin: 'https://app.youtick.net', paths: ['/api/near-rpc'] }), /release_smoke_forms_paths_invalid/);
});

test('forms smoke routes are open to POST on the root hosts', () => {
    const source = readFileSync(new URL('../apps/web/lib/public-routes.ts', import.meta.url), 'utf8');
    for (const path of FORM_ROUTES) assert.ok(source.includes(`'${path}': ['POST']`), path);
});

// next/font output as Deploy Preview served it on 2026-11-29: the class sits on an element and in the
// escaped RSC payload, and the page links the stylesheets that should define it.
function fontHtml({ lang = 'en', classes, links = [], head = '' }) {
    const list = classes.join(' ');
    const tags = links.map((href) => `<link rel="stylesheet" href="${href}" nonce="n0" data-precedence="next"/>`).join('');
    return `<!doctype html><html lang="${lang}"><head>${tags}${head}</head>`
        + `<body><div lang="${lang}" class="${list} font-landing antialiased">youtick</div>`
        + `<script>self.__next_f.push([1,"{\\"className\\":\\"${list} font-landing\\"}"])</script></body></html>`;
}

const fontCss = (...classes) => classes.map((name) => `.${name}{--font-landing:'x'}`).join('');

test('next/font classes are read from the markup and the RSC payload, once each', () => {
    const html = fontHtml({ classes: ['__variable_38ccc2', '__className_d5501b'] })
        + '<script>self.__next_f.push([1,"{\\"className\\":\\"__variable_38ccc2 __variable_4fa899\\"}"])</script>'
        + '<p class="my__variable_abcdef __variable_zzzzzz __style_abcdef __variable_abcdef-x"></p>';
    assert.deepEqual(nextFontClasses(html), ['__className_d5501b', '__variable_38ccc2', '__variable_4fa899']);
    assert.deepEqual(nextFontClasses('<!doctype html><main>ok</main>'), []);
});

test('linked stylesheets are the stylesheet links and style preloads, in any attribute order', () => {
    const html = '<link rel="stylesheet" href="/_next/static/css/a.css" nonce="n" data-precedence="next"/>'
        + '<link data-precedence="next" href="/_next/static/css/b.css?dpl=x&amp;v=1" rel="stylesheet">'
        + "<link rel='preload' as='style' href='https://cdn.test/c.css'>"
        + '<link rel="preload" as="font" href="/_next/static/media/f.p.woff2" crossorigin=""/>'
        + '<link rel="icon" href="/icon.svg"/><link rel="modulepreload" href="/_next/static/chunks/x.js"/>'
        + '<link rel="stylesheet" href="/_next/static/css/a.css"/>';
    assert.deepEqual(linkedStylesheets(html), [
        '/_next/static/css/a.css',
        '/_next/static/css/b.css?dpl=x&v=1',
        'https://cdn.test/c.css',
    ]);
});

test('a next/font class the served CSS does not define is reported (Deploy Preview 2026-11-29)', () => {
    // Run 46243684866: the Turkish landing carried the server compilation's class, the CSS the client's.
    const html = fontHtml({ lang: 'tr', classes: ['__variable_4fa899', '__variable_ecaa47'] });
    assert.deepEqual(
        undefinedFontClasses(html, [fontCss('__className_83e52d', '__variable_83e52d'), fontCss('__variable_ecaa47')]),
        ['__variable_4fa899'],
    );
    assert.deepEqual(undefinedFontClasses(html, [fontCss('__variable_4fa899'), fontCss('__variable_ecaa47')]), []);
});

test('only a CSS rule of the exact class defines it', () => {
    const html = fontHtml({ classes: ['__variable_38ccc2'] });
    assert.deepEqual(undefinedFontClasses(html, [`/* .__variable_38ccc2 */${fontCss('__variable_38ccc2ff')}`]), ['__variable_38ccc2']);
    assert.deepEqual(undefinedFontClasses(html, ['.__variable_38ccc2{--font-landing:x}']), []);
    // A rule inlined in the page is served CSS as well.
    assert.deepEqual(undefinedFontClasses(fontHtml({ classes: ['__variable_38ccc2'], head: `<style>${fontCss('__variable_38ccc2')}</style>` }), []), []);
    assert.deepEqual(undefinedFontClasses('<!doctype html><main>ok</main>', []), []);
});

const SMOKE_ALLOWED_ORIGIN = 'https://allowed.test';
const SMOKE_CORS_MUTATIONS = new Set([
    '/v1/upload-intents', '/v1/playback-tokens', '/v2/playback-tokens', '/v1/creator-fee-quotes/near',
    '/v1/sponsored-upload-quotes', '/v1/sponsored-upload-relays',
]);

// A disabled Bridge that answers every probe of the release smoke as intended.
function disabledBridge(url, init) {
    if (url.pathname === '/__health') {
        return Response.json({
            stage: 'DISABLED', providerMutationEnabled: false, newUploadReady: false, playbackReady: false,
            playbackV2Ready: false, playbackShadowV2Ready: false, operatorMutationEnabled: false,
            sponsoredUploadQuoteReady: false, sponsoredUploadRelayReady: false, versionId: 'version-123',
        });
    }
    if (init.method === 'OPTIONS') {
        return init.headers.get('Origin') === SMOKE_ALLOWED_ORIGIN
            ? new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': SMOKE_ALLOWED_ORIGIN } })
            : Response.json({ error: 'origin_denied' }, { status: 403 });
    }
    return Response.json({ error: 'control_plane_disabled' }, {
        status: 503,
        headers: SMOKE_CORS_MUTATIONS.has(url.pathname) ? { 'Access-Control-Allow-Origin': SMOKE_ALLOWED_ORIGIN } : {},
    });
}

function fontSmokeFetch({ pages, styles, seen }) {
    return async (value, init = {}) => {
        const url = new URL(value);
        if (url.hostname === 'bridge.test') return disabledBridge(url, init);
        if (url.pathname === '/api/near-rpc') return Response.json({ jsonrpc: '2.0', result: { chain_id: 'testnet' } });
        if (url.hostname === 'web.test' && Object.hasOwn(pages, url.pathname)) {
            return new Response(pages[url.pathname], { headers: { 'Content-Type': 'text/html' } });
        }
        const style = styles[url.href];
        seen.push(`${url.href} ${init.headers.get('cloudflare-workers-version-overrides') ?? '-'}`);
        return style === undefined
            ? new Response('not found', { status: 404, headers: { 'Content-Type': 'text/html' } })
            : new Response(style, { headers: { 'Content-Type': 'text/css' } });
    };
}

function fontSmokeSite() {
    return {
        pages: {
            '/': fontHtml({
                classes: ['__variable_170ff8', '__variable_8eaea4', '__variable_38ccc2'],
                links: ['/_next/static/css/app.css', '/_next/static/css/site.css'],
            }),
            '/tr': fontHtml({
                lang: 'tr',
                classes: ['__variable_4994ab', '__variable_ecaa47', '__variable_d5501b'],
                links: ['/_next/static/css/app.css', '/_next/static/css/tr.css', 'https://cdn.test/landing-tr.css'],
            }),
        },
        styles: {
            'https://web.test/_next/static/css/app.css': 'body{margin:0}',
            'https://web.test/_next/static/css/site.css': fontCss('__variable_170ff8', '__variable_8eaea4', '__variable_38ccc2'),
            'https://web.test/_next/static/css/tr.css': fontCss('__variable_4994ab', '__variable_ecaa47'),
            'https://cdn.test/landing-tr.css': fontCss('__className_d5501b', '__variable_d5501b'),
        },
    };
}

const fontSmokeInput = (fetchImpl) => ({
    webUrl: 'https://web.test',
    bridgeUrl: 'https://bridge.test',
    allowedOrigin: SMOKE_ALLOWED_ORIGIN,
    deniedOrigin: 'https://denied.test',
    overrideWorker: 'bridge-worker',
    overrideVersion: 'version-123',
    fetchImpl,
    browserRunner: async () => ({ channel: 'fixture', routes: ['/', '/tr'] }),
});

test('release smoke proves every next/font class of / and /tr is defined by the CSS the page links', async () => {
    const seen = [];
    const result = await runReleaseSmoke(fontSmokeInput(fontSmokeFetch({ ...fontSmokeSite(), seen })));
    assert.deepEqual(result.web.font_classes, { '/': 3, '/tr': 3 });
    // Each stylesheet is read once; the version override goes to the web origin only, as in the browser.
    assert.deepEqual(seen, [
        'https://web.test/_next/static/css/app.css bridge-worker="version-123"',
        'https://web.test/_next/static/css/site.css bridge-worker="version-123"',
        'https://web.test/_next/static/css/tr.css bridge-worker="version-123"',
        'https://cdn.test/landing-tr.css -',
    ]);
});

test('release smoke fails when the served CSS does not define a next/font class of the page', async () => {
    const site = fontSmokeSite();
    site.styles['https://web.test/_next/static/css/tr.css'] = fontCss('__variable_83e52d', '__variable_ecaa47');
    await assert.rejects(
        runReleaseSmoke(fontSmokeInput(fontSmokeFetch({ ...site, seen: [] }))),
        /^Error: release_smoke_font_class_undefined path=\/tr classes=__variable_4994ab$/,
    );
});

test('release smoke fails when a stylesheet the page links is not served', async () => {
    const site = fontSmokeSite();
    delete site.styles['https://web.test/_next/static/css/site.css'];
    await assert.rejects(
        runReleaseSmoke(fontSmokeInput(fontSmokeFetch({ ...site, seen: [] }))),
        /release_smoke_font_css_status_404 path=\/ href=https:\/\/web\.test\/_next\/static\/css\/site\.css/,
    );
    site.pages['/'] = fontHtml({ classes: ['__variable_38ccc2'], links: ['data:text/css,.__variable_38ccc2{}'] });
    await assert.rejects(
        runReleaseSmoke(fontSmokeInput(fontSmokeFetch({ ...site, seen: [] }))),
        /release_smoke_font_css_url_invalid path=\//,
    );
});

test('root smoke checks the next/font classes of every public page it serves', async (t) => {
    const css = { '/_next/static/css/site.css': fontCss('__variable_170ff8') };
    const fontPages = (overrides) => ({ method, path }) => {
        if (method === 'GET' && Object.hasOwn(css, path)) return { status: 200, headers: { 'Content-Type': 'text/css' }, body: css[path] };
        if (method !== 'GET' || !Object.hasOwn(overrides, path)) return null;
        return { status: 200, body: fontHtml({ lang: path.startsWith('/tr') ? 'tr' : 'en', classes: overrides[path], links: ['/_next/static/css/site.css'] }) };
    };
    await t.test('defined classes pass', async () => {
        const server = await serveRoot(fontPages({ '/': ['__variable_170ff8'], '/tr/faq': ['__variable_170ff8'] }));
        try {
            const result = await runRootSmoke({
                origins: [server.origin],
                browserRunner: async () => ({ channel: 'fixture', routes: ['/', '/tr'] }),
            });
            assert.deepEqual(result.origins[0].font_classes, {
                ...Object.fromEntries(ROOT_PUBLIC_PAGES.map((path) => [path, 0])),
                '/': 1,
                '/tr/faq': 1,
            });
        } finally {
            await server.close();
        }
    });
    await t.test('an undefined class on a form page fails', async () => {
        const server = await serveRoot(fontPages({ '/': ['__variable_170ff8'], '/tr/apply': ['__variable_4fa899'] }));
        try {
            await assert.rejects(runRootSmoke({
                origins: [server.origin],
                browserRunner: async () => ({ channel: 'fixture', routes: ['/', '/tr'] }),
            }), /release_smoke_font_class_undefined path=\/tr\/apply classes=__variable_4fa899/);
        } finally {
            await server.close();
        }
    });
});

test('V2 Preview checks Studio, tickets and Discover before serving the new web build', async () => {
    const site = fontSmokeSite();
    const input = { ...fontSmokeInput(fontSmokeFetch({ ...site, seen: [] })), previewV2: true };
    await assert.rejects(runReleaseSmoke(input), /release_smoke_web_studio_status_404/);
    Object.assign(site.pages, { '/studio': 'Studio', '/tickets': 'Tickets', '/discover': 'Discover' });
    await runReleaseSmoke(input);
    delete site.pages['/tickets'];
    await assert.rejects(runReleaseSmoke(input), /release_smoke_web_tickets_status_404/);
});
