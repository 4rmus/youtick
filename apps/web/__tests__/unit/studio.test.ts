import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { UploadForm, studioPrice } from '@/components/v2/UploadForm';
import { validUploadTitle } from '@/lib/v2/upload';

vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@/lib/constants', async (original) => {
    const constants = await original<typeof import('@/lib/constants')>();
    return { ...constants, FEATURE_FLAGS: { ...constants.FEATURE_FLAGS, enablePaidMediaLivepeerV1: true } };
});
vi.mock('@/components/v2/NearAuthV2Provider', () => ({
    useNearAuthV2: () => ({
        config: { marketContractId: 'market.testnet' },
        session: { status: 'signed_in', accountId: 'artist.testnet' },
    }),
}));
vi.mock('@tanstack/react-query', () => ({ useQuery: () => ({ data: '5000000' }) }));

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
        expect(html).toContain('MP4, MOV, AVI, WEBM, WMV, MKV, FLV');
        expect(html).toContain('Ticket price');
        expect(html).toContain('Upload fee');
        expect(html).toMatch(/<button[^>]*disabled/);
    });
});
