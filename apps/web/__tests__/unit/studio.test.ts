import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PublishedUpload, UploadForm, studioPrice, uploadErrorMessage } from '@/components/v2/UploadForm';
import { STREAM_PROFILE_HASH, fingerprintMediaSource, readStoredUploadDraft, setUploadDraftFlag, writeMediaUploadDraft } from '@/lib/media-upload';
import { checkStudioUpload, clearStudioUpload, validUploadTitle } from '@/lib/v2/upload';

vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@/lib/constants', async (original) => {
    const constants = await original<typeof import('@/lib/constants')>();
    return { ...constants, FEATURE_FLAGS: { ...constants.FEATURE_FLAGS, enableStream: true } };
});
vi.mock('@/components/v2/NearAuthV2Provider', () => ({
    useNearAuthV2: () => ({
        config: { marketContractId: 'market.testnet', relayerUrl: 'https://relay.example' },
        session: { status: 'signed_in', accountId: 'artist.testnet' },
    }),
}));
const screening = vi.hoisted(() => ({ details: null as { name: string } | null | undefined }));
vi.mock('@tanstack/react-query', () => ({
    useQuery: ({ queryKey }: { queryKey: string[] }) => {
        if (queryKey[0] === 'studioWork') return { data: {
            publication_id: queryKey[2], creator_id: '1'.repeat(64), generation: 1, availability: 'ACTIVE',
        } };
        if (queryKey[0] === 'screeningDetails') return { data: screening.details };
        return { data: '5000000' };
    },
}));

describe('Published screening', () => {
    it.each([
        [true, 'Tanıtımı tamamla', 'Gösterim sayfasını aç', 'Eser tanıtımını düzenle'],
        [false, 'Complete screening details', 'Open the ticket page', 'Edit screening details'],
    ] as const)('prioritizes the missing artist name and keeps the ticket page available (tr=%s)', (tr, complete, open, edit) => {
        const render = () => renderToStaticMarkup(createElement(PublishedUpload, { id: 'lp-show', title: 'Encore', tr, edit: vi.fn() }));
        screening.details = null;
        const fresh = render();
        expect(fresh).toContain('Encore');
        expect(fresh).toContain('href="/tickets/buy?publication=lp-show"');
        expect(fresh).toContain(complete);
        expect(fresh.indexOf(complete)).toBeLessThan(fresh.indexOf(open));
        screening.details = { name: 'Deniz' };
        const ready = render();
        expect(ready).not.toContain(complete);
        expect(ready).toContain(open);
        expect(ready).toContain(edit);
        expect(ready.indexOf(open)).toBeLessThan(ready.indexOf(edit));
        screening.details = undefined;
        expect(render()).not.toContain(complete);
    });
});

describe('Studio upload details', () => {
    it('checks the trimmed UTF-8 title before requesting approval', () => {
        expect(validUploadTitle('  ' + 'ş'.repeat(100) + '  ')).toBe(true);
        for (const title of ['ş'.repeat(101), 'a'.repeat(201), 'a\tb', '   ']) {
            expect(validUploadTitle(title)).toBe(false);
        }
    });

    it('uses the V2 minimum and the full supported price precision', () => {
        expect(studioPrice('5')).toBe('5000000');
        expect(studioPrice('5.123456')).toBe('5123456');
        for (const price of ['', '4.999999', '5.1234567', '5,5', '1e2', '-10']) expect(studioPrice(price)).toBeNull();
    });

    it('shows the accepted formats and distinguishes ticket price from the upload fee', () => {
        const html = renderToStaticMarkup(createElement(UploadForm));
        expect(html).toContain('20 GB');
        expect(html).toContain('MP4, MOV, AVI, WebM, WMV, MKV, FLV');
        expect(html).not.toMatch(/bytes|bayt/);
        expect(html).toContain('Ticket price');
        expect(html).toContain('Upload fee');
        expect(html).toMatch(/<button[^>]*disabled/);
    });
});

describe('Studio recovery', () => {
    const file = new File(['movie'], 'clip.mp4', { type: 'video/mp4', lastModified: 42 });
    const job = { job_id: 'lp-saved', profile_id: 'paid-media-v1', profile_config_sha256: STREAM_PROFILE_HASH, status: 'Authorized', creator_id: 'artist.testnet', title: 'Film', price_usdc: '5000000', expected_source_bytes: '5' };
    async function save(stage: 'uploading' | 'payment_pending', attempted = false) {
        writeMediaUploadDraft(job.creator_id, {
            schema: 'youtick.stream-ui-draft.v2', jobId: job.job_id, stage, paymentAttempted: attempted,
            sourceName: file.name, sourceBytes: file.size, sourceLastModified: file.lastModified,
            sourceFingerprintSha256: await fingerprintMediaSource(file), title: job.title, price: '5',
        });
    }
    it('resumes after closing the tab without persisting the file details or another account’s draft', async () => {
        await save('payment_pending');
        expect(localStorage.length).toBe(0);
        setUploadDraftFlag(job.creator_id, job.job_id, 'paymentAttempted', true);
        sessionStorage.clear();
        const view = vi.fn().mockResolvedValue(job);
        const check = (picked: File) => checkStudioUpload(view, 'market.testnet', job.creator_id, picked);
        expect(await checkStudioUpload(view, 'market.testnet', 'other.testnet', file)).toBeNull();
        expect(view).not.toHaveBeenCalled();
        await expect(check(new File(['other'], file.name, { lastModified: 42 }))).rejects.toThrow('livepeer_resume_file_mismatch');
        view.mockResolvedValueOnce(null);
        await expect(check(file)).rejects.toThrow('upload_not_confirmed');
        view.mockResolvedValueOnce({ ...job, profile_config_sha256: '0'.repeat(64) });
        await expect(check(file)).rejects.toThrow('livepeer_paid_job_conflict');
        await expect(check(file)).resolves.toMatchObject({ state: 'paid', jobId: job.job_id, title: 'Film', price: '5' });
        expect(readStoredUploadDraft(job.creator_id)?.jobId).toBe(job.job_id);
        expect(JSON.parse(localStorage.getItem(localStorage.key(0)!)!)).toEqual({
            jobId: job.job_id, sourceFingerprintSha256: await fingerprintMediaSource(file),
        });
        clearStudioUpload(job.creator_id, job.job_id);
        expect(localStorage.length).toBe(0);
    });

    it('requires the original card reference, job and amount after a closed tab', async () => {
        await save('payment_pending');
        const marker = { cardReference: 'f'.repeat(64), cardOrderId: 'a'.repeat(32) };
        writeMediaUploadDraft(job.creator_id, { ...readStoredUploadDraft(job.creator_id)!, ...marker });
        setUploadDraftFlag(job.creator_id, job.job_id, 'paymentAttempted', true);
        sessionStorage.clear();
        const paid = { ...job, fee_asset: 'CARD_USD', fee_amount: '500', fee_quote_hash: marker.cardReference, upload_public_key: '' };
        const view = vi.fn().mockResolvedValue(paid);
        const check = () => checkStudioUpload(view, 'market.testnet', job.creator_id, file);
        for (const changed of [{ fee_asset: 'USDC' }, { fee_amount: '550' }, { fee_quote_hash: 'e'.repeat(64) }]) {
            view.mockResolvedValueOnce({ ...paid, ...changed });
            await expect(check()).rejects.toThrow('livepeer_paid_job_conflict');
        }
        view.mockResolvedValueOnce({ ...paid, status: 'Voided' });
        await expect(check()).rejects.toThrow('card_upload_closed');
        await expect(check()).resolves.toMatchObject({ state: 'paid', jobId: job.job_id, needsActivation: true });
        expect(readStoredUploadDraft(job.creator_id)).toMatchObject(marker);
        clearStudioUpload(job.creator_id, job.job_id);
    });

    it('holds the payment when the recovery marker cannot be saved', async () => {
        await save('payment_pending');
        vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw new Error('storage unavailable'); });
        expect(() => setUploadDraftFlag(job.creator_id, job.job_id, 'paymentAttempted', true)).toThrow('livepeer_draft_write_failed');
        expect(readStoredUploadDraft(job.creator_id)?.paymentAttempted).toBeFalsy();
    });

    it('does not leave an unsubmitted payment behind when the tab cannot save its draft', async () => {
        await save('payment_pending');
        vi.mocked(sessionStorage.setItem).mockImplementationOnce(() => { throw new Error('storage unavailable'); });
        expect(() => setUploadDraftFlag(job.creator_id, job.job_id, 'paymentAttempted', true)).toThrow('livepeer_draft_write_failed');
        expect(localStorage.length).toBe(0);
        expect(readStoredUploadDraft(job.creator_id)?.paymentAttempted).toBeFalsy();
    });

    it('restores a matching job only for the original file and creator', async () => {
        await save('uploading');
        const view = vi.fn(async () => job);
        const check = (picked: File) => checkStudioUpload(view as never, 'market.testnet', job.creator_id, picked);
        expect(await check(file)).toMatchObject({ state: 'paid', jobId: job.job_id });
        expect(view).toHaveBeenCalledWith('market.testnet', 'get_media_job', { job_id: job.job_id });
        await expect(check(new File(['other'], file.name, { type: file.type, lastModified: 42 }))).rejects.toThrow('livepeer_resume_file_mismatch');
        view.mockResolvedValueOnce({ ...job, creator_id: 'other.testnet' });
        await expect(check(file)).rejects.toThrow('livepeer_paid_job_conflict');
        view.mockResolvedValueOnce({ ...job, price_usdc: '6000000' });
        await expect(check(file)).rejects.toThrow('livepeer_paid_job_conflict');
        view.mockResolvedValueOnce({ ...job, status: 'Published' });
        expect(await check(file)).toMatchObject({ state: 'published' });
    });

    it('lets a new file replace a completed job but never a paid job still in progress', async () => {
        await save('uploading');
        const other = new File(['next'], 'new.mp4', { type: file.type });
        const view = vi.fn().mockResolvedValueOnce(job).mockResolvedValueOnce({ ...job, status: 'Published' });
        await expect(checkStudioUpload(view, 'market.testnet', job.creator_id, other)).rejects.toThrow('livepeer_resume_file_mismatch');
        expect(readStoredUploadDraft(job.creator_id)?.jobId).toBe(job.job_id);
        expect(await checkStudioUpload(view, 'market.testnet', job.creator_id, other)).toBeNull();
        expect(readStoredUploadDraft(job.creator_id)).toBeNull();
    });

    it('distinguishes an unconfirmed attempt from a form that never reached payment', async () => {
        const missing = async () => null as never;
        sessionStorage.clear();
        await save('payment_pending');
        expect(await checkStudioUpload(missing, 'market.testnet', job.creator_id, file)).toBeNull();
        await save('payment_pending', true);
        expect(await checkStudioUpload(missing, 'market.testnet', job.creator_id, file)).toMatchObject({ state: 'pending' });
    });

    it('does not claim refunds or display raw error details when the outcome is unknown', () => {
        expect(uploadErrorMessage(new Error('upload_not_confirmed'))).not.toMatch(/returned|refund/);
        expect(uploadErrorMessage(new Error('private-marker'), true)).not.toContain('private-marker');
        expect(uploadErrorMessage(new Error('private-marker'), true)).toMatch(/Resume/);
    });
});
