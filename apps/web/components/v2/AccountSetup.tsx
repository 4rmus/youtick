'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { accountReady, prepareAccount, type SetupPurpose } from '@/lib/v2/account-setup';
import { useNearAuthV2 } from './NearAuthV2Provider';

/** Do not expose a deposit address or charge a new creator until final state confirms readiness. */
export function AccountSetup({ purpose, tr, children }: { purpose: SetupPurpose; tr: boolean; children: ReactNode }) {
    const { config, session, view } = useNearAuthV2();
    const account = session.status === 'signed_in' && !session.viewerOnly ? session : null;
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const operation = useRef<AbortController | null>(null);
    useEffect(() => () => operation.current?.abort(), []);
    const readiness = useQuery({
        queryKey: ['v2AccountReady', config.auth.network, account?.accountId, purpose],
        queryFn: () => accountReady(account!, purpose, view),
        enabled: !!account, retry: false, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
    });

    async function prepare() {
        if (!account || operation.current) return;
        const popup = window.open('about:blank', 'youtick-setup', 'width=480,height=720');
        if (!popup) return setError(tr ? 'Açılır pencereye izin verip tekrar dene.' : 'Allow pop-ups and try again.');
        const controller = new AbortController();
        operation.current = controller;
        setBusy(true);
        setError('');
        try {
            await prepareAccount(config, account, purpose, view, popup, controller.signal);
            controller.signal.throwIfAborted();
            const result = await readiness.refetch({ throwOnError: true });
            if (!result.data) throw new Error('account_not_ready');
        } catch (reason) {
            if (!controller.signal.aborted) setError(reason instanceof Error && reason.message === 'account_changed'
                ? (tr ? 'Giriş yaptığın hesapla devam et.' : 'Use the same account you signed in with.')
                : (tr ? 'Hesap doğrulanamadı. Tekrar dene.' : 'Could not verify your account. Try again.'));
        } finally {
            operation.current = null;
            if (!controller.signal.aborted) setBusy(false);
        }
    }

    if (!account) return null;
    if (readiness.isFetching || busy) return <p role="status">{tr ? 'Hesabın kontrol ediliyor…' : 'Checking your account…'}</p>;
    if (readiness.isError) return <p role="alert">{tr ? 'Hesap bilgileri alınamadı.' : 'Account details unavailable.'}{' '}
        <button type="button" className="min-h-11 underline" onClick={() => void readiness.refetch()}>{tr ? 'Tekrar dene' : 'Retry'}</button>
    </p>;
    if (readiness.data) return children;
    return <div className="space-y-2 text-sm">
        <p>{tr ? 'Aynı hesapla devam et. Bu adımda ödeme alınmaz.' : 'Continue with the same account. You won’t be charged at this step.'}</p>
        {error && <p role="alert" className="text-amber-200">{error}</p>}
        <Button type="button" className="min-h-12 w-full whitespace-normal" onClick={() => void prepare()}>
            {purpose === 'upload' ? (tr ? 'Yükleme için hesabımı hazırla' : 'Set up my account for uploads')
                : (tr ? 'USDC hesabımı hazırla' : 'Set up my USDC account')}
        </Button>
    </div>;
}
