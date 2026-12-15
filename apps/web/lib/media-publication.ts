import { isStreamPublication } from '../../../protocol/paid-media-v1/stream';
import { APP_CONFIG, NEAR_CONFIG } from '@/lib/constants';
import { getProvider, viewContract } from '@/lib/near';
import { observeVideoState } from '@/lib/video-measurements';

const JOB_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const PLAYBACK_ID_PATTERN = /^[A-Za-z0-9_-]{6,128}$/;

export type MediaPublication = {
    publication_id: string;
    creator_id: string;
    title: string;
    price_usdc: string;
    generation: number;
    playback_id: string;
    availability: 'ACTIVE' | 'SALES_SUSPENDED' | 'TAKEDOWN';
    published_at_ms: number;
};

export type MediaJob = {
    job_id: string;
    creator_id: string;
    status: 'Authorized' | 'Published';
    upload_public_key: string;
    generation?: number;
    created_at_ms?: number;
    upload_key_expires_at_ms?: string;
    expected_source_bytes?: string;
    title?: string;
    price_usdc?: string;
    profile_id?: string;
    profile_config_sha256?: string;
    fee_asset?: string;
    fee_quote_hash?: string;
};

export async function readMediaJob(jobId: string): Promise<MediaJob | null> {
    requireJobId(jobId);
    const value = await viewContract<unknown>(
        getProvider(),
        NEAR_CONFIG.marketContractId,
        'get_media_job',
        { job_id: jobId },
    );
    if (value === null) return null;
    if (!value || typeof value !== 'object') throw new Error('invalid_livepeer_media_job');
    const job = value as Record<string, unknown>;
    if (job.job_id !== jobId
        || typeof job.creator_id !== 'string'
        || !job.creator_id
        || !['Authorized', 'Published'].includes(String(job.status))
        || typeof job.upload_public_key !== 'string'
        || !job.upload_public_key.startsWith('ed25519:')) {
        throw new Error('invalid_livepeer_media_job');
    }
    return {
        job_id: jobId,
        creator_id: job.creator_id,
        status: job.status as MediaJob['status'],
        upload_public_key: job.upload_public_key,
        profile_config_sha256: typeof job.profile_config_sha256 === 'string' ? job.profile_config_sha256 : undefined,
    };
}

export async function readMediaUploadProgress(jobId: string, creatorId?: string): Promise<{
    job: MediaJob;
    publication: MediaPublication | null;
    expired: boolean;
    deadlineAtMs?: number;
}> {
    const job = await readMediaJob(jobId);
    if (!job) throw new Error('livepeer_job_missing');
    if (creatorId !== undefined && job.creator_id !== creatorId) {
        throw new Error('livepeer_job_creator_mismatch');
    }
    const publication = await readMediaPublication(jobId);
    return { job, publication, expired: false };
}

export async function readMediaPublications(
    fromIndex: number,
    limit: number,
): Promise<MediaPublication[]> {
    if (!Number.isSafeInteger(fromIndex) || fromIndex < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('invalid_livepeer_publication_page');
    }
    const values = await viewContract<unknown[]>(
        getProvider(),
        NEAR_CONFIG.marketContractId,
        'get_publications',
        { from_index: String(fromIndex), limit },
    );
    if (!Array.isArray(values)) throw new Error('invalid_livepeer_publication_page');
    return values.filter(isStreamPublication).map((value) => {
        const id = value && typeof value === 'object'
            ? (value as Record<string, unknown>).publication_id
            : null;
        if (typeof id !== 'string') throw new Error('invalid_livepeer_publication');
        return parseMediaPublication(value, id);
    });
}

export async function readMediaPublicationsCount(): Promise<number> {
    const value = await viewContract<unknown>(
        getProvider(),
        NEAR_CONFIG.marketContractId,
        'get_publications_count',
        {},
    );
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) {
        throw new Error('invalid_livepeer_publication_count');
    }
    const count = Number(value);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('invalid_livepeer_publication_count');
    return count;
}

export async function readCreatorBalance(accountId: string): Promise<string> {
    const value = await viewContract<unknown>(
        getProvider(),
        NEAR_CONFIG.marketContractId,
        'get_creator_balance',
        { creator_id: accountId },
    );
    if (typeof value !== 'string' || !/^[0-9]{1,39}$/.test(value) || BigInt(value) >= (1n << 128n)) {
        throw new Error('invalid_creator_balance');
    }
    return value;
}

export async function readMediaPublication(jobId: string): Promise<MediaPublication | null> {
    requireJobId(jobId);
    const value = await viewContract<unknown>(
        getProvider(),
        NEAR_CONFIG.marketContractId,
        'get_publication',
        { publication_id: jobId },
    );
    if (value === null) return null;
    if (!isStreamPublication(value)) return null;
    const publication = parseMediaPublication(value, jobId);
    observeVideoState('PUBLICATION_OBSERVED', publication.published_at_ms);
    return publication;
}

export function parseMediaPublication(value: unknown, jobId: string): MediaPublication {
    requireJobId(jobId);
    if (!value || typeof value !== 'object') throw new Error('invalid_livepeer_publication');
    const publication = value as Record<string, unknown>;
    if (publication.publication_id !== jobId
        || typeof publication.creator_id !== 'string'
        || typeof publication.title !== 'string'
        || !publication.title.trim()
        || typeof publication.price_usdc !== 'string'
        || !/^[1-9][0-9]{0,19}$/.test(publication.price_usdc)
        || BigInt(publication.price_usdc) < 2_000_000n
        || !Number.isSafeInteger(publication.generation)
        || Number(publication.generation) < 1
        || typeof publication.playback_id !== 'string'
        || !PLAYBACK_ID_PATTERN.test(publication.playback_id)
        || !['ACTIVE', 'SALES_SUSPENDED', 'TAKEDOWN'].includes(String(publication.availability))
        || !Number.isSafeInteger(publication.published_at_ms)
        || Number(publication.published_at_ms) < 1) {
        throw new Error('invalid_livepeer_publication');
    }
    return publication as MediaPublication;
}

export function formatUsdc(value: string): string {
    const amount = BigInt(value);
    const whole = amount / 1_000_000n;
    const fraction = (amount % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
    return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function mediaPublicationCoverUrl(
    publication: Pick<MediaPublication, 'publication_id' | 'generation'>,
): string | null {
    try {
        const url = new URL(
            `/v1/publication-covers/${encodeURIComponent(publication.publication_id)}/${publication.generation}`,
            APP_CONFIG.mediaBridgeUrl,
        );
        if (url.protocol !== 'https:' || url.username || url.password) return null;
        return url.toString();
    } catch {
        return null;
    }
}

function requireJobId(jobId: string): void {
    if (!JOB_ID_PATTERN.test(jobId)) throw new Error('invalid_livepeer_job');
}
