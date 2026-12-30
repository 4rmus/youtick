'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Fingerprint, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { changeStudioKey, prepareGoogleStudioChange, readStudioAuthority } from '@/lib/v2/studio-recovery';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { DirectLogin, GoogleButton } from './DirectLogin';
import { SignedInBar } from './SignInPanel';

function message(code: string, tr: boolean) {
    switch (code) {
        case 'prf_unavailable':
        case 'passkey_unavailable':
            return tr ? 'Bu geçiş anahtarı veya tarayıcı kurtarmayı desteklemiyor. Başka bir uyumlu cihaz dene.'
                : 'This passkey or browser does not support recovery. Try another compatible device.';
        case 'recovery_key_mismatch':
        case 'account_changed':
            return tr ? 'Kurtarmayı açarken kullandığın geçiş anahtarını seç.'
                : 'Choose the same passkey you used to set up recovery.';
        case 'passkey_cancelled':
            return tr ? 'Doğrulama iptal edildi.' : 'Verification cancelled.';
        case 'google_not_verified':
            return tr ? 'Google doğrulaması tamamlanamadı. Aynı Google hesabıyla tekrar dene.'
                : 'Google verification failed. Try again with the same Google account.';
        case 'studio_login_expired':
        case 'link_expired':
            return tr ? 'Doğrulama süresi doldu. Çıkış yapıp aynı hesapla tekrar gir.'
                : 'Verification expired. Sign out and sign in again with the same account.';
        case 'studio_pending':
            return tr ? 'Onay bekleniyor. Durumu kontrol et. Yeni bir istek için beş dakika bekle.'
                : 'Approval is pending. Check the status. Wait five minutes before making a new request.';
        default:
            return tr ? 'Stüdyo yetkisi doğrulanamadı. Önce durumu kontrol et.'
                : 'Studio access could not be confirmed. Check the status first.';
    }
}

type GooglePrompt = Awaited<ReturnType<typeof prepareGoogleStudioChange>>;

export function StudioRecovery({ tr }: { tr: boolean }) {
    const { config, session, view, completeDirect } = useNearAuthV2();
    const active = session.status === 'signed_in' ? session : undefined;
    const restore = active?.studioRecovery;
    const studio = active?.studio;
    const [approved, setApproved] = useState(false);
    const [preferPasskey, setPreferPasskey] = useState(false);
    const [prompt, setPrompt] = useState<GooglePrompt | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const operation = useRef<AbortController | null>(null);
    // Connecting or disconnecting a wallet updates the session object without changing the signed-in device.
    useEffect(() => () => operation.current?.abort(), [active?.deviceSession]);
    const state = useQuery({
        queryKey: ['studioRecovery', config.marketContractId, studio?.creatorId, studio?.publicKey],
        enabled: !!config.direct?.recoveryEnabled && !!studio,
        queryFn: async () => {
            if (!studio) throw new Error('studio_unavailable');
            const record = await readStudioAuthority(config, studio.creatorId, view);
            if (record) {
                if (record.creator_public_key !== studio.publicKey) throw new Error('studio_authority_changed');
                return record.google ? 'google' : 'protected';
            }
            const allowed = await view(config.marketContractId, 'can_enroll_studio_recovery', { creator_id: studio.creatorId });
            if (typeof allowed !== 'boolean') throw new Error('studio_unavailable');
            return allowed ? 'available' : 'waiting';
        },
        retry: false, gcTime: 0, refetchOnWindowFocus: false,
    });
    if (!config.direct?.recoveryEnabled || !active?.deviceSession || !active.direct || (!restore && !studio)) return null;
    const { deviceSession, direct } = active;
    const { userId } = direct;
    const canChooseGoogle = config.direct.googleRecoveryEnabled && direct.googleLogin;
    const google = restore ? !!restore.authority.google : !!canChooseGoogle && !preferPasskey;
    const paused = google && !config.direct.googleRecoveryEnabled;
    const ready = restore ? !paused && restore.authority.epoch < 32 : state.data === 'available' && !state.isError;
    const input = { config, userId, deviceSession, view };
    const intent = restore ? { kind: 'recover' as const, ...restore } : { kind: 'enroll' as const, studio: studio! };

    function cancel() {
        operation.current?.abort();
        operation.current = null;
        setApproved(false);
        setPrompt(null);
        setError('');
        setBusy(false);
    }

    async function consent(accept: boolean) {
        cancel();
        setApproved(accept);
        if (!accept || !google) return;
        // Obtain a purpose-bound nonce only after the artist has approved this exact change.
        const controller = new AbortController();
        operation.current = controller;
        setBusy(true);
        try {
            const pending = await prepareGoogleStudioChange({ ...input, signal: controller.signal }, intent);
            if (!controller.signal.aborted) setPrompt(pending);
        } catch (reason) {
            if (!controller.signal.aborted) {
                cancel();
                setError(reason instanceof Error ? reason.message : 'studio_unavailable');
            }
        } finally {
            if (operation.current === controller) setBusy(false);
        }
    }

    const verify = async (checkOnly: boolean, token?: string) => {
        if (busy || (!checkOnly && (!ready || !approved)) || (operation.current && !prompt)) return;
        if (!checkOnly && google && (!token || !prompt || !operation.current)) return;
        const controller = operation.current ?? new AbortController();
        const { signal } = controller;
        operation.current = controller;
        setApproved(false);
        setPrompt(null);
        setBusy(true);
        setError('');
        try {
            if (!checkOnly) {
                if (google) await prompt!.finish(token!, signal);
                else await changeStudioKey({ ...input, signal }, intent);
            }
            signal.throwIfAborted();
            if (restore) {
                // A late reply or reload may find an already committed key. Reopen using
                // the active session and Market's current epoch without resubmitting.
                const latest = await readStudioAuthority(config, restore.creatorId, view);
                signal.throwIfAborted();
                if (!latest || latest.epoch <= restore.authority.epoch || !!latest.google !== google
                    || latest.recovery_public_key !== restore.authority.recovery_public_key) throw new Error('studio_pending');
                await completeDirect({ accountId: userId, deviceSession, linkToken: direct.linkToken, googleLogin: direct.googleLogin,
                    ckdKey: active.ckdKey, gateKeys: active.gateKeys.filter(key => key.gateAccountId.startsWith('private:')) }, true);
            } else {
                const refreshed = await state.refetch();
                if (refreshed.data !== 'protected' && refreshed.data !== 'google') throw new Error('studio_pending');
            }
        } catch (reason) {
            if (!signal.aborted) {
                const code = reason instanceof Error ? reason.message : 'studio_unavailable';
                setError(google && ['account_changed', 'identity_failed', 'recovery_key_mismatch'].includes(code) ? 'google_not_verified' : code);
            }
        } finally {
            if (operation.current === controller) {
                operation.current = null;
                setBusy(false);
            }
        }
    };

    return <Card lang={tr ? 'tr' : 'en'} className="mx-auto w-full max-w-5xl space-y-3 rounded-2xl p-5 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="flex items-center gap-2 text-lg font-semibold">
                <Fingerprint className="size-5 shrink-0" aria-hidden="true" />
                {restore ? (tr ? 'Stüdyonu bu tarayıcıya taşı' : 'Move Studio to this browser')
                    : tr ? 'Stüdyo kurtarma' : 'Studio recovery'}
            </h2>
            {restore && <SignedInBar tr={tr} busy={busy} />}
        </div>
        {restore ? <p className="text-sm text-zinc-300">{tr
            ? 'Önceki tarayıcı yayın yetkisini kaybeder. Eserlerin ve kazanç cüzdanın korunur. Yarım kalan bir yükleme için tekrar ödeme yapmadan önce önceki siparişi kontrol et.'
            : 'Your previous browser will lose publishing access. Your works and payout wallet stay the same. Check any unfinished order before paying again.'}</p>
            : state.isLoading ? <p role="status">{tr ? 'Kontrol ediliyor…' : 'Checking…'}</p>
            : state.isError ? <p role="alert">{message('', tr)}</p>
            : state.data === 'google' && !config.direct.googleRecoveryEnabled ? null
            : state.data === 'google' ? <p role="status">{tr
                ? 'Google ile kurtarma açık. Yeni bir cihazda aynı Google hesabıyla Stüdyonu taşıyabilirsin.'
                : 'Google recovery is on. Move Studio to another device with the same Google account.'}</p>
            : state.data === 'protected' ? <p role="status">{tr
                ? 'Kurtarma açık. Yeni bir cihazda aynı hesap ve geçiş anahtarıyla Stüdyonu taşıyabilirsin.'
                : 'Recovery is on. Move Studio to another device with the same account and passkey.'}</p>
            : state.data === 'waiting' ? <p>{tr
                ? 'Kurtarma ilk ücretli yüklemeni etkinleştirdikten sonra açılabilir. O zamana kadar site verilerini koru.'
                : 'Recovery requires an activated paid upload. Keep this browser’s site data until setup is complete.'}</p>
            : null}
        {(paused || (state.data === 'google' && !config.direct.googleRecoveryEnabled)) && <p role="alert">{tr
            ? 'Google ile kurtarma şu anda kapalı. Yetkili tarayıcıdaki site verilerini koru.'
            : 'Google recovery is paused. Keep the site data in your authorized browser.'}</p>}
        {restore && restore.authority.epoch >= 32 && <p role="alert">{tr ? 'Bu test hesabının taşıma sınırına ulaşıldı.' : 'This test account has reached the transfer limit.'}</p>}
        {ready && !restore && canChooseGoogle && <fieldset disabled={busy} className="flex flex-wrap gap-x-6 text-sm">
            <legend>{tr ? 'Kurtarma yöntemini seç' : 'Choose your recovery method'}</legend>
            {(['Google', tr ? 'Geçiş anahtarı' : 'Passkey']).map((label, index) =>
                <label key={label} className="flex min-h-11 items-center gap-2">
                    <input type="radio" name="studio-recovery" checked={preferPasskey === !!index}
                        onChange={() => { cancel(); setPreferPasskey(!!index); }} />{label}
                </label>)}
        </fieldset>}
        {ready && (google ? <p className="text-sm text-zinc-300">{tr
            ? 'YouTick, Google hesabını doğrulayarak yayın erişimini geri verebilir. Bu seçim kalıcıdır. Kurtarma sonrası yeni bir kazanç cüzdanı bağlayamazsın. Bağlı cüzdanın değişmez.'
            : 'YouTick can restore publishing access after verifying your Google account. This choice is permanent. You cannot link a new payout wallet after recovery. An existing wallet stays unchanged.'}</p>
            : !restore && <p className="text-sm text-zinc-300">{tr
                ? 'Başka cihazlarında da kullanabileceğin bir geçiş anahtarı seç. Kurtarma bu anahtara kalıcı olarak bağlanır. Onay tamamlanana kadar site verilerini silme.'
                : 'Choose a passkey available on your other devices. Recovery stays tied to this passkey. Keep your site data until setup is confirmed.'}</p>)}
        {ready && !restore && !google && direct.linkToken ? <DirectLogin turkish={tr} link /> : ready && <>
            <label className="flex min-h-11 items-center gap-3 text-sm">
                <input type="checkbox" checked={approved} disabled={busy} onChange={event => void consent(event.target.checked)} />
                {restore ? (tr ? 'Bu tarayıcıya yayın yetkisi veriyorum.' : 'Authorize this browser to publish.')
                    : google ? (tr ? 'Kurtarmayı bu Google hesabına bağlamak istiyorum.' : 'Use this Google account for Studio recovery.')
                    : tr ? 'Kurtarmayı bu geçiş anahtarına bağlamak istiyorum.' : 'Use this passkey for Studio recovery.'}
            </label>
            {busy && <p role="status" className="flex items-center gap-2 text-sm"><Loader2 className="size-4 animate-spin" aria-hidden="true" />
                {tr ? 'Doğrulanıyor…' : 'Verifying…'}</p>}
            {google ? prompt && <GoogleButton tr={tr} studioStep={prompt.step}
                onExpired={() => { cancel(); setError('google_not_verified'); }}
                onCredential={(step, token) => { if (step === prompt.step) void verify(false, token); }} />
                : <Button className="min-h-11 max-w-full whitespace-normal" disabled={busy || !approved} onClick={() => void verify(false)}>
                    {restore ? (tr ? 'Geçiş anahtarıyla taşı' : 'Move with passkey')
                        : tr ? 'Kurtarmayı aç' : 'Enable recovery'}
                </Button>}
        </>}
        {error && <p role="alert" className="text-sm text-amber-200">{message(error, tr)}</p>}
        {(error || (!restore && state.isError)) && <Button variant="outline" disabled={busy} onClick={() => void verify(true)}>
            {tr ? 'Durumu kontrol et' : 'Check status'}
        </Button>}
    </Card>;
}
