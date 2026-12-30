import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../../../protocol/youtick-market-v2/golden-vectors.json';
import { NEAR_AUTH_PROVIDERS } from '@/lib/near-auth/config';
import type { OidcEnvironment, PopupLike } from '@/lib/near-auth/oidc';
import type { V2Config } from '@/lib/v2/config';

vi.unmock('near-api-js');
vi.mock('next/image', () => ({ default: () => null }));

const mediaConfig = vi.hoisted(() => ({ profile: 'off' as 'off' | 'stream', streamCustomerCode: '' }));
const near = vi.hoisted(() => ({ viewContract: vi.fn(), query: vi.fn() }));
const intent = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock('@/lib/near', () => ({ getProvider: () => ({ query: near.query }), viewContract: near.viewContract }));
vi.mock('tus-js-client', () => ({ Upload: class {} }));
vi.mock('@/lib/constants', () => ({
    APP_CONFIG: { publicAppUrl: 'https://app.youtick.net', mediaBridgeUrl: 'https://bridge.youtick.net' },
    MEDIA_UPLOAD_POLICY: { paidSourceMaxBytes: 20_000_000_000, mediaTusChunkBytes: 32 * 1024 * 1024 },
    GAS_CONSTANTS: { mediumGas: 100_000_000_000_000n },
    NEAR_CONFIG: { marketContractId: 'market-v2.youtick.testnet', usdcContractId: 'usdc.fakes.testnet' },
    NEAR_NETWORK: 'testnet',
    V2_MEDIA_CONFIG: mediaConfig,
}));
vi.mock('@/lib/media-upload', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/media-upload')>();
    return { ...actual, requestMediaUploadIntent: intent.request };
});

import { mediaUploadFeeUsdc, fingerprintMediaSource, loadMediaJobSessionKey, persistMediaJobSessionKey, writeMediaUploadDraft } from '@/lib/media-upload';
import {
    authorizeV2PaidJob, awaitV2Publication, bridgeStatusProbe, buildUploadMessage, prepareV2UploadResume, PROCESSING_POLL_MS, PROCESSING_PROBE_EVERY,
    PROFILE_ID, UPLOAD_GAS, UPLOAD_KEY_DEPOSIT, UploadError, uploadDelegateBytes, uploadKeyDelegateBytes, STREAM_PROCESSING_WAIT_MS,
} from '@/lib/v2/upload';
import { KeyPair } from 'near-api-js';

it.each([
    [1, '5000000'], [10_000_000_000, '5000000'], [10_000_000_001, '5500000'],
    [10_500_000_000, '5500000'], [11_000_000_000, '5500000'], [11_000_000_001, '6000000'], [20_000_000_000, '10000000'],
])('charges each started GB beyond ten for %i bytes', (bytes, fee) => {
    expect(mediaUploadFeeUsdc(bytes)).toBe(fee);
});

const upload = vectors.upload;
const MARKET = vectors.fixture.contract_id;
const USDC = vectors.fixture.usdc_contract_id;
const config: V2Config = {
    auth: { network: 'testnet', clientId: 'client-1', provider: NEAR_AUTH_PROVIDERS.testnet! },
    marketContractId: MARKET, gateAccountId: 'ckd-gate.testnet', relayerUrl: 'https://relayer.test', bridgeUrl: 'https://bridge.youtick.net',
    paymentServiceUrl: null,
};
const session = { accountId: upload.creator_id, publicKey: upload.creator_public_key };
// Stored job keys are rejected once expired, so the clock is the real one.
const NOW = Date.now();

describe('upload delegates against the protocol vectors', () => {
    it('builds the create_paid_job message and the fee delegate byte for byte', () => {
        const msg = buildUploadMessage({
            jobId: upload.msg.job_id, title: upload.msg.title, priceUsdc: upload.msg.price_usdc, expectedSourceBytes: upload.msg.expected_source_bytes,
            profileConfigSha256: upload.msg.profile_config_sha256, uploadPublicKey: upload.msg.upload_public_key, uploadKeyExpiresAtMs: upload.msg.upload_key_expires_at_ms,
        });
        expect(msg).toBe(upload.ft_transfer_call_args.msg);
        // Market V2 uses the provider-neutral profile id, not V1's paid-media-livepeer-v1.
        expect(PROFILE_ID).toBe('paid-media-v1');
        expect(JSON.parse(msg).profile_id).toBe(PROFILE_ID);
        expect(upload.msg.profile_id).toBe(PROFILE_ID);
        const vector = upload.delegate;
        const bytes = uploadDelegateBytes({
            senderId: vector.sender_id, publicKey: vector.public_key, usdcContractId: vector.receiver_id, args: vector.args,
            nonce: BigInt(vector.nonce), maxBlockHeight: BigInt(vector.max_block_height),
        });
        expect(Buffer.from(bytes).toString('base64')).toBe(vector.bytes_base64);
        expect(UPLOAD_GAS).toBe(BigInt(vector.gas));
    });

    it('builds the replace_upload_key delegate byte for byte', () => {
        const vector = upload.replace_upload_key.delegate;
        const bytes = uploadKeyDelegateBytes({
            senderId: vector.sender_id, publicKey: vector.public_key, marketContractId: vector.receiver_id, args: vector.args,
            nonce: BigInt(vector.nonce), maxBlockHeight: BigInt(vector.max_block_height),
        });
        expect(Buffer.from(bytes).toString('base64')).toBe(vector.bytes_base64);
        expect(UPLOAD_KEY_DEPOSIT).toBe(BigInt(vector.deposit_yocto));
    });

    it('refuses what Market V2 refuses', () => {
        const base = {
            jobId: upload.msg.job_id, title: upload.msg.title, priceUsdc: upload.msg.price_usdc, expectedSourceBytes: upload.msg.expected_source_bytes,
            profileConfigSha256: upload.msg.profile_config_sha256, uploadPublicKey: upload.msg.upload_public_key, uploadKeyExpiresAtMs: upload.msg.upload_key_expires_at_ms,
        };
        expect(() => buildUploadMessage({ ...base, title: ' \n ' })).toThrow('invalid_title');
        expect(() => buildUploadMessage({ ...base, title: 'ş'.repeat(101) })).toThrow('invalid_title');
        expect(() => buildUploadMessage({ ...base, priceUsdc: '4999999' })).toThrow('invalid_ticket_price');
        expect(() => buildUploadMessage({ ...base, expectedSourceBytes: '20000000001' })).toThrow('source_limit_exceeded');
    });
});

class FakePopup implements PopupLike {
    closed = false;
    location = { href: 'about:blank' };
    close() { this.closed = true; }
}

const UPLOAD_ID = 'cd'.repeat(32);
const LEGACY_HASH = '96197f502ab9777df0e1c1360803461c3f7e2809495ad575bfe338bc69f5bf77';
const STREAM_PROFILE_HASH = '1128da32be3187c804326ef68a3c4c5344b47fc956a09ee88f8c0779ea5f4c64';

function harness(options: {
    relayer?: Array<[number, unknown]>; job?: (reads: number) => unknown; health?: unknown; healthStatus?: number;
} = {}) {
    const popup = new FakePopup();
    let listener: ((event: { origin: string; data: unknown; source?: unknown }) => void) | null = null;
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const relayer = [...(options.relayer ?? [
        [202, { uploadId: UPLOAD_ID, state: 'signing', txHash: null }],
        [200, { uploadId: UPLOAD_ID, state: 'submitted', txHash: 'h' }],
    ])];
    const health: unknown[] = [];
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).endsWith('/__health')) {
            health.push(init?.method);
            if (options.health instanceof Error) throw options.health;
            return Response.json(options.health ?? { streamConfigured: true, newUploadReady: true }, { status: options.healthStatus ?? 200 });
        }
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push({ url: String(url), body });
        if (String(url).endsWith('/oauth/token')) return Response.json({ access_token: 'signing-token', id_token: 'id' });
        const [status, value] = relayer.shift() ?? [500, {}];
        return Response.json(value, { status });
    }) as unknown as typeof fetch;
    const oidc: OidcEnvironment = {
        addMessageListener(next) { listener = next; return () => { listener = null; }; },
        fetch: fetcher,
        randomBytes: (length) => new Uint8Array(length).fill(9),
        sha256: async (data) => new Uint8Array(createHash('sha256').update(data).digest()),
        setInterval: () => 1,
        clearInterval: () => undefined,
    };
    let reads = 0;
    const view = vi.fn(async () => { reads += 1; return (options.job ? options.job(reads) : null) as never; });
    const accessKey = vi.fn(async () => ({ nonce: 7n, blockHeight: 1_000n }));
    const deps = { view, accessKey, fetch: fetcher, sleep: async () => undefined, now: () => NOW, oidc, randomNonce: () => 'n' };
    const approve = () => void vi.waitFor(() => expect(popup.location.href).not.toBe('about:blank'), { timeout: 2_000 }).then(() => {
        const state = new URL(popup.location.href).searchParams.get('state');
        listener?.({ origin: new URL(config.auth.provider!.issuer).origin, source: popup, data: { type: 'authorization_response', response: { state, code: 'code' } } });
    }, () => undefined);
    return { popup, requests, view, deps, approve, health, accessKey };
}

const file = new File([new Uint8Array(1_024)], 'clip.mp4', { type: 'video/mp4', lastModified: 1 });
const JOB = 'lp-0f8c2a4e-5b6d-4c7e-8f90-a1b2c3d4e5f6';

beforeEach(() => { sessionStorage.clear(); localStorage.clear(); intent.request.mockReset(); mediaConfig.profile = 'stream'; });

describe('NEAR Auth upload fee', () => {
    it.each([
        [MARKET, 2_000_000_000, '5000000'],
        ['v2-market-261215.youtick-dev-v3.testnet', 6_589_339, '5000000'],
        ['v2-market-261215.youtick-dev-v3.testnet', 10_000_000_001, '5500000'],
    ] as const)('approves and relays the exact upload amount on %s for %i bytes', async (marketContractId, bytes, amount) => {
        let uploadKey = '';
        const h = harness({ job: (reads) => (reads >= 3 ? { job_id: JOB, creator_id: session.accountId, profile_id: PROFILE_ID, profile_config_sha256: STREAM_PROFILE_HASH, status: 'Authorized', upload_public_key: uploadKey } : null) });
        const beforeFeeRelay = vi.fn(() => {
            expect(h.requests.some((request) => request.url.endsWith('/oauth/token'))).toBe(true);
            expect(h.requests.some((request) => request.url.endsWith('/v1/uploads'))).toBe(false);
        });
        const pending = authorizeV2PaidJob({
            config: { ...config, marketContractId }, usdcContractId: USDC, session, jobId: JOB,
            title: 'Stüdyo kaydı', priceUsdc: '5000000', expectedSourceBytes: bytes,
            popup: h.popup, redirectUri: 'https://youtick.test', deps: { ...h.deps, beforeFeeRelay },
        });
        pending.catch(() => undefined);
        await vi.waitFor(() => { const key = loadMediaJobSessionKey(session.accountId, JOB); expect(key).not.toBeNull(); uploadKey = key!.keyPair.getPublicKey().toString(); });
        expect(beforeFeeRelay).not.toHaveBeenCalled();
        h.approve();
        expect(await pending).toEqual({ publicKey: uploadKey, profileConfigSha256: STREAM_PROFILE_HASH });
        expect(beforeFeeRelay).toHaveBeenCalledTimes(1);
        const relay = h.requests.find((request) => request.url === 'https://relayer.test/v1/uploads')!;
        const args = relay.body.args as { receiver_id: string; amount: string; msg: string };
        expect(args.receiver_id).toBe(marketContractId);
        expect(args.amount).toBe(amount);
        expect(JSON.parse(args.msg)).toMatchObject({ action: 'create_paid_job', job_id: JOB, title: 'Stüdyo kaydı', price_usdc: '5000000', upload_public_key: uploadKey });
        expect(relay.body).toMatchObject({ nonce: '8', max_block_height: '1600' });
        // The approval carried exactly the bytes the relayer rebuilds.
        const approvedBytes = new URL(h.popup.location.href).searchParams.get('delegateAction')!.split(',').map(Number);
        const expected = uploadDelegateBytes({ senderId: session.accountId, publicKey: session.publicKey, usdcContractId: USDC, args, nonce: 8n, maxBlockHeight: 1_600n });
        expect(approvedBytes).toEqual(Array.from(expected));
        expect(h.requests.at(-1)).toEqual({ url: 'https://relayer.test/v1/uploads/status', body: { upload_id: UPLOAD_ID } });
        expect(h.popup.closed).toBe(true);
    });

    it('reuses an authorized job with this key under its on-chain hash, and sends to resume when the key is lost', async () => {
        const keyPair = KeyPair.fromRandom('ed25519');
        persistMediaJobSessionKey(session.accountId, JOB, keyPair, String(NOW + 60_000));
        const same = harness({ job: () => ({ job_id: JOB, creator_id: session.accountId, profile_id: PROFILE_ID, profile_config_sha256: STREAM_PROFILE_HASH, status: 'Authorized', upload_public_key: keyPair.getPublicKey().toString() }) });
        await expect(authorizeV2PaidJob({
            config, usdcContractId: USDC, session, jobId: JOB, title: 'x', priceUsdc: '5000000', expectedSourceBytes: 1_024,
            popup: same.popup, redirectUri: 'https://youtick.test', deps: same.deps,
        })).resolves.toEqual({ publicKey: keyPair.getPublicKey().toString(), profileConfigSha256: STREAM_PROFILE_HASH });
        expect(same.requests).toEqual([]);
        expect(same.popup.closed).toBe(true);

        const lost = harness({ job: () => ({ job_id: JOB, creator_id: session.accountId, profile_id: PROFILE_ID, profile_config_sha256: STREAM_PROFILE_HASH, status: 'Authorized', upload_public_key: 'ed25519:other' }) });
        await expect(authorizeV2PaidJob({
            config, usdcContractId: USDC, session, jobId: JOB, title: 'x', priceUsdc: '5000000', expectedSourceBytes: 1_024,
            popup: lost.popup, redirectUri: 'https://youtick.test', deps: lost.deps,
        })).rejects.toThrow('media_resume_required');
        const foreign = harness({ job: () => ({ job_id: JOB, creator_id: 'b'.repeat(64), status: 'Authorized', upload_public_key: 'ed25519:other' }) });
        await expect(authorizeV2PaidJob({
            config, usdcContractId: USDC, session, jobId: JOB, title: 'x', priceUsdc: '5000000', expectedSourceBytes: 1_024,
            popup: foreign.popup, redirectUri: 'https://youtick.test', deps: foreign.deps,
        })).rejects.toThrow('media_paid_job_conflict');
    });

    it('reports relayer refusals by code and treats job_exists as paid', async () => {
        const refused = harness({ relayer: [[409, { error: 'insufficient_balance' }]] });
        const pending = authorizeV2PaidJob({
            config, usdcContractId: USDC, session, jobId: JOB, title: 'x', priceUsdc: '5000000', expectedSourceBytes: 1_024,
            popup: refused.popup, redirectUri: 'https://youtick.test', deps: refused.deps,
        });
        pending.catch(() => undefined);
        refused.approve();
        await expect(pending).rejects.toThrow('insufficient_balance');
        expect(refused.popup.closed).toBe(true);

        sessionStorage.clear();
        let key = '';
        const exists = harness({
            relayer: [[409, { error: 'job_exists' }]],
            job: (reads) => (reads >= 2 ? { job_id: JOB, creator_id: session.accountId, profile_id: PROFILE_ID, profile_config_sha256: STREAM_PROFILE_HASH, status: 'Authorized', upload_public_key: key } : null),
        });
        const paid = authorizeV2PaidJob({
            config, usdcContractId: USDC, session, jobId: JOB, title: 'x', priceUsdc: '5000000', expectedSourceBytes: 1_024,
            popup: exists.popup, redirectUri: 'https://youtick.test', deps: exists.deps,
        });
        paid.catch(() => undefined);
        await vi.waitFor(() => { const stored = loadMediaJobSessionKey(session.accountId, JOB); expect(stored).not.toBeNull(); key = stored!.keyPair.getPublicKey().toString(); });
        exists.approve();
        expect(await paid).toEqual({ publicKey: key, profileConfigSha256: STREAM_PROFILE_HASH });
        expect(exists.requests.filter((request) => request.url.endsWith('/v1/uploads/status'))).toEqual([]);
    });
});

describe('media profile selector', () => {
    const STREAM_HASH = '1128da32be3187c804326ef68a3c4c5344b47fc956a09ee88f8c0779ea5f4c64';

    async function pay(h: ReturnType<typeof harness>, state: { key: string }) {
        let uploadKey = '';
        const pending = authorizeV2PaidJob({
            config, usdcContractId: USDC, session, jobId: JOB, title: 'Clip', priceUsdc: '5000000', expectedSourceBytes: 1_024,
            popup: h.popup, redirectUri: 'https://youtick.test', deps: h.deps,
        });
        pending.catch(() => undefined);
        await vi.waitFor(() => { const key = loadMediaJobSessionKey(session.accountId, JOB); expect(key).not.toBeNull(); uploadKey = key!.keyPair.getPublicKey().toString(); state.key = uploadKey; });
        h.approve();
        await pending;
        const relay = h.requests.find((request) => request.url === 'https://relayer.test/v1/uploads')!;
        return { msg: (relay.body.args as { msg: string }).msg, uploadKey };
    }

    function confirmedJob(h: { key: string }) {
        return (reads: number) => (reads >= 3 ? { job_id: JOB, creator_id: session.accountId, profile_id: PROFILE_ID, profile_config_sha256: STREAM_PROFILE_HASH, status: 'Authorized', upload_public_key: h.key } : null);
    }

    it('refuses a new legacy upload before authorizing a fee', async () => {
        mediaConfig.profile = 'off';
        const h = harness({});
        await expect(authorizeV2PaidJob({
            config, usdcContractId: USDC, session, jobId: JOB, title: 'Clip', priceUsdc: '5000000', expectedSourceBytes: 1_024,
            popup: h.popup, redirectUri: 'https://youtick.test', deps: h.deps,
        })).rejects.toThrow('media_provider_not_ready');
        expect(h.accessKey).not.toHaveBeenCalled();
        expect(h.requests).toEqual([]);
        expect(h.popup.closed).toBe(true);
    });

    it('pays a stream job under the Stream descriptor hash after /__health reports Stream configured', async () => {
        const state = { key: '' };
        const h = harness({ job: (reads) => confirmedJob(state)(reads), health: { status: 'ok', streamConfigured: true, newUploadReady: true } });
        const run = pay(h, state);
        const { msg } = await run;
        expect(JSON.parse(msg)).toMatchObject({ profile_id: 'paid-media-v1', profile_config_sha256: STREAM_HASH });
        expect(Object.keys(JSON.parse(msg))).toEqual(['action', 'job_id', 'title', 'price_usdc', 'expected_source_bytes', 'profile_id',
            'profile_config_sha256', 'upload_public_key', 'upload_key_expires_at_ms']);
        expect(h.health).toEqual(['GET']);
    });

    it.each([
        ['flag absent', { status: 'ok', newUploadReady: true }, 200],
        ['flag false', { status: 'ok', streamConfigured: false, newUploadReady: true }, 200],
        ['flag truthy but not true', { status: 'ok', streamConfigured: 'true', newUploadReady: true }, 200],
        ['new uploads disabled', { status: 'ok', streamConfigured: true, newUploadReady: false }, 200],
        ['health refused', { status: 'error', streamConfigured: true }, 503],
        ['health unreachable', new TypeError('Failed to fetch'), 200],
    ])('stops a stream upload before any approval or fee when %s', async (_name, health, healthStatus) => {
        const h = harness({ health, healthStatus });
        await expect(authorizeV2PaidJob({
            config, usdcContractId: USDC, session, jobId: JOB, title: 'Clip', priceUsdc: '5000000', expectedSourceBytes: 1_024,
            popup: h.popup, redirectUri: 'https://youtick.test', deps: h.deps,
        })).rejects.toThrow('media_provider_not_ready');
        expect(h.requests).toEqual([]);
        expect(h.accessKey).not.toHaveBeenCalled();
        expect(h.popup.location.href).toBe('about:blank');
        expect(h.popup.closed).toBe(true);
    });

    it('allows up to 30 minutes for Stream processing', () => {
        expect(STREAM_PROCESSING_WAIT_MS).toBe(30 * 60 * 1000);
    });

    it('resumes with the hash the chain job was paid under', async () => {
        writeMediaUploadDraft(session.accountId, {
            schema: 'youtick.stream-ui-draft.v2', stage: 'authorized', jobId: JOB, title: 'x', price: '5', sourceBytes: file.size,
            sourceName: file.name, sourceLastModified: file.lastModified, sourceFingerprintSha256: await fingerprintMediaSource(file),
        });
        const keyPair = KeyPair.fromRandom('ed25519');
        persistMediaJobSessionKey(session.accountId, JOB, keyPair, String(NOW + 60_000));
        const h = harness({ job: () => ({
            job_id: JOB, creator_id: session.accountId, profile_id: PROFILE_ID, profile_config_sha256: STREAM_PROFILE_HASH, status: 'Authorized', upload_public_key: keyPair.getPublicKey().toString(),
            upload_key_expires_at_ms: String(NOW + 60_000),
        }) });
        intent.request.mockResolvedValue({ job_id: JOB, generation: 1, state: 'PROCESSING' });
        await prepareV2UploadResume({ config, session, jobId: JOB, file, popup: h.popup, redirectUri: 'https://youtick.test', deps: h.deps });
        expect(intent.request).toHaveBeenCalledWith(expect.objectContaining({ profileId: 'paid-media-v1', profileConfigSha256: STREAM_HASH }));
        // Resuming takes no fee, so the selector and /__health play no part.
        expect(h.health).toEqual([]);
    });
});

describe('NEAR Auth upload resume', () => {
    async function draft() {
        writeMediaUploadDraft(session.accountId, {
            schema: 'youtick.stream-ui-draft.v2', stage: 'authorized', jobId: JOB, title: 'x', price: '5', sourceBytes: file.size,
            sourceName: file.name, sourceLastModified: file.lastModified, sourceFingerprintSha256: await fingerprintMediaSource(file),
        });
    }

    it('rejects a retired profile before attempting a new key approval or contacting the Bridge', async () => {
        await draft();
        const h = harness({ job: () => ({
            job_id: JOB, creator_id: session.accountId, status: 'Authorized', profile_id: PROFILE_ID, profile_config_sha256: LEGACY_HASH,
        }) });
        await expect(prepareV2UploadResume({ config, session, jobId: JOB, file, popup: h.popup, redirectUri: 'https://youtick.test', deps: h.deps }))
            .rejects.toThrow('media_paid_job_conflict');
        expect(intent.request).not.toHaveBeenCalled();
        expect(h.requests).toHaveLength(0);
    });

    it('replaces a lost upload key through the relayer before asking the Bridge to resume', async () => {
        await draft();
        let replacement = '';
        const h = harness({
            job: (reads) => ({ job_id: JOB, creator_id: session.accountId, profile_id: PROFILE_ID, profile_config_sha256: STREAM_PROFILE_HASH, status: 'Authorized', upload_public_key: reads >= 3 ? replacement : 'ed25519:old', upload_key_expires_at_ms: String(NOW + 60_000) }),
        });
        intent.request
            .mockResolvedValueOnce({ job_id: JOB, generation: 1, state: 'UPLOADING' })
            .mockResolvedValueOnce({ schema: 'youtick.livepeer-upload-intent.v2', job_id: JOB, created: false });
        const pending = prepareV2UploadResume({ config, session, jobId: JOB, file, popup: h.popup, redirectUri: 'https://youtick.test', deps: h.deps });
        pending.catch(() => undefined);
        await vi.waitFor(() => { const stored = loadMediaJobSessionKey(session.accountId, JOB); expect(stored).not.toBeNull(); replacement = stored!.keyPair.getPublicKey().toString(); });
        h.approve();
        await expect(pending).resolves.toMatchObject({ job_id: JOB });
        const relay = h.requests.find((request) => request.url === 'https://relayer.test/v1/upload-keys')!;
        expect(relay.body.args).toEqual({ job_id: JOB, new_public_key: replacement, expires_at_ms: String(NOW + 24 * 60 * 60 * 1000) });
        // The V2 Bridge has no `recovery: 'resume'`: the state is read first, then the plain intent renews the lease.
        expect(intent.request).toHaveBeenCalledTimes(2);
        expect(intent.request).toHaveBeenNthCalledWith(1, expect.objectContaining({ jobId: JOB, recovery: 'reconcile', expectedSourceBytes: file.size }));
        expect(intent.request).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ recovery: expect.anything() }));
        // The Bridge compares the intent body's profile_id with the chain job's (paid-media-v1).
        for (const [call] of intent.request.mock.calls) expect(call).toMatchObject({ profileId: 'paid-media-v1' });
    });

    it.each(['provider_recovery_not_ready', 'AUTHORIZED', 'LEASED', 'provider_create_ambiguous', 'rpc_unavailable'])(
        'only starts a missing or unallocated Stream upload on resume (%s)', async (state) => {
            await draft();
            const key = KeyPair.fromRandom('ed25519');
            const expiry = String(NOW + 60_000);
            persistMediaJobSessionKey(session.accountId, JOB, key, expiry);
            const h = harness({ job: () => ({
                job_id: JOB, creator_id: session.accountId, profile_id: PROFILE_ID, profile_config_sha256: STREAM_PROFILE_HASH,
                status: 'Authorized', upload_public_key: key.getPublicKey().toString(), upload_key_expires_at_ms: expiry,
            }) });
            if (state === 'AUTHORIZED' || state === 'LEASED') intent.request.mockResolvedValueOnce({ job_id: JOB, generation: 1, state });
            else intent.request.mockRejectedValueOnce(new Error(state));
            intent.request.mockResolvedValueOnce({ job_id: JOB, generation: 1, created: true });
            const resume = prepareV2UploadResume({ config, session, jobId: JOB, file, popup: h.popup, redirectUri: 'https://youtick.test', deps: h.deps });
            if (state === 'provider_create_ambiguous' || state === 'rpc_unavailable') {
                await expect(resume).rejects.toThrow(state);
                expect(intent.request).toHaveBeenCalledTimes(1);
            } else {
                await expect(resume).resolves.toMatchObject({ job_id: JOB, created: true });
                const [probe, create] = intent.request.mock.calls;
                expect(probe[0]).toEqual({ ...create[0], recovery: 'reconcile' });
                expect(create[0]).toMatchObject({ accountId: session.accountId, jobId: JOB, generation: 1 });
                expect(create[0]).not.toHaveProperty('recovery');
            }
            expect(h.requests).toEqual([]);
        },
    );

    it('needs no approval when this tab still holds the job key', async () => {
        await draft();
        const keyPair = KeyPair.fromRandom('ed25519');
        persistMediaJobSessionKey(session.accountId, JOB, keyPair, String(NOW + 60_000));
        const h = harness({ job: () => ({ job_id: JOB, creator_id: session.accountId, profile_id: PROFILE_ID, profile_config_sha256: STREAM_PROFILE_HASH, status: 'Authorized', upload_public_key: keyPair.getPublicKey().toString(), upload_key_expires_at_ms: String(NOW + 60_000) }) });
        intent.request.mockResolvedValue({ job_id: JOB, generation: 1, state: 'PROCESSING' });
        await expect(prepareV2UploadResume({ config, session, jobId: JOB, file, popup: h.popup, redirectUri: 'https://youtick.test', deps: h.deps }))
            .resolves.toEqual({ job_id: JOB, generation: 1, state: 'PROCESSING' });
        // Past the upload, the Bridge is not asked for an intent again.
        expect(intent.request).toHaveBeenCalledTimes(1);
        expect(h.requests).toEqual([]);
        expect(h.popup.closed).toBe(true);
        const published = harness({ job: () => ({ job_id: JOB, creator_id: session.accountId, status: 'Published', upload_public_key: 'ed25519:old', upload_key_expires_at_ms: '1' }) });
        await expect(prepareV2UploadResume({ config, session, jobId: JOB, file, popup: published.popup, redirectUri: 'https://youtick.test', deps: published.deps }))
            .rejects.toBeInstanceOf(UploadError);
    });
});

describe('processing wait', () => {
    const chainJob = { job_id: JOB, creator_id: session.accountId, status: 'Authorized' as const, upload_public_key: 'ed25519:k', profile_config_sha256: STREAM_PROFILE_HASH };
    const publication = { publication_id: JOB } as never;
    function wait(options: { progress: (poll: number) => unknown; probe: (job: unknown) => Promise<unknown>; waitMs?: number; probeEvery?: number }) {
        let polls = 0;
        const slept: number[] = [];
        const readProgress = vi.fn(async () => { polls += 1; return options.progress(polls) as never; });
        const probe = vi.fn(options.probe as never);
        const run = awaitV2Publication({
            accountId: session.accountId, jobId: JOB, waitMs: options.waitMs ?? 10 * PROCESSING_POLL_MS, probe, readProgress,
            sleep: async (ms) => { slept.push(ms); }, probeEvery: options.probeEvery ?? 3,
        });
        return { run, readProgress, probe, slept };
    }

    it('keeps the chain as the only proof of success and asks the Bridge once a minute whether the job ended', async () => {
        expect(PROCESSING_PROBE_EVERY * PROCESSING_POLL_MS).toBe(60_000);
        const w = wait({
            progress: (poll) => ({ job: chainJob, publication: poll >= 5 ? publication : null, expired: false }),
            probe: async () => ({ job_id: JOB, generation: 1, state: 'PROCESSING' }),
        });
        await expect(w.run).resolves.toBeUndefined();
        expect(w.readProgress).toHaveBeenCalledTimes(5);
        expect(w.readProgress).toHaveBeenCalledWith(JOB, session.accountId);
        // Poll 3 is the first probe (probeEvery 3); a healthy answer changes nothing.
        expect(w.probe).toHaveBeenCalledTimes(1);
        expect(w.probe).toHaveBeenCalledWith(chainJob);
        expect(w.slept).toEqual([PROCESSING_POLL_MS, PROCESSING_POLL_MS, PROCESSING_POLL_MS, PROCESSING_POLL_MS]);
    });

    it('ends the wait as soon as the Bridge reports a failed encode or an expired upload, not at the timeout', async () => {
        const failed = wait({
            progress: () => ({ job: chainJob, publication: null, expired: false }),
            probe: async () => ({ job_id: JOB, generation: 1, state: 'PROVIDER_FAILED' }),
        });
        await expect(failed.run).rejects.toMatchObject({ constructor: UploadError, message: 'media_provider_failed' });
        expect(failed.readProgress).toHaveBeenCalledTimes(3);
        const expired = wait({
            progress: () => ({ job: chainJob, publication: null, expired: false }),
            probe: async () => ({ job_id: JOB, generation: 1, state: 'UPLOAD_EXPIRED' }),
        });
        await expect(expired.run).rejects.toThrow('media_upload_expired');
    });

    it('treats a failed chain read or probe as a retry and times out with the job still resumable', async () => {
        let probes = 0;
        const w = wait({
            progress: (poll) => { if (poll % 2 === 0) throw new Error('rpc'); return { job: chainJob, publication: null, expired: false }; },
            probe: async () => { probes += 1; throw new Error('network'); },
            waitMs: 6 * PROCESSING_POLL_MS,
        });
        await expect(w.run).rejects.toThrow('media_processing_timeout');
        expect(w.readProgress).toHaveBeenCalledTimes(6);
        // Probes fall on polls 3 and 6; poll 6 failed on chain, so only poll 3 probed.
        expect(probes).toBe(1);
    });

    it('does not probe before the first chain job is read', async () => {
        const w = wait({ progress: () => { throw new Error('rpc'); }, probe: async () => { throw new Error('unreachable'); }, waitMs: 4 * PROCESSING_POLL_MS });
        await expect(w.run).rejects.toThrow('media_processing_timeout');
        expect(w.probe).not.toHaveBeenCalled();
    });

    it('probes with the intent the Bridge holds and the hash the chain job was paid under', async () => {
        intent.request.mockResolvedValue({ job_id: JOB, generation: 1, state: 'PROCESSING' });
        const fingerprint = await fingerprintMediaSource(file);
        const probe = bridgeStatusProbe({
            accountId: session.accountId, jobId: JOB, expectedSourceBytes: file.size, sourceFingerprintSha256: fingerprint, sourceType: 'mp4', profileConfigSha256: LEGACY_HASH,
        });
        await expect(probe(chainJob)).resolves.toEqual({ job_id: JOB, generation: 1, state: 'PROCESSING' });
        expect(intent.request).toHaveBeenCalledWith({
            accountId: session.accountId, jobId: JOB, generation: 1, expectedSourceBytes: file.size, sourceFingerprintSha256: fingerprint, sourceType: 'mp4',
            profileId: PROFILE_ID, profileConfigSha256: STREAM_PROFILE_HASH, recovery: 'reconcile',
        });
        // A chain job without a hash (none exists on Market V2) falls back to the caller's.
        await probe({ ...chainJob, profile_config_sha256: undefined });
        expect(intent.request).toHaveBeenLastCalledWith(expect.objectContaining({ profileConfigSha256: LEGACY_HASH }));
    });
});

describe('upload refusal copy', () => {
    it('explains the platform-wide reservation budget and capacity without naming the provider', async () => {
        const { uploadErrorMessage } = await import('@/components/v2/UploadForm');
        const { MediaAdmissionDeniedError } = await import('@/lib/media-upload');
        const copy = [
            uploadErrorMessage(new MediaAdmissionDeniedError('reservation_budget', null)),
            uploadErrorMessage(new MediaAdmissionDeniedError('capacity', null)),
            uploadErrorMessage(new Error('provider_admission_closed')),
            uploadErrorMessage(new UploadError('media_provider_not_ready')),
            uploadErrorMessage(new Error('provider_admission_closed'), true),
            uploadErrorMessage(new UploadError('profile_not_allowed')),
        ];
        expect(copy[0]).toBe('Another upload is in progress on the platform. Please try again in a few minutes. No fee was taken.');
        expect(copy[1]).toMatch(/^Uploads are at capacity right now/);
        // Before the fee (preflight) and after it (intent, resume) the capacity refusal reads differently.
        expect(copy[2]).toBe('Uploads are at capacity right now. Please try again later. No fee was taken.');
        expect(copy[3]).toBe('Uploads are not available right now. No fee was taken; please try again later.');
        expect(copy[4]).toBe('Uploads are at capacity right now. Your fee is paid and this upload stays here; use Resume later.');
        expect(copy[5]).toBe('This version of the app can no longer start uploads; reload or update. No fee was taken.');
        // feePaid changes only the codes that differ after payment.
        expect(uploadErrorMessage(new UploadError('media_provider_not_ready'), true)).toBe(copy[3]);
        for (const text of copy) expect(text).not.toMatch(/livepeer|cloudflare|stream|studio|\(/i);
        // M4 2026-10-30: the creator's own limits read as such, not as a busy platform.
        expect(uploadErrorMessage(new MediaAdmissionDeniedError('daily_limit', 1))).toBe(
            "You have used today's upload attempts. Please try again after midnight UTC. No fee was taken.");
        expect(uploadErrorMessage(new MediaAdmissionDeniedError('active_upload', 1))).toMatch(/^You already have an upload in progress/);
        // An unknown reason keeps the admission_denied copy.
        expect(uploadErrorMessage(new MediaAdmissionDeniedError(null, null))).toBe('Uploads are busy right now. Please try again in a few minutes.');
        // Discard refused by the Bridge: the job stays resumable and the copy points at Resume.
        expect(uploadErrorMessage(new Error('upload_cancel_denied'), true)).toMatch(/no longer be discarded.*Use Resume/);
    });
});

describe('signed-in bar', () => {
    it('shortens an implicit account and keeps a named account', async () => {
        const { shortAccountId } = await import('@/components/v2/SignInPanel');
        expect(shortAccountId('92fe8c29082ef13c8b4dd4973cb3e5f09241bb6a9a6cd400450a18a2429f2615')).toBe('92fe8c29…2615');
        expect(shortAccountId('creator.testnet')).toBe('creator.testnet');
    });
});

describe('sign-in after Sign out', () => {
    it('asks the provider for its login screen once after Sign out, until a sign-in completes', async () => {
        const { setForceLogin, signInPrompt } = await import('@/lib/v2/sign-in-prompt');
        const values = new Map<string, string>();
        const storage = {
            getItem: (key: string) => values.get(key) ?? null,
            setItem: (key: string, value: string) => { values.set(key, value); },
            removeItem: (key: string) => { values.delete(key); },
        };
        expect(signInPrompt(storage)).toBeUndefined();
        setForceLogin(true, storage);
        expect(signInPrompt(storage)).toBe('login');
        setForceLogin(false, storage);
        expect(signInPrompt(storage)).toBeUndefined();
        // Blocked storage reuses the provider session instead of failing the sign-in.
        const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } };
        expect(() => setForceLogin(true, blocked)).not.toThrow();
        expect(signInPrompt(blocked)).toBeUndefined();
        expect(signInPrompt(null)).toBeUndefined();
    });
});
