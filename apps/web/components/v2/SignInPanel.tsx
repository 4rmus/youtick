'use client';

import { Loader2, LogIn, LogOut } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DirectLogin } from './DirectLogin';
import { useNearAuthV2 } from './NearAuthV2Provider';

const ERRORS: Record<string, string> = {
    studio_browser_replaced: 'Studio access moved to another browser. Sign in again to continue.',
    account_changed: 'Use the same account, or sign out before switching accounts.',
    device_session_revoked: 'Your YouTick session on this device ended. Sign in again to link it.',
    device_removal_partial: 'You were signed out. Sign in again to check the remaining tickets.',
    ckd_already_requested: 'This sign-in request has ended. Please sign in again.',
    popup_blocked: 'Your browser blocked the sign-in window. Allow pop-ups for this site and try again.',
    near_auth_login_cancelled: 'Sign-in was cancelled.',
    near_auth_access_denied: 'Sign-in was declined.',
    daily_limit_reached: 'Sign-up is paused for today. Please try again tomorrow.',
    identity_limit_reached: 'Too many sign-ins for this account today. Please try again tomorrow.',
    rate_limited: 'Too many attempts. Please wait a minute and try again.',
};

const ERRORS_TR: Record<string, string> = {
    studio_browser_replaced: 'Stüdyo erişimi başka bir tarayıcıya taşındı. Devam etmek için tekrar giriş yap.',
    account_changed: 'Aynı hesapla devam et veya hesap değiştirmek için çıkış yap.',
    device_session_revoked: 'Bu cihazdaki YouTick oturumun kapandı. Tekrar bağlamak için yeniden giriş yap.',
    device_removal_partial: 'Oturum kapandı. Kalan biletlerin bağlantısını kontrol etmek için yeniden giriş yap.',
    ckd_already_requested: 'Bu giriş isteği sona erdi. Lütfen yeniden giriş yap.',
    popup_blocked: 'Giriş penceresi engellendi. Açılır pencerelere izin verip tekrar dene.',
    near_auth_login_cancelled: 'Giriş iptal edildi.',
    near_auth_access_denied: 'Giriş onaylanmadı.',
    daily_limit_reached: 'Bugün yeni hesap açılamıyor. Lütfen yarın tekrar dene.',
    identity_limit_reached: 'Bu hesap için günlük giriş sınırına ulaştın. Lütfen yarın tekrar dene.',
    rate_limited: 'Çok fazla deneme yaptın. Lütfen bir dakika sonra tekrar dene.',
};

export function signInErrorMessage(code: string, turkish = false): string {
    if (['dependency_unavailable', 'rpc_unavailable', 'relayer_unavailable', 'private_login_unavailable'].includes(code)) {
        return turkish ? 'Giriş hizmetine geçici olarak ulaşılamıyor. Biraz sonra tekrar dene.'
            : 'Sign-in is temporarily unavailable. Please try again shortly.';
    }
    if (turkish) return ERRORS_TR[code] ?? 'Giriş tamamlanamadı. Lütfen tekrar dene.';
    return ERRORS[code] ?? 'Sign-in did not complete. Please try again.';
}

export function SignInPanel({ label, inviteCode, creator, turkish = false }: { creator?: boolean; label?: string; inviteCode?: string; turkish?: boolean }) {
    const { config, session, signIn } = useNearAuthV2();
    if (config.direct) {
        if (inviteCode) return <p role="alert">{turkish ? 'Bu davet kullanılamıyor.' : 'This invitation is unavailable.'}</p>;
        return <div className="min-w-0 space-y-3">
            <DirectLogin creator={creator} turkish={turkish} />
            {session.status === 'error' && <p role="alert" className="text-sm text-red-300">{signInErrorMessage(session.error, turkish)}</p>}
            {session.status === 'signed_in' && <SignedInBar tr={turkish} />}
        </div>;
    }
    const confirmation = session.status === 'signed_in' ? session.confirmation : undefined;
    const busy = session.status === 'signing_in' || !!confirmation?.busy;
    const error = session.status === 'error' ? session.error : confirmation && !confirmation.busy ? confirmation.error : null;
    return <div className="min-w-0 space-y-3">
        <Button className="w-full text-base" disabled={busy} onClick={() => signIn({ inviteCode, creator })}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <LogIn className="h-4 w-4" aria-hidden="true" />}
            {busy ? (turkish ? 'Giriş yapılıyor…' : 'Signing in…')
                : label ?? (turkish ? 'Google veya geçiş anahtarıyla gir' : 'Sign in with Google or a passkey')}
        </Button>
        {busy && <p className="text-sm text-muted-foreground" role="status">{turkish
            ? 'Giriş işlemi bir dakika sürebilir.'
            : 'Signing in can take up to a minute.'}</p>}
        {error && <p className="text-sm text-red-300" role="alert">{signInErrorMessage(error, turkish)}</p>}
        {session.status === 'signed_in' && <SignedInBar busy={busy} tr={turkish} />}
    </div>;
}

/** Shortens a 64-hex implicit account for display; named accounts stay as they are. */
export function shortAccountId(accountId: string): string {
    return /^[0-9a-f]{64}$/.test(accountId) ? `${accountId.slice(0, 8)}…${accountId.slice(-4)}` : accountId;
}

/** The signed-in account and a way out. The session lives in memory only, so signing out forgets it. */
export function SignedInBar({ busy = false, tr = false }: { busy?: boolean; tr?: boolean }) {
    const { session, signOut } = useNearAuthV2();
    if (session.status !== 'signed_in') return null;
    return <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        {session.viewerOnly ? <span>{tr ? 'Giriş yaptın' : 'Signed in'}</span> : <span>{tr ? 'Hesap' : 'Signed in as'} <code className="break-all text-white/80" title={session.accountId}>{shortAccountId(session.accountId)}</code></span>}
        <Button variant="outline" size="sm" className="min-h-11 gap-2" disabled={busy} onClick={signOut}>
            <LogOut className="h-4 w-4" aria-hidden="true" />{tr ? 'Çıkış yap' : 'Sign out'}
        </Button>
    </div>;
}
