'use client';

import { useEffect, useState } from 'react';
import { ChevronDown, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { buildRefundArgs, refundRequestExpiry, type MarketBinding } from '@/lib/ticket-keys/messages';
import type { TicketKey } from '@/lib/ticket-keys/keys';
import { CANCELLATION_DAYS } from '@/components/legal/legal-facts';
import { refundDeadline, refundRequestable, type MarketTicket } from '@/lib/v2/tickets';
import { readRefundStatus, refundErrorMessage, submitRefundRequest, validRefundReason, type RefundStatus } from '@/lib/v2/refunds';

export const REFUND_REQUEST_ADDRESS = 'contact@youtick.net';

/** The e-mail fallback when the request inbox cannot be reached. The signed arguments only allow a refund to the buyer's account. */
export function refundRequestMailto(input: { ticketId: string; reason: string; args: ReturnType<typeof buildRefundArgs> }): string {
    const subject = `Refund request ${input.ticketId.slice(0, 8)}`;
    const body = [
        'What went wrong:',
        input.reason.trim(),
        '',
        'Signed refund request (do not edit):',
        JSON.stringify(input.args),
    ].join('\n');
    return `mailto:${REFUND_REQUEST_ADDRESS}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

export const TAKEDOWN_REASON = 'The video was removed (takedown).';

export function RefundRequest({ binding, ticket, accountId, paymentServiceUrl, takenDown, turkish: tr, purchase, onChange }: {
    binding: MarketBinding; ticket: TicketKey; accountId: string; paymentServiceUrl: string | null;
    takenDown: boolean; turkish: boolean; purchase: MarketTicket; onChange: () => void;
}) {
    const [open, setOpen] = useState(false);
    const [reason, setReason] = useState('');
    const [busy, setBusy] = useState<'sending' | 'checking' | null>(null);
    const [result, setResult] = useState<RefundStatus | null>(null);
    const [pendingKnown, setPendingKnown] = useState(false);
    const [error, setError] = useState('');
    const [mailto, setMailto] = useState('');
    const [now, setNow] = useState(Date.now);
    const date = (ms: number) => new Date(ms).toLocaleString(tr ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
    const eligible = refundRequestable(purchase, now, takenDown);
    const text = takenDown ? TAKEDOWN_REASON : reason;
    const count = [...reason.trim()].length;

    useEffect(() => {
        if (!open) return;
        const timer = setInterval(() => setNow(Date.now()), 30_000);
        return () => clearInterval(timer);
    }, [open]);

    async function check() {
        if (!paymentServiceUrl) return;
        setBusy('checking');
        setError('');
        try {
            const latest = await readRefundStatus(paymentServiceUrl, binding, ticket);
            setResult(latest);
            setPendingKnown(false);
            setMailto('');
            if (latest.status === 'processing' || latest.status === 'refunded' || purchase.status === 'refunded') onChange();
        } catch {
            setError(tr ? 'Başvuru durumu alınamadı. Daha önce başvurduysan tekrar göndermeden önce durumu yenile.'
                : 'Status unavailable. If you already applied, check again before resubmitting.');
        } finally {
            setBusy(null);
        }
    }

    async function send() {
        const time = Date.now();
        setNow(time);
        if (busy || !validRefundReason(text) || !refundRequestable(purchase, time, takenDown)) return;
        setBusy('sending');
        setError('');
        try {
            const args = buildRefundArgs({ binding, ticket, refundTo: accountId, expiresAtMs: refundRequestExpiry(time) });
            const fallback = refundRequestMailto({ ticketId: ticket.ticketId, reason: text, args });
            if (!paymentServiceUrl) {
                setMailto(fallback);
                return;
            }
            try {
                const receipt = await submitRefundRequest(paymentServiceUrl, args, text);
                setResult({ status: 'pending', ...receipt });
            } catch (cause) {
                const code = cause instanceof Error ? cause.message : '';
                if (code === 'refund_request_pending') {
                    setPendingKnown(true);
                    setResult(null);
                    await check();
                    return;
                }
                if (['refund_request_failed', 'refund_service_unreachable', 'internal_error', 'refund_inbox_unavailable'].includes(code)) {
                    // A timeout may follow a successful insert. Look for the receipt before offering e-mail.
                    const latest = await readRefundStatus(paymentServiceUrl, binding, ticket).catch(() => null);
                    if (latest && latest.status !== 'none' && latest.status !== 'declined') {
                        setResult(latest);
                        if (latest.status !== 'pending') onChange();
                        return;
                    }
                    setMailto(fallback);
                }
                setError(refundErrorMessage(code, tr));
            }
        } catch {
            setError(tr ? 'Başvuru hazırlanamadı. Biletlerini yenile.' : 'Could not prepare the request. Refresh your tickets.');
        } finally {
            setBusy(null);
        }
    }

    const status = result?.status;
    const showForm = eligible && (!status || status === 'none' || status === 'declined');
    const canCancel = purchase.status === 'purchased' && now < Number(purchase.purchased_at_ms) + CANCELLATION_DAYS * 86400000;
    return <div className="border-t border-white/10 pt-1 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
            <button className="flex min-h-11 items-center gap-2 font-medium" aria-expanded={open} onClick={() => {
                if (!open) {
                    setNow(Date.now());
                    if (!busy) void check();
                }
                setOpen(!open);
            }}>
                {tr ? 'İade ve başvuru takibi' : 'Refunds and request status'}
                <ChevronDown className={`size-4 ${open ? 'rotate-180' : ''}`} />
            </button>
            {open && paymentServiceUrl && <button disabled={!!busy} className="flex min-h-11 items-center gap-2 text-indigo-200" onClick={() => void check()}>
                <RefreshCw className={`size-4 ${busy === 'checking' ? 'animate-spin' : ''}`} />{tr ? 'Durumu yenile' : 'Refresh status'}
            </button>}
        </div>
        {open && <div className="space-y-3 pb-1 leading-relaxed text-zinc-300">
            {busy === 'checking' && <p role="status">{tr ? 'Başvuru aranıyor…' : 'Checking your request…'}</p>}
            {result && result.status !== 'none' && <div role="status" className="rounded-xl border border-indigo-300/25 bg-indigo-400/10 p-4">
                <p className="font-semibold text-white">{result.status === 'declined' ? (tr ? 'Başvuru reddedildi' : 'Request declined')
                    : result.status === 'refunded' ? (tr ? 'İade tamamlandı' : 'Refund completed')
                    : result.status === 'processing' ? (tr ? 'İade işleniyor' : 'Refund processing')
                    : (tr ? 'Başvuru alındı' : 'Request received')}</p>
                <p>{tr ? 'Başvuru kodu' : 'Request code'} · {result.requestId.slice(0, 8).toUpperCase()}</p>
                {result.status === 'pending' && <p>{now > result.answerByMs
                    ? (tr ? 'Yanıt süresi geçti. Başvuru kodunla destek alabilirsin.' : 'The response is overdue. Contact support with your request code.')
                    : (tr ? 'Son yanıt tarihi · ' + date(result.answerByMs) : 'Response due by ' + date(result.answerByMs) + '.')}</p>}
                <a href={`mailto:${REFUND_REQUEST_ADDRESS}?subject=Refund%20${result.requestId}`} className="mt-2 inline-block underline underline-offset-4">{tr ? 'Destek al' : 'Contact support'}</a>
            </div>}
            {pendingKnown && <p role="status">{refundErrorMessage('refund_request_pending', tr)}</p>}
            {error && <p role="alert" className="text-amber-200">{error}</p>}
            {!pendingKnown && busy !== 'checking' && (!status || status === 'none' || status === 'declined') && (showForm ? <>
                <p>{takenDown ? (tr ? 'Eser kaldırıldı. Bu bilet için süre sınırı olmadan iade isteyebilirsin.' : 'This work was removed. You can request a refund without a deadline.')
                    : <>
                        {canCancel && (tr ? 'İzlemeye başlamadıysan ilk 14 gün içinde cayabilirsin. ' : 'Before playback, you may cancel within 14 days. ')}
                        {tr ? 'Teknik sorunları veya tanıtımdan farklı bir içeriği buradan bildir.' : 'Report technical issues or content that differs from its description.'}
                        <strong className="mt-1 block text-white">{tr ? 'Son başvuru' : 'Apply by'} · {date(refundDeadline(purchase))}</strong>
                    </>}</p>
                <p>{tr ? '72 saat içinde yanıt verilir. Onaylanırsa tam tutar youtick bakiyene döner.'
                    : 'We reply within 72 hours. If approved, the full amount returns to your youtick balance.'}</p>
                {!takenDown && <label className="block">
                    <span className="flex flex-wrap justify-between gap-1 font-medium text-white">{tr ? 'Başvuru nedeni' : 'Reason for request'}
                        <span className="text-xs text-zinc-300">{count} / {tr ? '1.000' : '1,000'}</span>
                    </span>
                    <textarea disabled={!!busy} className="mt-2 min-h-24 w-full rounded-xl border border-white/40 bg-black/40 px-3 py-2 text-base text-white"
                        placeholder={tr ? 'En az 10 karakter yaz.' : 'Enter at least 10 characters.'} value={reason}
                        onChange={event => { setReason(event.target.value); setMailto(''); setError(''); }} />
                    {count > 0 && !validRefundReason(reason) && <span>{refundErrorMessage('invalid_reason', tr)}</span>}
                </label>}
                {!mailto ? <Button className="min-h-11 rounded-full px-5" disabled={!validRefundReason(text) || !!busy} onClick={() => void send()}>
                    {busy && <Loader2 className="size-4 animate-spin" />}
                    {paymentServiceUrl ? (tr ? 'İade talebini gönder' : 'Send refund request') : (tr ? 'E-posta hazırla' : 'Prepare e-mail')}
                </Button> : <>
                    <a className="inline-flex min-h-11 items-center underline" href={mailto}>{tr ? 'E-posta uygulamasında aç' : 'Open in your e-mail app'}</a>
                    <p>{tr ? 'E-postayı kendin göndermelisin. Bu ekran e-postayla yapılan başvuruları izleyemez.' : 'Send the prepared e-mail yourself. E-mail requests cannot be tracked here.'}</p>
                </>}
            </> : <p>{tr ? 'Bu bilet için yeni başvuru açılamıyor. ' : 'New requests are unavailable for this ticket. '}
                <a className="underline" href={`mailto:${REFUND_REQUEST_ADDRESS}`}>{tr ? 'Destek al' : 'Contact support'}</a></p>)}
        </div>}
    </div>;
}
