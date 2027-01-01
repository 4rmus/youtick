import { KeyPair } from 'near-api-js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { STREAM_PROFILE } from '../../../protocol/paid-media-v1/stream';
import target from '../../../protocol/youtick-market-v2/direct-testnet.json';
import handler, { StreamControl, type Env } from './index';
import { STREAM_TEST_VALUES as V } from './stream-test-fixtures';
import {
    controlNamespace, createState, createStreamKeys, rpcValue,
    streamBackend, streamEnv, streamVideo, verifiedClaims, type StreamKeys,
} from './stream-test-harness';

let keys: StreamKeys;
beforeAll(async () => { keys = await createStreamKeys(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const { market: CONTRACT_ID, webOrigin: ORIGIN } = target;
const bridge = 'https://bridge.test';
const creator = 'a'.repeat(64);
const endpoint = bridge + '/v3/studio-playback-tokens';

async function setup(overrides: Partial<Env> = {}, video: Record<string, unknown> = {}) {
    const signer = KeyPair.fromRandom('ed25519');
    const publicKey = signer.getPublicKey().toString();
    // The creator stays stable after a key rotation and is not the hash of this signer.
    const publication = { ...STREAM_PROFILE, creator_id: creator, publication_id: 'film', generation: 2,
        availability: 'ACTIVE', playback_id: V.UID };
    const backend = await streamBackend(keys, { video: await streamVideo('video-ready.json', video) });
    const views: string[] = [];
    const values: Record<string, unknown> = {
        resolve_studio_creator: creator, get_publication: publication,
        is_direct_studio_job: true, get_governance_state: { bridge_frozen: false, new_purchases_paused: true },
    };
    backend.state.rpc = body => {
        const method = String(body.params.method_name);
        const args = JSON.parse(atob(String(body.params.args_base64)));
        views.push(method);
        if (body.method !== 'query' || body.params.account_id !== CONTRACT_ID
            || (body.params.finality !== 'final' && body.params.block_id !== '1'.repeat(32))
            || (method === 'resolve_studio_creator' && args.creator_public_key !== publicKey)
            || (method === 'get_publication' && args.publication_id !== 'film')
            || (method === 'is_direct_studio_job' && args.job_id !== 'film')) return rpcValue(null);
        return rpcValue(values[method] ?? null);
    };
    vi.stubGlobal('fetch', backend.fetch);
    const env = streamEnv(keys, {
        MARKET_CONTRACT_ID: target.market, NEAR_OPERATOR_ACCOUNT_ID: target.bridge, ALLOWED_ORIGINS: target.webOrigin,
        VIDEO_ENVIRONMENT: 'v2-testnet', DIRECT_LOGIN_ENABLED: 'true', MEDIA_WEBHOOK_QUEUE_ENABLED: 'false',
        STREAM_WEBHOOK_SECRET: undefined, DIRECT_STREAM_EVENTS_ENABLED: 'true', DIRECT_STREAM_SUBSCRIPTION_ID: 'd'.repeat(32),
        ...overrides,
    });
    const control = new StreamControl(createState().state, env);
    const requests = controlNamespace({ operator: request => control.fetch(request) });
    env.STREAM_CONTROL = requests.namespace;
    const sign = (expiry = Date.now() + 60_000, target = bridge, origin = ORIGIN) => {
        const nonce = crypto.randomUUID().replaceAll('-', '');
        const message = ['youtick.studio.v1', 'testnet', CONTRACT_ID, 'playback', creator,
            JSON.stringify([target, origin, 'film', 2, nonce, expiry])].join('\n');
        const signature = btoa(String.fromCharCode(...signer.sign(new TextEncoder().encode(message)).signature));
        return { creator, creator_public_key: publicKey, publication: 'film', generation: 2, nonce, expires_at_ms: expiry, signature };
    };
    const call = (body: object = sign(), origin = ORIGIN) => handler.fetch(new Request(endpoint, {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }), env);
    return { values, views, call, sign, env, publication, backend, controls: requests.operatorCalls };
}

describe('Direct Studio playback', () => {
    it.each(['ACTIVE', 'SALES_SUSPENDED'])('plays %s without a ticket, sale or first watch and rejects replays', async status => {
        const run = await setup();
        run.publication.availability = status;
        const request = run.sign();
        const results = await Promise.all([run.call(request), run.call(request)]);
        expect(results.map(r => r.status).sort()).toEqual([200, 403]);
        const response = results.find(r => r.ok)!;
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN);
        const body = await response.json<Record<string, string>>();
        const claims = await verifiedClaims(keys, body.token);
        expect(claims?.sub).toBe(V.UID);
        expect(Number(body.expires_at_ms) - Date.now()).toBeLessThanOrEqual(180_000);
        expect(Number(body.expires_at_ms)).toBeGreaterThan(Date.now());
        expect((await run.call()).status).toBe(200);
        expect(new Set(run.views)).toEqual(new Set(Object.keys(run.values)));
        expect(run.controls.every(r => new URL(r.url).pathname === '/internal/studio-playback-nonce')).toBe(true);
    });

    it('binds the signature to the purpose, work, generation, origin, Bridge, expiry and nonce', async () => {
        const { call, sign, views } = await setup();
        const signed = sign();
        for (const invalid of [{ ...signed, publication: 'other' }, { ...signed, generation: 3 },
            { ...signed, creator: 'b'.repeat(64) }, { ...signed, nonce: 'b'.repeat(32) },
            { ...signed, expires_at_ms: signed.expires_at_ms + 500 }, { ...signed, ticket_id: 'a'.repeat(64) },
            sign(Date.now() - 1), sign(Date.now() + 600_000), sign(undefined, 'https://wrong.test'),
            sign(undefined, bridge, 'https://other.test')]) {
            expect((await call(invalid)).status).toBeGreaterThanOrEqual(400);
        }
        expect((await call(signed, 'https://other.test')).status).toBe(403);
        expect(views).toEqual([]);
    });

    it('rejects other owners, rotated keys, takedowns, frozen Bridge, legacy jobs and unprotected video', async () => {
        const { call, values, publication } = await setup();
        for (const changes of [{ resolve_studio_creator: null }, { resolve_studio_creator: 'b'.repeat(64) },
            { is_direct_studio_job: false }, { get_governance_state: { bridge_frozen: true } },
            ...[{ availability: 'TAKEDOWN' }, { creator_id: 'b'.repeat(64) }, { generation: 3 },
                { publication_id: 'another' }, { profile_config_sha256: 'c'.repeat(64) }]
                .map(fields => ({ get_publication: { ...publication, ...fields } }))]) {
            const saved = { ...values };
            Object.assign(values, changes);
            expect((await call()).status).toBe(403);
            Object.assign(values, saved);
        }
        const unsafe = await setup({}, { requireSignedURLs: false });
        expect((await unsafe.call()).status).toBe(403);
    });

    it.each(['rotation', 'takedown'])('checks again after a %s during provider verification', async change => {
        const run = await setup();
        vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
            const result = await run.backend.fetch(...args);
            if (String(args[0]).includes('/stream/')) {
                if (change === 'rotation') run.values.resolve_studio_creator = null;
                else run.publication.availability = 'TAKEDOWN';
            }
            return result;
        });
        expect((await run.call()).status).toBe(403);
    });

    it('fails closed when the second final read does not match the pinned block', async () => {
        const run = await setup();
        const original = run.backend.state.rpc!;
        let reads = 0;
        run.backend.state.rpc = body => {
            if (body.params.method_name === 'get_publication' && ++reads === 2) {
                return Response.json({ result: { block_hash: '2'.repeat(32),
                    result: Array.from(new TextEncoder().encode(JSON.stringify(run.publication))) } });
            }
            return original(body);
        };
        const response = await run.call();
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'playback_authorization_unavailable' });
    });

    it('honors the existing playback switches, environment restriction, CORS and rate limit', async () => {
        const { call, env, views } = await setup();
        expect((await handler.fetch(new Request(endpoint, { method: 'OPTIONS', headers: { Origin: ORIGIN } }), env)).status).toBe(204);
        for (const change of [{ MEDIA_PLAYBACK_ISSUANCE_ENABLED: 'false' }, { MEDIA_PLAYBACK_V3_ENABLED: 'false' },
            { MEDIA_BRIDGE_ENABLED: 'false' }, { DIRECT_LOGIN_ENABLED: 'false' }, { NEAR_NETWORK: 'mainnet' },
            { VIDEO_ENVIRONMENT: undefined }, { STREAM_CONTROL: undefined }]) {
            const original = { ...env };
            Object.assign(env, change);
            expect((await call()).ok).toBe(false);
            Object.assign(env, original);
        }
        env.PUBLIC_BETA_RATE_LIMITER = { limit: async () => ({ success: false }) } as RateLimit;
        expect((await call()).status).toBe(429);
        expect(views).toEqual([]);
    });
});
