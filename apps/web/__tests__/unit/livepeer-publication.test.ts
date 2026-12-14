import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
    featureFlags: { enablePlaybackAuthorizerV2: false, publicTestnetBeta: false, publicTestnetVideoV1: false },
    viewContract: vi.fn(),
    send: vi.fn(),
    prepare: vi.fn(),
}));

vi.mock('@/lib/device-session', () => ({ preparePlaybackDevice: state.prepare }));

vi.mock('@/lib/constants', () => ({
    APP_CONFIG: { livepeerBridgeUrl: 'https://bridge.youtick.net' },
    FEATURE_FLAGS: state.featureFlags,
    GAS_CONSTANTS: { mediumGas: 100_000_000_000_000n },
    NEAR_CONFIG: {
        marketContractId: 'paid-media-livepeer-v1.testnet',
        usdcContractId: 'usdc.testnet',
    },
}));

vi.mock('@/lib/near', () => ({
    getProvider: () => ({ id: 'provider' }),
    viewContract: state.viewContract,
}));

vi.mock('@/lib/signless-access-key', () => ({
    signAndSendWithSignlessProvision: state.send,
}));

import {
    buyLivepeerTicket,
    hasLivepeerEntitlement,
    livepeerPublicationCoverUrl,
    parseLivepeerPublication,
    readCreatorBalance,
    readLivepeerPublicationsCount,
    readLivepeerMediaJob,
    readLivepeerUploadProgress,
    readLivepeerPublications,
    readLivepeerPublication,
    waitForAuthorizedLivepeerJob,
    withdrawCreatorBalance,
    type LivepeerPublication,
} from '@/lib/livepeer-publication';

const PUBLICATION = {
    publication_id: 'job-001',
    creator_id: 'creator.testnet',
    title: 'Paid video',
    price_usdc: '2000001',
    generation: 1,
    playback_id: 'playback_001',
    availability: 'ACTIVE',
    published_at_ms: 1_785_589_300_000,
} satisfies LivepeerPublication;

describe('Livepeer publication UI boundary', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.viewContract.mockReset();
        state.prepare.mockReset().mockResolvedValue({ session_public_key: 'ed25519:device', certificate_sha256: 'a'.repeat(64), authorization_duration_ms: '2592000000' });
        state.featureFlags.enablePlaybackAuthorizerV2 = false;
        state.featureFlags.publicTestnetBeta = false;
        state.featureFlags.publicTestnetVideoV1 = false;
    });

    afterEach(() => vi.useRealTimers());

    it.each([null, undefined, 'false', {}, 0])('rejects a malformed entitlement response: %j', async value => {
        state.viewContract.mockResolvedValue(value);
        await expect(hasLivepeerEntitlement('buyer.testnet', 'job-001')).rejects.toThrow('invalid_livepeer_entitlement');
    });

    it('uses the original public payment time for expiry and lets a final publication take precedence', async () => {
        vi.useFakeTimers();
        const now = Date.now();
        state.featureFlags.publicTestnetVideoV1 = true;
        const job = {
            job_id: 'job-001', creator_id: 'creator.testnet', status: 'Authorized', upload_public_key: 'ed25519:original',
            generation: 1, created_at_ms: now - 86_400_000, upload_key_expires_at_ms: String(now + 1000),
            expected_source_bytes: '5000000000', fee_asset: 'USDC', fee_quote_hash: 'a'.repeat(64),
            title: 'Paid video', price_usdc: '2000001', profile_id: 'paid-media-livepeer-v1', profile_config_sha256: 'b'.repeat(64),
        };
        state.viewContract.mockImplementation(async (_provider, _contract, method) => method === 'get_media_job' ? job : null);
        await expect(readLivepeerUploadProgress('job-001', 'creator.testnet')).resolves.toMatchObject({ expired: true, deadlineAtMs: now });
        expect(state.viewContract.mock.calls.some((call) => call[2] === 'get_public_testnet_beta_job')).toBe(false);
        state.viewContract.mockImplementation(async (_provider, _contract, method) => method === 'get_media_job' ? job : PUBLICATION);
        await expect(readLivepeerUploadProgress('job-001', 'creator.testnet')).resolves.toMatchObject({ expired: false, publication: PUBLICATION });
        await expect(readLivepeerUploadProgress('job-001', 'other.testnet')).rejects.toThrow('livepeer_job_creator_mismatch');
    });

    it('reads only a publication bound to the requested job', async () => {
        state.viewContract.mockResolvedValueOnce(PUBLICATION);

        await expect(readLivepeerPublication('job-001')).resolves.toEqual(PUBLICATION);
        expect(state.viewContract).toHaveBeenCalledWith(
            { id: 'provider' },
            'paid-media-livepeer-v1.testnet',
            'get_publication',
            { publication_id: 'job-001' },
        );
        expect(() => parseLivepeerPublication({ ...PUBLICATION, publication_id: 'job-002' }, 'job-001'))
            .toThrow('invalid_livepeer_publication');
        expect(() => parseLivepeerPublication({ ...PUBLICATION, availability: 'UNKNOWN' }, 'job-001'))
            .toThrow('invalid_livepeer_publication');
    });

    it('derives the public cover route from publication identity and generation', () => {
        expect(livepeerPublicationCoverUrl(PUBLICATION)).toBe(
            'https://bridge.youtick.net/v1/publication-covers/job-001/1',
        );
    });

    it('buys the exact publication with NEAR-native USDC and provisions playback access', async () => {
        state.viewContract.mockResolvedValueOnce({ new_purchases_paused: false });
        state.send.mockResolvedValueOnce({});
        const wallet = { signAndSendTransaction: vi.fn(), signAndSendTransactions: vi.fn() };

        await buyLivepeerTicket(wallet as never, 'buyer.testnet', PUBLICATION);

        expect(state.viewContract).toHaveBeenCalledWith(
            { id: 'provider' },
            'paid-media-livepeer-v1.testnet',
            'get_governance_state',
            {},
        );
        const [, accountId, transactions] = state.send.mock.calls[0];
        expect(accountId).toBe('buyer.testnet');
        expect(transactions).toHaveLength(1);
        expect(transactions[0]).toMatchObject({
            receiverId: 'usdc.testnet',
            actions: [{
                methodName: 'ft_transfer_call',
                args: {
                    receiver_id: 'paid-media-livepeer-v1.testnet',
                    amount: '2000001',
                    memo: 'YouTick Livepeer ticket purchase',
                    msg: JSON.stringify({ action: 'buy_ticket', publication_id: 'job-001' }),
                },
                deposit: 1n,
            }],
        });
        await expect(buyLivepeerTicket(wallet as never, 'buyer.testnet', {
            ...PUBLICATION,
            availability: 'SALES_SUSPENDED',
        })).rejects.toThrow('livepeer_sales_closed');
        expect(state.send).toHaveBeenCalledOnce();
    });

    it('sends one USDC transaction without provisioning a legacy key for playback v2', async () => {
        state.featureFlags.enablePlaybackAuthorizerV2 = true;
        state.viewContract.mockResolvedValueOnce({ new_purchases_paused: false });
        const wallet = {
            signAndSendTransaction: vi.fn().mockResolvedValue({}),
            signAndSendTransactions: vi.fn(),
        };

        await buyLivepeerTicket(wallet, 'buyer.testnet', PUBLICATION);

        expect(wallet.signAndSendTransaction).toHaveBeenCalledOnce();
        expect(wallet.signAndSendTransaction.mock.calls[0][0]).toMatchObject({
            receiverId: 'usdc.testnet',
            actions: [{
                methodName: 'ft_transfer_call',
                args: {
                    receiver_id: 'paid-media-livepeer-v1.testnet',
                    amount: '2000001',
                },
            }],
        });
        expect(wallet.signAndSendTransaction.mock.calls[0][0].actions).toHaveLength(1);
        expect(wallet.signAndSendTransactions).not.toHaveBeenCalled();
        expect(state.send).not.toHaveBeenCalled();
    });

    it('includes the existing device on every public purchase with one signature and storage first', async () => {
        state.featureFlags.publicTestnetVideoV1 = true;
        state.featureFlags.enablePlaybackAuthorizerV2 = true;
        state.viewContract.mockResolvedValue({ new_purchases_paused: false });
        const wallet = { signAndSendTransaction: vi.fn().mockResolvedValue({}), signAndSendTransactions: vi.fn(), signMessage: vi.fn() };
        await buyLivepeerTicket(wallet, 'buyer.testnet', PUBLICATION);
        await buyLivepeerTicket(wallet, 'buyer.testnet', { ...PUBLICATION, publication_id: 'job-002' });
        expect(state.prepare).toHaveBeenCalledTimes(2);
        expect(wallet.signAndSendTransaction).toHaveBeenCalledTimes(2);
        for (const [transaction] of wallet.signAndSendTransaction.mock.calls) {
            expect(transaction.actions).toHaveLength(1);
            expect(JSON.parse(transaction.actions[0].args.msg).playback_session).toEqual(await state.prepare.mock.results[0].value);
        }
        expect(state.prepare.mock.invocationCallOrder[0]).toBeLessThan(wallet.signAndSendTransaction.mock.invocationCallOrder[0]);
        expect(wallet.signMessage).not.toHaveBeenCalled();
        expect(wallet.signAndSendTransactions).not.toHaveBeenCalled();
        state.prepare.mockRejectedValue(new Error('device_session_storage_unavailable'));
        await expect(buyLivepeerTicket(wallet, 'buyer.testnet', PUBLICATION)).rejects.toThrow('device_session_storage_unavailable');
        expect(wallet.signAndSendTransaction).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['paused', { new_purchases_paused: true }, 'livepeer_sales_closed'],
        ['invalid', { new_purchases_paused: 'false' }, 'invalid_livepeer_governance_state'],
    ])('does not send a wallet transaction when Market state is %s', async (
        _label,
        governance,
        expectedError,
    ) => {
        state.viewContract.mockResolvedValueOnce(governance);
        const wallet = { signAndSendTransaction: vi.fn(), signAndSendTransactions: vi.fn() };

        await expect(buyLivepeerTicket(wallet, 'buyer.testnet', PUBLICATION))
            .rejects.toThrow(expectedError);

        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
        expect(wallet.signAndSendTransactions).not.toHaveBeenCalled();
        expect(state.send).not.toHaveBeenCalled();
    });

    it('does not send a wallet transaction when Market state cannot be read', async () => {
        state.viewContract.mockRejectedValueOnce(new Error('RPC unavailable'));
        const wallet = { signAndSendTransaction: vi.fn(), signAndSendTransactions: vi.fn() };

        await expect(buyLivepeerTicket(wallet, 'buyer.testnet', PUBLICATION))
            .rejects.toThrow('RPC unavailable');

        expect(wallet.signAndSendTransaction).not.toHaveBeenCalled();
        expect(wallet.signAndSendTransactions).not.toHaveBeenCalled();
        expect(state.send).not.toHaveBeenCalled();
    });

    it('checks entitlement against the v1 market and job ID', async () => {
        state.viewContract.mockResolvedValueOnce(true);

        await expect(hasLivepeerEntitlement('buyer.testnet', 'job-001')).resolves.toBe(true);
        expect(state.viewContract).toHaveBeenCalledWith(
            { id: 'provider' },
            'paid-media-livepeer-v1.testnet',
            'has_entitlement',
            { account_id: 'buyer.testnet', publication_id: 'job-001' },
        );
    });

    it('reads processing state and direct publication pages', async () => {
        state.viewContract
            .mockResolvedValueOnce({
                job_id: 'job-001',
                creator_id: 'creator.testnet',
                status: 'Authorized',
                upload_public_key: 'ed25519:11111111111111111111111111111111',
            })
            .mockResolvedValueOnce([PUBLICATION]);

        await expect(readLivepeerMediaJob('job-001')).resolves.toEqual({
            job_id: 'job-001',
            creator_id: 'creator.testnet',
            status: 'Authorized',
            upload_public_key: 'ed25519:11111111111111111111111111111111',
        });
        await expect(readLivepeerPublications(0, 24)).resolves.toEqual([PUBLICATION]);
        expect(state.viewContract).toHaveBeenLastCalledWith(
            { id: 'provider' },
            'paid-media-livepeer-v1.testnet',
            'get_publications',
            { from_index: '0', limit: 24 },
        );
    });

    it('waits outside the UI component for the exact authorized upload key', async () => {
        vi.useFakeTimers();
        state.viewContract
            .mockRejectedValueOnce(new Error('finality_lag'))
            .mockRejectedValueOnce(new Error('finality_lag'))
            .mockRejectedValueOnce(new Error('finality_lag'))
            .mockRejectedValueOnce(new Error('finality_lag'))
            .mockRejectedValueOnce(new Error('finality_lag'))
            .mockResolvedValueOnce({
                job_id: 'job-001',
                creator_id: 'creator.testnet',
                status: 'Authorized',
                upload_public_key: 'ed25519:11111111111111111111111111111111',
            });

        const pending = waitForAuthorizedLivepeerJob(
            'job-001',
            'creator.testnet',
            'ed25519:11111111111111111111111111111111',
        );
        await vi.advanceTimersByTimeAsync(31_000);

        await expect(pending).resolves.toBeUndefined();
        expect(state.viewContract).toHaveBeenCalledTimes(6);
        vi.useRealTimers();
    });

    it('rejects another creator before reading their upload progress', async () => {
        state.viewContract.mockResolvedValueOnce({
            job_id: 'job-001', creator_id: 'another.testnet', status: 'Authorized',
            upload_public_key: 'ed25519:11111111111111111111111111111111',
        });
        await expect(readLivepeerUploadProgress('job-001', 'creator.testnet'))
            .rejects.toThrow('livepeer_job_creator_mismatch');
        expect(state.viewContract).toHaveBeenCalledTimes(1);
    });

    it('composes upload progress reads outside the UI component', async () => {
        const job = {
            job_id: 'job-001',
            creator_id: 'creator.testnet',
            status: 'Authorized',
            upload_public_key: 'ed25519:11111111111111111111111111111111',
        } as const;
        state.viewContract.mockResolvedValueOnce(job).mockResolvedValueOnce(null);

        await expect(readLivepeerUploadProgress('job-001', 'creator.testnet')).resolves.toEqual({
            job,
            publication: null,
            expired: false,
        });
        expect(state.viewContract).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['before the deadline', 1, false],
        ['at the deadline', 0, true],
        ['after the deadline', -1, true],
    ])('uses the on-chain beta deadline %s', async (_label, offset, expired) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-09-05T12:00:00Z'));
        state.featureFlags.publicTestnetBeta = true;
        const job = {
            job_id: 'job-001', creator_id: 'creator.testnet', status: 'Authorized',
            upload_public_key: 'ed25519:11111111111111111111111111111111',
        };
        state.viewContract.mockResolvedValueOnce(job).mockResolvedValueOnce(null)
            .mockResolvedValueOnce({
                creator_id: job.creator_id, generation: 1,
                deadline_at_ms: String(Date.now() + offset),
            });

        await expect(readLivepeerUploadProgress('job-001')).resolves.toEqual({
            job, publication: null, expired,
        });
        expect(state.viewContract).toHaveBeenLastCalledWith(
            { id: 'provider' }, 'paid-media-livepeer-v1.testnet',
            'get_public_testnet_beta_job', { job_id: 'job-001' },
        );
        expect(state.send).not.toHaveBeenCalled();
    });

    it.each([
        null,
        { creator_id: 'other.testnet', generation: 1, deadline_at_ms: '1788609600000' },
        { creator_id: 'creator.testnet', generation: 2, deadline_at_ms: '1788609600000' },
        { creator_id: 'creator.testnet', generation: 1, deadline_at_ms: 'invalid' },
        { creator_id: 'creator.testnet', generation: 1, deadline_at_ms: '9007199254740992' },
        { creator_id: 'creator.testnet', generation: 1, deadline_at_ms: '0' },
    ])('does not invent an expiry from an invalid beta marker: %j', async (marker) => {
        state.featureFlags.publicTestnetBeta = true;
        state.viewContract.mockResolvedValueOnce({
            job_id: 'job-001', creator_id: 'creator.testnet', status: 'Authorized',
            upload_public_key: 'ed25519:11111111111111111111111111111111',
        }).mockResolvedValueOnce(null).mockResolvedValueOnce(marker);

        await expect(readLivepeerUploadProgress('job-001'))
            .rejects.toThrow('invalid_livepeer_beta_deadline');
    });

    it('preserves an existing publication without applying the upload deadline', async () => {
        state.featureFlags.publicTestnetBeta = true;
        state.viewContract.mockResolvedValueOnce({
            job_id: 'job-001', creator_id: 'creator.testnet', status: 'Published',
            upload_public_key: 'ed25519:11111111111111111111111111111111',
        }).mockResolvedValueOnce(PUBLICATION);

        await expect(readLivepeerUploadProgress('job-001')).resolves.toMatchObject({
            publication: PUBLICATION, expired: false,
        });
        expect(state.viewContract).toHaveBeenCalledTimes(2);
    });

    it('reports an unreadable deadline instead of assuming processing or expiry', async () => {
        state.featureFlags.publicTestnetBeta = true;
        state.viewContract.mockResolvedValueOnce({
            job_id: 'job-001', creator_id: 'creator.testnet', status: 'Authorized',
            upload_public_key: 'ed25519:11111111111111111111111111111111',
        }).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('RPC unavailable'));

        await expect(readLivepeerUploadProgress('job-001')).rejects.toThrow('RPC unavailable');
    });

    it('recognizes a publication that becomes visible after an expired observation', async () => {
        state.featureFlags.publicTestnetBeta = true;
        const job = {
            job_id: 'job-001', creator_id: 'creator.testnet', status: 'Authorized',
            upload_public_key: 'ed25519:11111111111111111111111111111111',
        };
        state.viewContract.mockResolvedValueOnce(job).mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ creator_id: job.creator_id, generation: 1, deadline_at_ms: '1' });
        await expect(readLivepeerUploadProgress('job-001')).resolves.toMatchObject({ expired: true });

        state.viewContract.mockResolvedValueOnce({ ...job, status: 'Published' })
            .mockResolvedValueOnce(PUBLICATION);
        await expect(readLivepeerUploadProgress('job-001')).resolves.toMatchObject({
            publication: PUBLICATION, expired: false,
        });
    });

    it('does not mistake an unavailable publication count for an empty studio', async () => {
        state.viewContract.mockResolvedValueOnce(null);
        await expect(readLivepeerPublicationsCount()).rejects.toThrow('invalid_livepeer_publication_count');
    });

    it('preserves the full unsigned 128-bit creator balance and rejects overflow', async () => {
        const max = (1n << 128n) - 1n;
        state.viewContract.mockResolvedValueOnce(String(max)).mockResolvedValueOnce(String(max + 1n));
        await expect(readCreatorBalance('creator.testnet')).resolves.toBe(String(max));
        await expect(readCreatorBalance('creator.testnet')).rejects.toThrow('invalid_creator_balance');
    });

    it('reads and withdraws the creator USDC balance', async () => {
        state.viewContract.mockResolvedValueOnce('1960000');
        const wallet = { signAndSendTransaction: vi.fn().mockResolvedValue({}) };

        await expect(readCreatorBalance('creator.testnet')).resolves.toBe('1960000');
        await withdrawCreatorBalance(wallet as never);

        expect(wallet.signAndSendTransaction).toHaveBeenCalledWith({
            receiverId: 'paid-media-livepeer-v1.testnet',
            actions: [expect.objectContaining({
                methodName: 'withdraw_creator_balance',
                args: {},
                deposit: 0n,
            })],
        });
    });
});
