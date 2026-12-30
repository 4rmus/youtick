'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Fingerprint, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { beginDirectLogin, finishDirectLogin, type Challenge, type DirectMethod } from '@/lib/v2/direct-login';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { GooglePrompt } from './GoogleButton';

export function GoogleButton({ tr, onCredential, studioStep, onExpired }: {
    tr: boolean; onCredential: (step: Challenge, token: string) => void;
    studioStep?: Challenge; onExpired?: () => void;
}) {
    const { config } = useNearAuthV2();
    return <GooglePrompt config={config} tr={tr} step={studioStep} onCredential={onCredential} onExpired={onExpired} />;
}

function failure(error: unknown, tr: boolean) {
    switch (error instanceof Error ? error.message : '') {
        case 'studio_key_mismatch': return tr ? 'Studio için ilk yüklemeni yaptığın tarayıcıyı kullan.'
            : 'Use the browser you originally used to set up Studio.';
        case 'passkey_unavailable': return tr ? 'Bu tarayıcı geçiş anahtarını desteklemiyor. Güncel bir tarayıcı dene.'
            : 'Passkeys are unavailable here. Try an up-to-date browser.';
        case 'rate_limited': return tr ? 'Çok fazla deneme yaptın. Bir dakika sonra tekrar dene.'
            : 'Too many attempts. Try again in a minute.';
        case 'link_expired': return tr ? 'Geçiş anahtarı eklemek için Google ile yeniden giriş yap.'
            : 'Sign in again with Google to add a passkey.';
        case 'account_changed': return tr ? 'Aynı hesapla giriş yap veya önce çıkış yap.'
            : 'Use the same account or sign out first.';
        default: return tr ? 'Doğrulama tamamlanamadı. Lütfen tekrar dene.' : 'Verification did not finish. Please try again.';
    }
}

export function DirectLogin({ creator = false, turkish: tr = false, link = false }: {
    creator?: boolean; turkish?: boolean; link?: boolean;
}) {
    const { config, session, completeDirect } = useNearAuthV2();
    const current = session.status === 'signed_in' ? session : null;
    const operation = useRef<AbortController | null>(null);
    const [pending, setPending] = useState<Challenge | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => () => { operation.current?.abort(); }, [session]);

    const run = useCallback(async (method: DirectMethod, google?: { step: Challenge; token: string }) => {
        if (operation.current || !config.direct) return;
        const connection = link && current?.direct?.linkToken && current.deviceSession
            ? { ...current.direct, linkToken: current.direct.linkToken, deviceSession: current.deviceSession } : undefined;
        if (link !== !!connection) return;
        const controller = new AbortController();
        const { signal } = controller;
        operation.current = controller;
        setError(null);
        setBusy(true);
        try {
            const step = pending ?? google?.step ?? await beginDirectLogin(config, method, signal, connection);
            const action = google ? { google: google.token } : pending || method === 'passkey' ? 'verify' : 'create';
            const value = await finishDirectLogin(config, step, signal, action, connection);
            if (signal.aborted) return;
            if ('challenge' in value) return setPending(value);
            if (current && current.direct?.userId !== value.accountId) throw new Error('account_changed');
            setPending(null);
            await completeDirect(value, creator || !!current?.studio);
        } catch (reason) {
            if (!signal.aborted) {
                setPending(null);
                setError(failure(reason, tr));
            }
        } finally {
            if (operation.current === controller) {
                operation.current = null;
                setBusy(false);
            }
        }
    }, [config, completeDirect, current, pending, creator, link, tr]);
    const google = useCallback((step: Challenge, token: string) => { void run('google', { step, token }); }, [run]);

    if (!config.direct || (link && !current?.direct?.linkToken)) return null;
    return <div className="min-w-0 space-y-3">
        {busy ? <p className="flex min-h-11 items-center justify-center gap-2" role="status">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />{tr ? 'Doğrulanıyor…' : 'Verifying…'}
        </p> : pending ? <>
            <p className="text-sm" role="status">{tr ? 'Az önce oluşturduğun geçiş anahtarını seç.' : 'Select the passkey you just created.'}</p>
            <Button className="w-full" onClick={() => void run(link ? 'link' : 'passkey')}>
                {tr ? 'Geçiş anahtarını doğrula' : 'Verify passkey'}
            </Button>
        </> : link ? <Button variant="outline" onClick={() => void run('link')}>
            <Fingerprint aria-hidden="true" />{tr ? 'Bu hesaba geçiş anahtarı ekle' : 'Add a passkey to this account'}
        </Button> : <>
            <GoogleButton tr={tr} onCredential={google} />
            <Button className="w-full" variant="outline" onClick={() => void run('passkey')}>
                <Fingerprint aria-hidden="true" />{tr ? 'Geçiş anahtarıyla gir' : 'Sign in with a passkey'}
            </Button>
            {!current && <Button className="w-full" variant="ghost" onClick={() => void run('register')}>
                {tr ? 'Geçiş anahtarıyla yeni hesap aç' : 'Create a new account with a passkey'}
            </Button>}
        </>}
        {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    </div>;
}
