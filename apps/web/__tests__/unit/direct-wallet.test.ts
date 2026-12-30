import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyPair, KeyPairSigner } from 'near-api-js';
import type { SignMessageParams, SignAndSendTransactionParams } from '@hot-labs/near-connect';
import { STREAM_PROFILE } from '../../../../protocol/paid-media-v1/stream';
import { NEAR_CONFIG } from '@/lib/constants';
import { base64Encode } from '@/lib/crypto/codec';
import { deriveRootKey, ticketKey } from '@/lib/ticket-keys/keys';
import type { V2Config } from '@/lib/v2/config';
import { connectDirectWallet, disconnectDirectWallet, walletCall, walletConfigured, type DirectWallet } from '@/lib/v2/direct-wallet';
import { buyWalletTicket, hasCreatorWallet } from '@/lib/v2/purchase';
import type { ViewContract } from '@/lib/v2/tickets';

vi.unmock('near-api-js');

const seed = KeyPair.fromRandom('ed25519');
const signer = new KeyPairSigner(seed);
const account = { accountId: 'fan.testnet', publicKey: seed.getPublicKey().toString() };
const config: V2Config = {
    auth: { network: 'testnet' }, direct: { googleClientId: 'fixture', walletEnabled: true },
    marketContractId: 'market.testnet', gateAccountId: 'private:v1', privateLoginFingerprint: '7'.repeat(64),
    paymentServiceUrl: 'https://pay.test', bridgeUrl: 'https://bridge.test', relayerUrl: 'https://relay.test',
};
const origin = 'https://app.test';
const originalBrowser = window;
const browser = Object.assign(new EventTarget(), { location: { origin }, parent: { postMessage: vi.fn() } });
const extension = {
    manifest: { id: 'local', name: 'Test', features: {
        signMessage: true, signAndSendTransaction: true, signInWithoutAddKey: true, testnet: true,
    } },
    signIn: vi.fn(async () => [account]),
    getAccounts: vi.fn(async () => [account]),
    signOut: vi.fn(async () => undefined),
    signMessage: vi.fn(async (input: SignMessageParams) => {
        const { signature } = await signer.signNep413Message(account.accountId, input);
        return { ...account, signature: base64Encode(signature) };
    }),
    signAndSendTransaction: vi.fn(async (input: SignAndSendTransactionParams) => ({
        transaction: { signer_id: account.accountId, public_key: account.publicKey, receiver_id: input.receiverId },
    })),
};
browser.addEventListener('near-selector-ready', () =>
    browser.dispatchEvent(new CustomEvent('near-wallet-injected', { detail: extension })));

let fullAccess = true;
const studioKeys = new Map<string, string>();
const chain = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    const { params } = request;
    if (String(url) !== browser.location.origin + '/api/near-rpc' || params.finality !== 'final') throw new Error('unexpected_request');
    if (params.request_type === 'call_function' && params.method_name === 'resolve_studio_creator' && params.account_id === config.marketContractId) {
        const { creator_public_key } = JSON.parse(atob(params.args_base64));
        const creator = studioKeys.get(creator_public_key) ?? null;
        return Response.json({ result: { result: [...Buffer.from(JSON.stringify(creator))] } });
    }
    if (params.request_type !== 'view_access_key' || params.public_key !== account.publicKey || params.account_id !== account.accountId) {
        throw new Error('unexpected_request');
    }
    return Response.json({ id: request.id, jsonrpc: '2.0', result: {
        nonce: 1, block_height: 100, permission: fullAccess ? 'FullAccess' : { FunctionCall: {} },
    } });
});

beforeEach(() => {
    browser.location.origin = origin;
    fullAccess = true;
    studioKeys.clear();
    Object.assign(globalThis, { window: browser });
    vi.stubGlobal('fetch', chain);
});

afterEach(async () => {
    await disconnectDirectWallet();
    Object.assign(globalThis, { window: originalBrowser });
    vi.unstubAllGlobals();
});

const market = config.marketContractId;
const creatorId = 'b'.repeat(64);
const device = { sessionPublicKey: KeyPair.fromRandom('ed25519').getPublicKey().toString(),
    certificateSha256: 'c'.repeat(64), certificate: 'test', sign: async () => '' };
function checkout(wallet: DirectWallet) {
    const ticket = ticketKey(deriveRootKey(wallet.ckdKey), 1);
    const vatSigner = KeyPair.fromRandom('ed25519');
    const publication = { ...STREAM_PROFILE, publication_id: 'work', creator_id: creatorId, price_usdc: '5000000', availability: 'ACTIVE' };
    const results: Record<string, unknown> = {
        get_governance_state: { new_purchases_paused: false }, get_vat_public_key: vatSigner.getPublicKey().toString(),
        get_publication: publication, is_direct_studio_job: true, get_creator_wallet: 'artist.testnet',
        get_ticket: { ...publication, ticket_id: ticket.ticketId, ticket_public_key: ticket.publicKey, rail: 'crypto',
            status: 'purchased', gross_usdc_micro: '5000000', purchased_at_ms: '1', device_epoch: 0, devices: [{
                session_public_key: device.sessionPublicKey, authorized_at_ms: '1', expires_at_ms: String(Date.now() + 10_000),
            }] },
    };
    let ticketReads = 0;
    const view = vi.fn(async (_contract: string, method: string) =>
        method === 'get_ticket' && ticketReads++ === 0 ? null : results[method]) as ViewContract;
    const expires = String(Date.now() + 120_000);
    const message = ['youtick.market-v2.vat.v1', 'testnet', market, ticket.ticketId, 'work', '5000000', '833334', expires, '1'].join('\n');
    const vat = vi.fn(async () => Response.json({
        gross_usdc_micro: '5000000', vat_usdc_micro: '833334', expires_at_ms: expires, key_version: '1',
        signature: base64Encode(vatSigner.sign(new TextEncoder().encode(message)).signature),
    }));
    const accessKey = vi.fn(async () => { throw new Error('legacy_approval'); });
    const run = () => buyWalletTicket({ config, wallet, creatorId, publicationId: 'work', device,
        paymentServiceUrl: config.paymentServiceUrl!, usdcContractId: NEAR_CONFIG.usdcContractId, ticketIndex: 1,
        expectedPriceUsdc: '5000000', deps: { view, accessKey, fetch: vat, sleep: async () => undefined } });
    return { run, results, view, vat, accessKey, ticket };
}

describe('direct testnet wallet', () => {
    it('uses the local NEP-413 signature to recover the same scoped ticket without retaining it', async () => {
        const first = await connectDirectWallet(config);
        const id = checkout(first).ticket.ticketId;
        expect(extension.signMessage).toHaveBeenCalledWith(expect.objectContaining({ signerId: account.accountId, network: 'testnet', recipient: origin }));
        expect(chain).toHaveBeenCalledOnce();
        expect(localStorage.setItem).not.toHaveBeenCalled();
        expect(sessionStorage.setItem).not.toHaveBeenCalled();
        await disconnectDirectWallet();
        expect(first.ckdKey.every(v => v === 0)).toBe(true);
        expect(checkout(await connectDirectWallet(config)).ticket.ticketId).toBe(id);
        await disconnectDirectWallet();
        browser.location.origin = 'https://other.test';
        expect(checkout(await connectDirectWallet(config)).ticket.ticketId).not.toBe(id);
    });

    it('fails closed on disabled mode, wrong network, account changes, wrong signatures and limited keys', async () => {
        expect(walletConfigured({ ...config, direct: undefined })).toBe(false);
        expect(walletConfigured({ ...config, marketContractId: 'market.near' })).toBe(false);
        await expect(connectDirectWallet({ ...config, direct: { googleClientId: 'fixture', walletEnabled: false } })).rejects.toThrow('wallet_unavailable');
        extension.signIn.mockResolvedValueOnce([{ ...account, accountId: 'other.near' }]);
        await expect(connectDirectWallet(config)).rejects.toThrow('wallet_unavailable');
        extension.signMessage.mockResolvedValueOnce({ ...account, signature: base64Encode(new Uint8Array(64)) });
        await expect(connectDirectWallet(config)).rejects.toThrow('wallet_unavailable');
        extension.getAccounts.mockResolvedValueOnce([{ ...account, accountId: 'other.testnet' }]);
        await expect(connectDirectWallet(config)).rejects.toThrow('wallet_unavailable');
        fullAccess = false;
        await expect(connectDirectWallet(config)).rejects.toThrow('wallet_unavailable');
        expect(extension.signAndSendTransaction).not.toHaveBeenCalled();
    });

    it('uses the wallet key index for one exact Circle payment and confirms the active ticket on chain', async () => {
        const wallet = await connectDirectWallet(config);
        const { run, ticket, vat, accessKey } = checkout(wallet);
        expect((await run()).ticket_id).toBe(ticket.ticketId);
        expect(vat).toHaveBeenCalledWith(config.paymentServiceUrl + '/v1/vat-attestations', expect.objectContaining({ method: 'POST' }));
        expect(accessKey).not.toHaveBeenCalled();
        expect(extension.signAndSendTransaction).toHaveBeenCalledOnce();
        const [request] = extension.signAndSendTransaction.mock.calls[0];
        expect(request).toMatchObject({ signerId: account.accountId, network: 'testnet', receiverId: NEAR_CONFIG.usdcContractId });
        expect(request.actions).toHaveLength(1);
        const action = request.actions[0];
        expect(action).toMatchObject({ type: 'FunctionCall', params: { methodName: 'ft_transfer_call', deposit: '1', gas: '300000000000000',
            args: { amount: '5000000', receiver_id: market } } });
        expect(JSON.parse(action.params.args.msg)).toMatchObject({ action: 'buy_ticket_v2', ticket_public_key: ticket.publicKey,
            publication_id: 'work', device: { session_public_key: device.sessionPublicKey }, vat: { vat_usdc_micro: '833334' } });
    });

    it('does not charge unsigned creators, unrelated jobs or after a wallet switch', async () => {
        const wallet = await connectDirectWallet(config);
        const { run, results, view, vat } = checkout(wallet);
        for (const address of [null, 'other.near', 'invalid']) {
            results.get_creator_wallet = address;
            await expect(run()).rejects.toThrow('publication_unavailable');
        }
        results.get_creator_wallet = 'artist.testnet';
        results.is_direct_studio_job = false;
        expect(await hasCreatorWallet(config, view, 'work', creatorId)).toBe(false);
        expect(vat).not.toHaveBeenCalled();
        results.is_direct_studio_job = true;
        extension.getAccounts.mockResolvedValueOnce([{ ...account, accountId: 'other.testnet' }]);
        await expect(checkout(wallet).run()).rejects.toThrow('wallet_changed');
        await expect(checkout({ ...wallet, ckdKey: new Uint8Array(32) }).run()).rejects.toThrow('wallet_changed');
        expect(extension.signAndSendTransaction).not.toHaveBeenCalled();
    });

    it('stops before prompting the wallet for stale price, unauthorized tax key or paused sales', async () => {
        const wallet = await connectDirectWallet(config);
        const changed = checkout(wallet);
        Object.assign(changed.results.get_publication as object, { price_usdc: '6000000' });
        await expect(changed.run()).rejects.toThrow('price_mismatch');
        const wrong = checkout(wallet);
        wrong.results.get_vat_public_key = account.publicKey;
        await expect(wrong.run()).rejects.toThrow('price_mismatch');
        const paused = checkout(wallet);
        paused.results.get_governance_state = { new_purchases_paused: true };
        await expect(paused.run()).rejects.toThrow('publication_unavailable');
        expect(extension.signAndSendTransaction).not.toHaveBeenCalled();
    });

    it('reconciles a lost response and never treats wallet success alone as payment', async () => {
        const wallet = await connectDirectWallet(config);
        const { run, ticket } = checkout(wallet);
        extension.signAndSendTransaction.mockRejectedValueOnce(new Error('offline'));
        expect((await run()).ticket_id).toBe(ticket.ticketId);
        expect(extension.signAndSendTransaction).toHaveBeenCalledOnce();
        const missing = checkout(wallet);
        missing.results.get_ticket = null;
        await expect(missing.run()).rejects.toThrow('purchase_not_confirmed');
        expect(extension.signAndSendTransaction).toHaveBeenCalledTimes(2);
    });

    it('requires both approvals on the exact direct Studio upload, price, profile and fee', async () => {
        const wallet = await connectDirectWallet(config);
        const studio = KeyPair.fromRandom('ed25519');
        const hash = (s: string) => createHash('sha256').update(s).digest('hex');
        const msg = { action: 'create_studio_job', job_id: 'film', title: 'Encore', price_usdc: '6000000',
            expected_source_bytes: '10000000001', ...STREAM_PROFILE, upload_public_key: KeyPair.fromRandom('ed25519').getPublicKey().toString(),
            upload_key_expires_at_ms: String(Date.now() + 3_600_000), creator_public_key: studio.getPublicKey().toString() };
        const creator = hash('youtick.studio.v1|' + msg.creator_public_key);
        studioKeys.set(msg.creator_public_key, creator);
        const message = ['youtick.studio.v1', 'testnet', market, msg.action, creator, wallet.accountId, msg.job_id,
            hash(msg.title), msg.price_usdc, msg.expected_source_bytes, msg.profile_id, msg.profile_config_sha256,
            msg.upload_public_key, msg.upload_key_expires_at_ms, '5500000'].join('\n');
        const creator_signature = base64Encode(studio.sign(new TextEncoder().encode(message)).signature);
        const send = (change: Record<string, unknown>, amount = '5500000') => walletCall(wallet, NEAR_CONFIG.usdcContractId,
            'ft_transfer_call', { receiver_id: market, amount, msg: JSON.stringify({ ...msg, creator_signature, ...change }) },
            '100000000000000', '1');
        await expect(send({}, '5000000')).rejects.toThrow();
        for (const change of [{ title: 'Another' }, { action: 'create_paid_job' }, { sponsor_quote: 'other' },
            { price_usdc: '7000000' }, { profile_config_sha256: 'a'.repeat(64) }, { creator_public_key: account.publicKey }]) {
            await expect(send(change)).rejects.toThrow();
        }
        await send({});
        studioKeys.clear();
        await expect(send({})).rejects.toThrow('wallet_changed');
        const next = KeyPair.fromRandom('ed25519');
        const rotated = { creator_public_key: next.getPublicKey().toString(),
            creator_signature: base64Encode(next.sign(new TextEncoder().encode(message)).signature) };
        studioKeys.set(rotated.creator_public_key, creator);
        await send(rotated);
        studioKeys.set(rotated.creator_public_key, 'e'.repeat(64));
        await expect(send(rotated)).rejects.toThrow('wallet_changed');
        expect(extension.signAndSendTransaction).toHaveBeenCalledTimes(2);
    });

    it('permits only scoped payout calls and rejects altered Studio consent or arbitrary transactions', async () => {
        const wallet = await connectDirectWallet(config);
        const studio = KeyPair.fromRandom('ed25519');
        const creator_public_key = studio.getPublicKey().toString();
        const creator = createHash('sha256').update('youtick.studio.v1|' + creator_public_key).digest('hex');
        studioKeys.set(creator_public_key, creator);
        const expires_at_ms = String(Date.now() + 240_000);
        const message = ['youtick.studio.v1', 'testnet', market, 'bind_creator_wallet', creator, wallet.accountId, expires_at_ms].join('\n');
        const signature = base64Encode(studio.sign(new TextEncoder().encode(message)).signature);
        const args = { creator_public_key, signature, expires_at_ms };
        const gas = '100000000000000';
        await expect(walletCall(wallet, market, 'bind_creator_wallet', { ...args, expires_at_ms: '1' }, gas, '1')).rejects.toThrow();
        await expect(walletCall(wallet, 'wrong.testnet', 'withdraw_creator_balance', {}, gas, '0')).rejects.toThrow();
        await expect(walletCall(wallet, market, 'ft_transfer', {}, gas, '1')).rejects.toThrow();
        await expect(walletCall(wallet, market, 'withdraw_creator_balance', { receiver_id: 'other.testnet' }, gas, '0')).rejects.toThrow();
        await walletCall(wallet, market, 'bind_creator_wallet', args, gas, '1');
        studioKeys.clear();
        await expect(walletCall(wallet, market, 'bind_creator_wallet', args, gas, '1')).rejects.toThrow('wallet_changed');
        const next = KeyPair.fromRandom('ed25519');
        const rotated = { ...args, creator_public_key: next.getPublicKey().toString(),
            signature: base64Encode(next.sign(new TextEncoder().encode(message)).signature) };
        studioKeys.set(rotated.creator_public_key, creator);
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
        try {
            extension.getAccounts.mockImplementationOnce(async () => {
                clock.mockReturnValue(Number(expires_at_ms) + 1);
                return [account];
            });
            await expect(walletCall(wallet, market, 'bind_creator_wallet', rotated, gas, '1')).rejects.toThrow('wallet_changed');
        } finally { clock.mockRestore(); }
        await walletCall(wallet, market, 'bind_creator_wallet', rotated, gas, '1');
        studioKeys.clear();
        await walletCall(wallet, market, 'withdraw_creator_balance', {}, gas, '0');
        expect(extension.signAndSendTransaction).toHaveBeenCalledTimes(3);
    });
});
