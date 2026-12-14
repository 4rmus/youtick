import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadForm, uploadErrorMessage } from '@/components/v2/UploadForm';
import { MyTickets } from '@/components/v2/MyTickets';
import { InviteAccept } from '@/components/v2/InviteAccept';
import { LivepeerAdmissionDeniedError } from '@/lib/livepeer-upload';

const ui = vi.hoisted(() => ({
    tr: true, status: 'signed_out', invite: null as null | { error: string } | { amountMicro: string },
}));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@/hooks/useBrowserLanguages', () => ({ useBrowserLanguages: () => ({ turkish: ui.tr, languages: [ui.tr ? 'tr-TR' : 'en-GB'] }) }));
vi.mock('@/lib/constants', async original => {
    const constants = await original<typeof import('@/lib/constants')>();
    return { ...constants, FEATURE_FLAGS: { ...constants.FEATURE_FLAGS, enablePaidMediaLivepeerV1: true } };
});
vi.mock('@/components/v2/NearAuthV2Provider', () => ({
    useNearAuthV2: () => ({
        config: { marketContractId: 'market.testnet' }, invite: ui.invite,
        pendingGates: [{ gateAccountId: 'old.testnet', state: 'error', error: 'ckd_account_changed' }],
        session: { status: ui.status, accountId: 'artist.testnet', gateKeys: [], error: 'popup_blocked' },
    }),
}));
vi.mock('@tanstack/react-query', () => ({ useQuery: ({ queryKey }: { queryKey: string[] }) => ({ data: queryKey[0] === 'v2Tickets' ? { tickets: [] } : '7500000' }) }));

beforeEach(() => { ui.tr = true; ui.status = 'signed_out'; ui.invite = null; });

describe('Turkish creator screens', () => {
    it('keeps Studio sign-in, errors and the application link in Turkish', () => {
        ui.status = 'error';
        const html = renderToStaticMarkup(createElement(UploadForm));
        expect(html).toContain('href="/tr/apply"');
        expect(html).toContain('Google veya geçiş anahtarıyla gir');
        expect(html).toContain('Giriş penceresi engellendi');
        expect(html).not.toMatch(/Creator studio|Sign in|Upload a screening/);
    });

    it('labels the signed-in account, file picker, ticket price, fee and balance', () => {
        ui.status = 'signed_in';
        const html = renderToStaticMarkup(createElement(UploadForm));
        for (const label of ['Çıkış yap', 'Video dosyası', 'Bilet fiyatı', 'Yükleme ücreti', '7,5 USDC', 'Öde ve yükle']) {
            expect(html).toContain(label);
        }
        expect(html).not.toMatch(/Signed in as|Choose a video|Upload fee|Discard permanently/);
    });

    it('distinguishes a refused upload from an already paid one without leaking unknown errors', () => {
        expect(uploadErrorMessage(new Error('provider_admission_closed'), false, true)).toContain('Ücret alınmadı');
        expect(uploadErrorMessage(new Error('provider_admission_closed'), true, true)).toContain('Ücret ödendi');
        expect(uploadErrorMessage(new LivepeerAdmissionDeniedError('daily_limit', null), false, true)).toContain('UTC');
        expect(uploadErrorMessage(new LivepeerAdmissionDeniedError('source_too_large', null), false, true)).toContain('boyutu');
        expect(uploadErrorMessage(new Error('near_auth_login_cancelled'), true, true)).toContain('Önceki ödemen geçerli');
        expect(uploadErrorMessage(new Error('near_auth_login_cancelled'), true)).not.toContain('payment was not approved');
        expect(uploadErrorMessage(new Error('internal-marker'), true, true)).not.toMatch(/internal-marker|Resume/);
    });

    it('explains how to recover earlier tickets with the same account', () => {
        ui.status = 'signed_in';
        const html = renderToStaticMarkup(createElement(MyTickets));
        expect(html).toContain('Eski biletleri bul');
        expect(html).toContain('farklı bir hesap');
        expect(html).not.toMatch(/Find earlier tickets|security update|That sign-in/);
    });

    it('covers invalid, valid, successful and already used invitations in both languages', () => {
        const invite = (code: string | null) => renderToStaticMarkup(createElement(InviteAccept, { code }));
        const code = 'yt_' + 'x'.repeat(24);
        expect(invite(null)).toContain('Davet bağlantısı geçersiz');
        expect(invite(code)).toContain('Daveti kabul et');
        ui.status = 'signed_in';
        ui.invite = { amountMicro: '5500000' };
        expect(invite(code)).toContain('5,5 USDC');
        ui.invite = { error: 'invite_already_used' };
        expect(invite(code)).toContain('daha önce');
        ui.tr = false;
        expect(invite(code)).toContain('This account has already used an invite.');
    });
});
