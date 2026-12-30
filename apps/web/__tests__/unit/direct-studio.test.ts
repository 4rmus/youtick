import { createHash } from 'node:crypto';
import { PublicKey } from 'near-api-js';
import { NEAR_CONFIG } from '@/lib/constants';
import { submitStudioPayout } from '@/components/v2/DirectStudioPayout';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { V2Config } from '@/lib/v2/config';
import type { DeviceKeyBackend } from '@/lib/v2/device-key';
import type { ViewContract } from '@/lib/v2/tickets';
import { loadStudioKey, studioKeyAt } from '@/lib/v2/direct-studio';
import {
    STREAM_PROFILE_HASH, advanceMediaUploadDraftStage, clearMediaJobSessionKey, fingerprintMediaSource, setUploadDraftFlag,
    writeMediaUploadDraft, loadMediaJobSessionKey, readStoredUploadDraft,
} from '@/lib/media-upload';
import { authorizeV2PaidJob, checkStudioUpload, type MediaJobView, prepareV2UploadResume, requireDirectStudio } from '@/lib/v2/upload';

vi.unmock('near-api-js');
vi.mock('@/lib/constants', async original => ({
    ...await original<typeof import('@/lib/constants')>(), V2_MEDIA_CONFIG: { profile: 'stream', streamCustomerCode: 'fixture' },
}));
const intent = vi.hoisted(() => vi.fn());
vi.mock('@/lib/media-upload', async original => ({
    ...await original<typeof import('@/lib/media-upload')>(),
    requestMediaUploadIntent: intent,
}));

const config = {
    direct: { googleClientId: 'test.apps.googleusercontent.com', walletEnabled: true },
    auth: { network: 'testnet' }, marketContractId: 'market.testnet', gateAccountId: 'direct',
    relayerUrl: 'https://relay.test', bridgeUrl: 'https://bridge.test', paymentServiceUrl: 'https://pay.test',
} as V2Config;
const user = '7'.repeat(64);
const origin = 'https://app.test';
const file = new File([new Uint8Array(1024)], 'film.mp4', { type: 'video/mp4', lastModified: 1 });
const jobId = 'lp-test';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function store() {
    const pairs = new Map<string, CryptoKeyPair>();
    const backend: DeviceKeyBackend = {
        async get(name) { return pairs.get(name); },
        async put(name, pair) {
            if (pairs.has(name)) throw new DOMException('existing', 'ConstraintError');
            pairs.set(name, pair);
        },
    };
    return { pairs, backend };
}

beforeEach(() => {
    Object.defineProperty(window, 'location', { value: { origin }, configurable: true });
    intent.mockReset().mockResolvedValue({ state: 'PROCESSING', job_id: jobId, generation: 1 });
});

describe('local Studio authority', () => {
    it('keeps the non-exportable key across races and isolates users and markets', async () => {
        const { pairs, backend } = store();
        const [a, b] = await Promise.all([loadStudioKey(config, user, backend), loadStudioKey(config, user, backend)]);
        expect(a.publicKey).toBe(b.publicKey);
        expect(a.creatorId).toBe(sha('youtick.studio.v1|' + a.publicKey));
        expect(pairs.size).toBe(1);
        expect([...pairs.values()][0].privateKey.extractable).toBe(false);
        expect((await loadStudioKey(config, 'a'.repeat(64), backend)).creatorId).not.toBe(a.creatorId);
        expect((await loadStudioKey({ ...config, marketContractId: 'other.testnet' }, user, backend)).creatorId).not.toBe(a.creatorId);
        for (const message of ['payment', 'youtick.studio.v1\ntestnet\nother.testnet\nregister\nx',
            'youtick.studio.v1\ntestnet\nmarket.testnet\nft_transfer\nx']) {
            await expect(a.sign(message)).rejects.toThrow('studio_scope_mismatch');
        }
        expect(sessionStorage.length + localStorage.length).toBe(0);
    });
});

async function setup() {
    const studio = await loadStudioKey(config, user, store().backend);
    const session = { studio, accountId: studio.creatorId, publicKey: studio.publicKey, deviceSession: '1'.repeat(64) };
    const job: MediaJobView = {
        job_id: jobId, creator_id: studio.creatorId, title: 'Film', price_usdc: '5000000',
        expected_source_bytes: String(file.size), profile_id: 'paid-media-v1', profile_config_sha256: STREAM_PROFILE_HASH,
        status: 'Authorized', upload_public_key: '', upload_key_expires_at_ms: '0',
        fee_asset: 'CARD_USD', fee_amount: '500', fee_quote_hash: 'c'.repeat(64),
    };
    writeMediaUploadDraft(studio.creatorId, {
        schema: 'youtick.stream-ui-draft.v2', jobId, stage: 'authorized', price: '5', title: job.title, sourceName: file.name,
        sourceBytes: file.size, sourceLastModified: file.lastModified, sourceFingerprintSha256: await fingerprintMediaSource(file),
        cardOrderId: 'e'.repeat(32), cardReference: job.fee_quote_hash!,
    });
    setUploadDraftFlag(studio.creatorId, jobId, 'paymentAttempted', true);
    const authority = { current: studio.publicKey };
    const view = vi.fn(async (_contract: string, method: string, args: Record<string, string>) => {
        if (method === 'resolve_studio_creator') return args.creator_public_key === authority.current ? studio.creatorId : null;
        if (method === 'get_studio_authority') return authority.current === studio.publicKey ? null : { creator_public_key: authority.current, epoch: 1 };
        if (method === 'get_media_job') return { ...job };
        if (method === 'is_direct_studio_job' || method === 'direct_studio_enabled') return true;
        throw new Error('unexpected_read');
    });
    const accessKey = vi.fn(async () => { throw new Error('unexpected_access_key'); });
    const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const args = JSON.parse(String(init?.body));
        job.upload_public_key = args.new_public_key;
        job.upload_key_expires_at_ms = args.expires_at_ms;
        return Response.json({}, { status: 202 });
    });
    const run = () => prepareV2UploadResume({
        config, session, jobId, file, popup: null, redirectUri: origin,
        deps: { view: view as ViewContract, fetch: send, accessKey, sleep: async () => undefined },
    });
    return { run, studio, session, job, view, accessKey, send, authority };
}

describe('direct Studio card upload', () => {
    it('activates only the confirmed paid job, then resumes without another approval or fee', async () => {
        const { run, job, studio, accessKey, send } = await setup();
        await expect(run()).resolves.toMatchObject({ state: 'PROCESSING' });
        const [url, init] = send.mock.calls[0];
        expect(url).toBe(config.relayerUrl + '/v1/studio/activate');
        expect(init).toMatchObject({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error' });
        const args = JSON.parse(String(init?.body));
        expect(Object.keys(args).sort()).toEqual(['creator_public_key', 'device_session', 'expires_at_ms', 'job_id', 'new_public_key', 'signature']);
        const message = ['youtick.studio.v1', 'testnet', config.marketContractId, 'activate_card_upload', studio.creatorId,
            jobId, job.fee_quote_hash, '', job.upload_public_key, job.upload_key_expires_at_ms].join('\n');
        const verify = (text: string) => PublicKey.fromString(studio.publicKey).verify(new TextEncoder().encode(text), Buffer.from(args.signature, 'base64'));
        expect(verify(message)).toBe(true);
        expect(verify(message.replace(jobId, 'other'))).toBe(false);
        expect(loadMediaJobSessionKey(studio.creatorId, jobId)?.keyPair.getPublicKey().toString()).toBe(job.upload_public_key);
        await run();
        expect(send).toHaveBeenCalledOnce();
        expect(intent).toHaveBeenCalledTimes(2);
        expect(accessKey).not.toHaveBeenCalled();
    });

    it.each([{ fee_quote_hash: 'e'.repeat(64) }, { fee_amount: '100' }, { fee_asset: 'USDC' },
        { status: 'Voided' }, { creator_id: '9'.repeat(64) }, { title: 'Other' }, { job_id: 'other' }])(
        'refuses a mismatched or voided job before sending any approval (%o)', async change => {
            const { run, job, send } = await setup();
            Object.assign(job, change);
            await expect(run()).rejects.toThrow();
            expect(send).not.toHaveBeenCalled();
            expect(intent).not.toHaveBeenCalled();
        });

    it('denies a retired Studio key before checkout, upload activation and reuse of a cached per-job key', async () => {
        const { session, run, job, view, send, authority } = await setup();
        await run();
        const previous = authority.current;
        authority.current = (await loadStudioKey(config, user, store().backend)).publicKey;
        await expect(requireDirectStudio(config, session, view as ViewContract)).rejects.toThrow('studio_unavailable');
        await expect(run()).rejects.toThrow('studio_unavailable');
        job.upload_public_key = '';
        job.upload_key_expires_at_ms = '0';
        await expect(run()).rejects.toThrow('studio_unavailable');
        expect(view).toHaveBeenCalledWith(config.marketContractId, 'resolve_studio_creator', { creator_public_key: previous });
        expect(send).toHaveBeenCalledOnce();
        expect(intent).toHaveBeenCalledOnce();
    });
    it('scopes pending approvals to their Studio key and prevents an older response clearing newer state', async () => {
        const { session, run, studio, send, authority } = await setup();
        const delayed = Promise.withResolvers<Response>();
        send.mockImplementationOnce(() => delayed.promise);
        const old = run();
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        const next = (await studioKeyAt(config, user, studio.creatorId, 1, true, store().backend))!;
        authority.current = next.publicKey;
        session.publicKey = next.publicKey;
        session.studio = next;
        send.mockRejectedValueOnce(new Error('lost'));
        await expect(run()).rejects.toThrow('upload_not_confirmed');
        const sendsBeforeOldResponse = send.mock.calls.length;
        delayed.resolve(Response.json({}, { status: 401 }));
        await expect(old).rejects.toThrow('approval_rejected');
        expect(sendsBeforeOldResponse).toBe(2);
        await expect(run()).rejects.toThrow('upload_not_confirmed');
        expect(send).toHaveBeenCalledTimes(2);
        expect(readStoredUploadDraft(studio.creatorId)?.keyReplacementPending).toBe(true);
        expect(intent).not.toHaveBeenCalled();
    });
    it('keeps an unexpired legacy marker when no rotation has invalidated it', async () => {
        const { run, studio, send } = await setup();
        const marker = ['youtick.studio.pending.v1', 'testnet', config.marketContractId, studio.creatorId, jobId].join(':');
        const record = JSON.stringify({ key: studio.publicKey, expiry: String(Date.now() + 60_000) });
        localStorage.setItem(marker, record);
        await expect(run()).rejects.toThrow('upload_not_confirmed');
        expect(localStorage.getItem(marker)).toBe(record);
        expect(send).not.toHaveBeenCalled();
    });

    it('reconciles an in-flight paid video after a rotation invalidates a prior unscoped approval', async () => {
        const { run, session, studio, send, authority, view, job } = await setup();
        const previousExpiry = Date.now() + 86_390_000;
        job.upload_key_expires_at_ms = String(previousExpiry);
        const marker = ['youtick.studio.pending.v1', 'testnet', config.marketContractId, studio.creatorId, jobId].join(':');
        localStorage.setItem(marker, JSON.stringify({ key: studio.publicKey, expiry: String(Date.now() + 60_000) }));
        advanceMediaUploadDraftStage(studio.creatorId, jobId, 'provider_processing');
        const next = (await studioKeyAt(config, user, studio.creatorId, 1, true, store().backend))!;
        authority.current = session.publicKey = next.publicKey;
        session.studio = next;
        expect(await checkStudioUpload(view as ViewContract, config.marketContractId, studio.creatorId, file)).toMatchObject({
            state: 'paid', processing: false, needsActivation: true,
        });
        await expect(run()).resolves.toMatchObject({ state: 'PROCESSING' });
        expect(send).toHaveBeenCalledOnce();
        expect(Number(job.upload_key_expires_at_ms)).toBeGreaterThan(previousExpiry);
        expect(intent).toHaveBeenCalledOnce();
        expect(intent).toHaveBeenCalledWith(expect.objectContaining({
            generation: 1, accountId: studio.creatorId, jobId, recovery: 'reconcile',
            sourceFingerprintSha256: await fingerprintMediaSource(file),
        }));
        expect(localStorage.getItem(marker)).toBeNull();
    });

    it('rejects a pending or lost response without submitting a second activation while still unconfirmed', async () => {
        const { run, send, studio } = await setup();
        send.mockRejectedValueOnce(new Error('lost'));
        await expect(run()).rejects.toThrow('upload_not_confirmed');
        expect(readStoredUploadDraft(studio.creatorId)?.keyReplacementPending).toBe(true);
        await expect(run()).rejects.toThrow('upload_not_confirmed');
        expect(send).toHaveBeenCalledOnce();
        expect(intent).not.toHaveBeenCalled();
    });
});

const call = vi.hoisted(() => vi.fn());
vi.mock('@/lib/v2/direct-wallet', async original => ({ ...await original<typeof import('@/lib/v2/direct-wallet')>(), walletCall: call }));
describe('direct Studio payout', () => {
    async function payout() {
        call.mockReset();
        const { studio } = await setup();
        const wallet = { accountId: 'payout.testnet', publicKey: 'wallet', ckdKey: new Uint8Array(32) };
        const state = { bound: null as string | null, ready: true, registered: true, balance: '1000000', active: true };
        const view = vi.fn(async (_market: string, method: string) => {
            if (method === 'resolve_studio_creator') return state.active ? studio.creatorId : null;
            if (method === 'get_creator_wallet') return state.bound;
            if (method === 'can_bind_creator_wallet') return state.ready;
            if (method === 'get_creator_balance') return state.balance;
            if (method === 'storage_balance_of') return state.registered ? { total: '1' } : null;
            throw new Error('unexpected_read');
        });
        const run = (action: 'bind' | 'withdraw', balance: string | null = null) => submitStudioPayout({
            config, view: view as ViewContract, wallet, studio,
            action, expectedBalance: balance, signal: new AbortController().signal,
        });
        return { state, run, studio, wallet, view };
    }
    it('does not ask either signer to bind the first payout address after a Google recovery', async () => {
        const { studio, wallet } = await payout();
        const sign = vi.spyOn(studio, 'sign');
        const settings = { ...config, direct: { ...config.direct!, recoveryEnabled: true, googleRecoveryEnabled: true } };
        const view = (async (_market: string, method: string) => {
            if (method === 'get_creator_wallet') return null;
            // Include a stale view to exercise the independent recovery policy check.
            if (method === 'can_bind_creator_wallet' || method === 'is_google_studio_recovery') return true;
            if (method === 'get_studio_authority') return { epoch: 1, creator_public_key: studio.publicKey };
            if (method === 'resolve_studio_creator') return studio.creatorId;
            if (method === 'storage_balance_of') return { total: '1' };
            throw new Error('unexpected_read');
        }) as ViewContract;
        await expect(submitStudioPayout({ config: settings, view, studio, wallet, action: 'bind',
            expectedBalance: null, signal: new AbortController().signal })).rejects.toThrow('payout_changed');
        expect(sign).not.toHaveBeenCalled();
        expect(call).not.toHaveBeenCalled();
    });

    it('binds only the named wallet by Studio signature and a separate wallet transaction', async () => {
        const { studio, wallet, run } = await payout();
        await run('bind');
        const [signer, contract, action, args, gas, deposit] = call.mock.calls[0];
        expect(signer === wallet).toBe(true);
        expect([contract, action, gas, deposit]).toEqual([config.marketContractId, 'bind_creator_wallet', '100000000000000', '1']);
        const message = ['youtick.studio.v1', 'testnet', contract, action, studio.creatorId, wallet.accountId, args.expires_at_ms].join('\n');
        const verify = (text: string) => PublicKey.fromString(studio.publicKey).verify(new TextEncoder().encode(text), Buffer.from(args.signature, 'base64'));
        expect(verify(message)).toBe(true);
        expect(verify(message.replace(wallet.accountId, 'other.testnet'))).toBe(false);
        expect(call).toHaveBeenCalledOnce();
    });
    it('fails closed on a changed destination, ineligible artist, missing storage or a changed balance', async () => {
        const { state, run, wallet, view } = await payout();
        state.ready = false;
        await expect(run('bind')).rejects.toThrow('payout_changed');
        state.ready = true;
        state.registered = false;
        await expect(run('bind')).rejects.toThrow('payout_storage');
        state.registered = true;
        state.bound = 'other.testnet';
        await expect(run('bind')).rejects.toThrow('payout_changed');
        await expect(run('withdraw', state.balance)).rejects.toThrow('payout_changed');
        state.active = false;
        state.bound = null;
        await expect(run('bind')).rejects.toThrow('payout_changed');
        state.bound = wallet.accountId;
        await expect(run('withdraw', '999')).rejects.toThrow('payout_changed');
        expect(call).not.toHaveBeenCalled();
        call.mockRejectedValueOnce(new Error('wallet_pending'));
        await expect(run('withdraw', state.balance)).rejects.toThrow('wallet_pending');
        await expect(run('withdraw', state.balance)).rejects.toThrow('wallet_pending');
        expect(call).toHaveBeenCalledOnce();
        expect(call.mock.calls[0].slice(1, 6)).toEqual([config.marketContractId, 'withdraw_creator_balance', {}, '100000000000000', '0']);
        expect(view).toHaveBeenCalledWith(config.marketContractId, 'get_creator_balance', { creator_id: wallet.accountId });
    });
});

describe('direct wallet upload fees', () => {
    async function fixture() {
        call.mockReset();
        const studio = await loadStudioKey(config, user, store().backend);
        const wallet = { accountId: 'payout.testnet', publicKey: 'wallet', ckdKey: new Uint8Array(32) };
        const session = { studio, accountId: studio.creatorId, publicKey: studio.publicKey, deviceSession: '1'.repeat(64), wallet };
        const state = { paid: null as MediaJobView | null, bound: wallet.accountId, balance: '5000000', current: studio.publicKey };
        const view = vi.fn(async (_market, method, args) => {
            if (method === 'resolve_studio_creator') return args.creator_public_key === state.current ? studio.creatorId : null;
            if (method === 'get_media_job') return state.paid;
            if (method === 'is_direct_studio_job' || method === 'direct_studio_enabled') return true;
            if (method === 'get_creator_wallet') return state.bound;
            if (method === 'ft_balance_of') return state.balance;
            throw new Error('unexpected_read');
        });
        const accessKey = vi.fn(async () => { throw new Error('unexpected_access_key'); });
        const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
            if (url === config.bridgeUrl + '/__health') return Response.json({ streamConfigured: true, newUploadReady: true });
            if (url !== config.relayerUrl + '/v1/studio/activate' || !state.paid) throw new Error('unexpected_post');
            const data = JSON.parse(String(init?.body));
            state.paid.upload_public_key = data.new_public_key;
            state.paid.upload_key_expires_at_ms = data.expires_at_ms;
            return Response.json({});
        });
        const title = 'İstanbul';
        writeMediaUploadDraft(studio.creatorId, {
            schema: 'youtick.stream-ui-draft.v2', jobId, stage: 'payment_pending', price: '5', title, sourceName: file.name,
            sourceBytes: file.size, sourceLastModified: file.lastModified, sourceFingerprintSha256: await fingerprintMediaSource(file),
        });
        const deps = { view: view as ViewContract, accessKey, fetch: fetcher, sleep: async () => undefined,
            beforeFeeRelay: () => setUploadDraftFlag(studio.creatorId, jobId, 'paymentAttempted', true) };
        const input = { config, session, jobId, popup: null, redirectUri: origin, deps };
        const run = () => authorizeV2PaidJob({ ...input, usdcContractId: NEAR_CONFIG.usdcContractId, title, priceUsdc: '5000000',
            expectedSourceBytes: file.size });
        const resume = () => prepareV2UploadResume({ ...input, file });
        return { state, run, resume, studio, session, wallet, title, accessKey, fetcher, view };
    }
    it('binds the exact wallet, title and fee, then reconciles a lost result and replaces only the upload key', async () => {
        const { run, resume, studio, wallet, title, state, accessKey, fetcher } = await fixture();
        call.mockImplementation(async (_wallet, token, method, args, gas, deposit) => {
            expect([token, method, gas, deposit, args.amount, args.receiver_id]).toEqual([
                NEAR_CONFIG.usdcContractId, 'ft_transfer_call', '100000000000000', '1', '5000000', config.marketContractId,
            ]);
            const msg = JSON.parse(args.msg);
            expect(msg.action).toBe('create_studio_job');
            const signed = ['youtick.studio.v1', 'testnet', config.marketContractId, msg.action, studio.creatorId, wallet.accountId,
                jobId, sha(title), '5000000', '1024', 'paid-media-v1', STREAM_PROFILE_HASH, msg.upload_public_key,
                msg.upload_key_expires_at_ms, args.amount].join('\n');
            expect(PublicKey.fromString(studio.publicKey).verify(new TextEncoder().encode(signed), Buffer.from(msg.creator_signature, 'base64'))).toBe(true);
            state.paid = { ...msg, creator_id: studio.creatorId, fee_asset: 'USDC', fee_amount: args.amount, fee_quote_hash: null, status: 'Authorized' };
            throw new Error('wallet_pending');
        });
        await expect(run()).resolves.toMatchObject({ profileConfigSha256: STREAM_PROFILE_HASH });
        const first = state.paid!.upload_public_key;
        const expiry = state.paid!.upload_key_expires_at_ms;
        clearMediaJobSessionKey(studio.creatorId, jobId);
        await resume();
        const args = JSON.parse(String(fetcher.mock.calls[1][1]?.body));
        const signed = ['youtick.studio.v1', 'testnet', config.marketContractId, 'activate_card_upload', studio.creatorId,
            jobId, 'USDC', first, args.new_public_key, args.expires_at_ms].join('\n');
        expect(PublicKey.fromString(studio.publicKey).verify(new TextEncoder().encode(signed), Buffer.from(args.signature, 'base64'))).toBe(true);
        expect(BigInt(args.expires_at_ms)).toBeGreaterThan(BigInt(expiry));
        expect(call).toHaveBeenCalledOnce();
        expect(accessKey).not.toHaveBeenCalled();
    });
    it('rekeys an existing wallet job under the stable creator after Market clears the previous upload key', async () => {
        const { run, resume, studio, session, title, state, view, fetcher } = await fixture();
        state.current = (await loadStudioKey(config, user, store().backend)).publicKey;
        await expect(run()).rejects.toThrow('studio_unavailable');
        expect(call).not.toHaveBeenCalled();
        setUploadDraftFlag(studio.creatorId, jobId, 'paymentAttempted', true);
        const previousExpiry = Date.now() + 86_390_000;
        state.paid = { job_id: jobId, creator_id: studio.creatorId, title, price_usdc: '5000000', expected_source_bytes: String(file.size),
            profile_id: 'paid-media-v1', profile_config_sha256: STREAM_PROFILE_HASH, status: 'Authorized', upload_public_key: '',
            upload_key_expires_at_ms: String(previousExpiry), fee_asset: 'USDC', fee_amount: '5000000', fee_quote_hash: null };
        const next = (await studioKeyAt(config, user, studio.creatorId, 1, true, store().backend))!;
        state.current = session.publicKey = next.publicKey;
        session.studio = next;
        expect(await checkStudioUpload(view as ViewContract, config.marketContractId, studio.creatorId, file)).toMatchObject({
            needsActivation: true, processing: false, state: 'paid',
        });
        await resume();
        const args = JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body));
        expect(Number(args.expires_at_ms)).toBeGreaterThan(previousExpiry);
        const signed = ['youtick.studio.v1', 'testnet', config.marketContractId, 'activate_card_upload', studio.creatorId,
            jobId, 'USDC', '', args.new_public_key, args.expires_at_ms].join('\n');
        expect(PublicKey.fromString(next.publicKey).verify(new TextEncoder().encode(signed), Buffer.from(args.signature, 'base64'))).toBe(true);
        expect(call).not.toHaveBeenCalled();
    });
    it('requires the verified wallet and refuses a second fee after an unknown outcome', async () => {
        const { state, wallet, run } = await fixture();
        state.bound = 'other.testnet';
        await expect(run()).rejects.toThrow('approval_rejected');
        state.bound = wallet.accountId;
        state.balance = '4999999';
        await expect(run()).rejects.toThrow('insufficient_balance');
        expect(call).not.toHaveBeenCalled();
        state.balance = '5000000';
        call.mockRejectedValueOnce(new Error('wallet_pending'));
        await expect(run()).rejects.toThrow('upload_not_confirmed');
        await expect(run()).rejects.toThrow('media_pending_upload_exists');
        expect(call).toHaveBeenCalledOnce();
    });
});
