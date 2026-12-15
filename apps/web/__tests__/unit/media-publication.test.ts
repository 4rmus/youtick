import { STREAM_PROFILE } from '../../../../protocol/paid-media-v1/stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
    viewContract: vi.fn(),
}));

vi.mock('@/lib/constants', () => ({
    APP_CONFIG: { mediaBridgeUrl: 'https://bridge.youtick.net' },
    NEAR_CONFIG: {
        marketContractId: 'market.testnet',
        usdcContractId: 'usdc.testnet',
    },
}));

vi.mock('@/lib/near', () => ({
    getProvider: () => ({ id: 'provider' }),
    viewContract: state.viewContract,
}));
import {
    mediaPublicationCoverUrl,
    parseMediaPublication,
    readCreatorBalance,
    readMediaPublicationsCount,
    readMediaJob,
    readMediaUploadProgress,
    readMediaPublications,
    readMediaPublication,
    type MediaPublication,
} from '@/lib/media-publication';

const PUBLICATION = { ...STREAM_PROFILE,
    publication_id: 'job-001',
    creator_id: 'creator.testnet',
    title: 'Paid video',
    price_usdc: '2000001',
    generation: 1,
    playback_id: 'playback_001',
    availability: 'ACTIVE',
    published_at_ms: 1_785_589_300_000,
} satisfies MediaPublication;

describe('Media publication UI boundary', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.viewContract.mockReset();
    });

    afterEach(() => vi.useRealTimers());

    it('excludes retired publications from individual and catalog reads', async () => {
        const retired = { ...PUBLICATION, profile_config_sha256: '0'.repeat(64) };
        state.viewContract.mockResolvedValueOnce(retired).mockResolvedValueOnce([retired, PUBLICATION]);
        await expect(readMediaPublication('job-001')).resolves.toBeNull();
        await expect(readMediaPublications(0, 24)).resolves.toEqual([PUBLICATION]);
    });

    it('reads only a publication bound to the requested job', async () => {
        state.viewContract.mockResolvedValueOnce(PUBLICATION);

        await expect(readMediaPublication('job-001')).resolves.toEqual(PUBLICATION);
        expect(state.viewContract).toHaveBeenCalledWith(
            { id: 'provider' },
            'market.testnet',
            'get_publication',
            { publication_id: 'job-001' },
        );
        expect(() => parseMediaPublication({ ...PUBLICATION, publication_id: 'job-002' }, 'job-001'))
            .toThrow('invalid_livepeer_publication');
        expect(() => parseMediaPublication({ ...PUBLICATION, availability: 'UNKNOWN' }, 'job-001'))
            .toThrow('invalid_livepeer_publication');
    });

    it('derives the public cover route from publication identity and generation', () => {
        expect(mediaPublicationCoverUrl(PUBLICATION)).toBe(
            'https://bridge.youtick.net/v1/publication-covers/job-001/1',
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

        await expect(readMediaJob('job-001')).resolves.toEqual({
            job_id: 'job-001',
            creator_id: 'creator.testnet',
            status: 'Authorized',
            upload_public_key: 'ed25519:11111111111111111111111111111111',
        });
        await expect(readMediaPublications(0, 24)).resolves.toEqual([PUBLICATION]);
        expect(state.viewContract).toHaveBeenLastCalledWith(
            { id: 'provider' },
            'market.testnet',
            'get_publications',
            { from_index: '0', limit: 24 },
        );
    });

    it('rejects another creator before reading their upload progress', async () => {
        state.viewContract.mockResolvedValueOnce({
            job_id: 'job-001', creator_id: 'another.testnet', status: 'Authorized',
            upload_public_key: 'ed25519:11111111111111111111111111111111',
        });
        await expect(readMediaUploadProgress('job-001', 'creator.testnet'))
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

        await expect(readMediaUploadProgress('job-001', 'creator.testnet')).resolves.toEqual({
            job,
            publication: null,
            expired: false,
        });
        expect(state.viewContract).toHaveBeenCalledTimes(2);
    });

    it('does not mistake an unavailable publication count for an empty studio', async () => {
        state.viewContract.mockResolvedValueOnce(null);
        await expect(readMediaPublicationsCount()).rejects.toThrow('invalid_livepeer_publication_count');
    });

    it('preserves the full unsigned 128-bit creator balance and rejects overflow', async () => {
        const max = (1n << 128n) - 1n;
        state.viewContract.mockResolvedValueOnce(String(max)).mockResolvedValueOnce(String(max + 1n));
        await expect(readCreatorBalance('creator.testnet')).resolves.toBe(String(max));
        await expect(readCreatorBalance('creator.testnet')).rejects.toThrow('invalid_creator_balance');
    });

});
