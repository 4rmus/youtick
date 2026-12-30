'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { canRequest, cardAmount, creatorPayouts, type CreatorPayoutOverview, type CreatorPayoutRow } from '@/lib/v2/creator-payouts';
import type { V2Config } from '@/lib/v2/config';
import type { StudioKey } from '@/lib/v2/direct-studio';

function statusLabel(status: NonNullable<CreatorPayoutRow['request']>['status'], tr: boolean) {
    switch (status) {
        case 'requested': return tr ? 'Talep incelemede' : 'Request in review';
        case 'approved': return tr ? 'Onaylandı, transfer bekleniyor' : 'Approved, awaiting transfer';
        case 'paid': return tr ? 'Ödendi' : 'Paid';
        case 'declined': return tr ? 'Talep reddedildi' : 'Request declined';
        case 'cancelled': return tr ? 'Ödeme iptal edildi' : 'Payout cancelled';
    }
}

export function CreatorCardPayouts({ config, studio, tr }: { config: V2Config; studio: StudioKey; tr: boolean }) {
    const [data, setData] = useState<CreatorPayoutOverview | null>(null);
    const [confirmed, setConfirmed] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const active = useRef<AbortController | null>(null);

    useEffect(() => {
        const close = () => {
            active.current?.abort();
            active.current = null;
            setData(null);
            setConfirmed('');
            setBusy(false);
            setError('');
        };
        window.addEventListener('pagehide', close);
        return () => {
            active.current?.abort();
            window.removeEventListener('pagehide', close);
        };
    }, []);

    async function check(currency?: string) {
        if (active.current || (currency && (!data || confirmed !== currency))) return;
        const controller = new AbortController();
        active.current = controller;
        setBusy(true);
        setConfirmed('');
        setError('');
        try {
            const result = await creatorPayouts(config, studio, controller.signal, currency && data ? { snapshot: data, currency } : undefined);
            if (!controller.signal.aborted) setData(result);
        } catch (reason) {
            if (controller.signal.aborted) return;
            // A lost response may follow a committed request. Only a fresh signed read can reopen the form.
            setData(null);
            const code = reason instanceof Error ? reason.message : '';
            setError(code === 'payout_409' ? (tr ? 'Ödeme bilgileri değişti. Güncel durumu kontrol et.'
                : 'Payout details changed. Check the latest status.')
                : currency ? (tr ? 'Talebin sonucu doğrulanamadı. Tekrar göndermeden önce durumu kontrol et.'
                    : 'Request unconfirmed. Check the status before sending another request.')
                : (tr ? 'Ödeme durumu alınamadı. Hesabını kontrol edip tekrar dene.'
                    : 'Could not load payouts. Check your account and try again.'));
        } finally {
            if (active.current === controller) {
                active.current = null;
                setBusy(false);
            }
        }
    }

    return <section className="space-y-3 rounded-2xl border border-white/15 bg-zinc-950 p-4 text-sm text-zinc-300 [overflow-wrap:anywhere] sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-xl font-semibold text-white">{tr ? 'Kart satışlarından ödeme' : 'Card payouts'}</h2>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void check()}>
                {data || error ? (tr ? 'Durumu kontrol et' : 'Check status') : (tr ? 'Ödemeleri aç' : 'View payouts')}
            </Button>
        </div>
        <p>{tr ? 'YouTick talebini inceler. Onaylanan tutarı önceden doğrulanmış banka hesabına gönderir.'
            : 'YouTick reviews your request and sends the approved amount to your verified bank account.'}</p>
        {busy && <p role="status">{tr ? 'Kontrol ediliyor…' : 'Checking…'}</p>}
        {error && <p role="alert" className="text-amber-200">{error}</p>}
        {data && !data.balances.length && <p role="status">{tr ? 'Henüz kart kazancın yok.' : 'No card earnings yet.'}</p>}
        {data && !data.beneficiary_ref && data.balances.length > 0 && <p className="text-amber-200">{tr
            ? 'Ödeme talep etmek için YouTick ile banka hesabını doğrula.'
            : 'Verify your bank account with YouTick to request a payout.'}</p>}
        {data?.balances.map(row => {
            const amount = cardAmount(row.payable, row.currency, tr);
            const request = row.request;
            return <div key={row.currency} className="space-y-2 border-t border-white/10 pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>{tr ? 'Ödenebilir tutar' : 'Payable'}</span>
                    <strong className="text-lg tabular-nums text-emerald-200">{amount}</strong>
                </div>
                {request && <p role="status" className="text-indigo-200">
                    {statusLabel(request.status, tr)} · {cardAmount(request.amount_minor, row.currency, tr)}
                </p>}
                {data.beneficiary_ref && canRequest(row) && <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex min-h-11 min-w-0 flex-1 basis-64 items-center gap-3">
                        <input type="checkbox" className="size-4 shrink-0" checked={confirmed === row.currency} disabled={busy}
                            onChange={e => setConfirmed(e.target.checked ? row.currency : '')} />
                        {tr ? amount + ' tutarının doğrulanmış hesabıma ödenmesini istiyorum.'
                            : 'I request ' + amount + ' to my verified account.'}
                    </label>
                    <Button disabled={busy || confirmed !== row.currency} onClick={() => void check(row.currency)}>
                        {tr ? 'Ödeme talep et' : 'Request payout'} <span className="sr-only">{row.currency}</span>
                    </Button>
                </div>}
            </div>;
        })}
    </section>;
}
