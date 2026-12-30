'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, LockKeyhole, ReceiptText, RefreshCw, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { beginPayoutReview, type PayoutAccount, type PayoutAction, type PayoutOverview } from '@/lib/v2/payout-review';
import { GooglePrompt } from './GoogleButton';

type Step = Exclude<PayoutAction['kind'], 'list'>;
type Pending = { review: Awaited<ReturnType<typeof beginPayoutReview>>; action: PayoutAction; cursors: string[]; page: number };
const short = (value: string) => value.slice(0, 10) + '…' + value.slice(-8);
const date = (ms: number, tr: boolean) => new Date(ms).toLocaleString(tr ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'medium' });
function money(amount: number, currency: string, tr: boolean) {
    const value = String(amount).padStart(3, '0');
    return value.slice(0, -2) + (tr ? ',' : '.') + value.slice(-2) + ' ' + currency;
}

function ReviewConfirmation({ pending, tr, close, verify, fail }: {
    pending: Pending; tr: boolean; close: () => void; verify: () => void; fail: () => void;
}) {
    const { action, review } = pending;
    const dialog = useRef<HTMLDialogElement>(null);
    const [google, setGoogle] = useState(false);
    const [confirming, setConfirming] = useState(false);
    useLayoutEffect(() => {
        const node = dialog.current!;
        node.showModal();
        return () => node.close();
    }, []);
    const title = {
        list: tr ? 'Kayıtları görüntüle' : 'View records',
        approve: tr ? 'Talebi onayla' : 'Approve request',
        record: tr ? 'Dekontu kaydet' : 'Save receipt',
        cancel: tr ? 'Onayı iptal et' : 'Cancel approval',
        decline: tr ? 'Talebi reddet' : 'Decline request',
    }[action.kind];
    return <dialog ref={dialog} aria-labelledby="review-title" onCancel={event => { event.preventDefault(); close(); }}
        className="m-auto max-h-[90dvh] w-[min(26rem,92vw)] space-y-4 rounded-2xl border border-white/20 bg-zinc-950 p-5 text-sm text-white backdrop:bg-black/80 [overflow-wrap:anywhere]">
        <h2 id="review-title" className="text-xl font-semibold">{title}</h2>
        {'creator' in action && <>
            <p><strong>{money(action.amount_minor, action.currency, tr)}</strong> · {action.creator}</p>
            <p>{action.kind === 'approve'
                ? (tr ? 'Alıcı kaydı' : 'Beneficiary record') + ' · ' + action.beneficiary_ref
                : action.receipt_ref + ' · ' + date(action.paid_at_ms, tr)}</p>
        </>}
        {'approval_id' in action && <p>{tr ? 'Onay numarası' : 'Approval ID'} · {action.approval_id}</p>}
        {action.kind === 'decline' && <p>{tr ? 'Talep numarası' : 'Request ID'} · {action.request_id}</p>}
        {confirming ? <p role="status">{tr ? 'Doğrulanıyor…' : 'Verifying…'}</p>
            : google ? <Button className="w-full" onClick={() => { setConfirming(true); verify(); }}>
                {tr ? 'Geçiş anahtarıyla doğrula' : 'Verify with passkey'}
            </Button> : <>
                <p>{tr ? 'Bu işlem için Google hesabını ve ardından geçiş anahtarını doğrula.'
                    : 'Verify this action with your Google account and then your passkey.'}</p>
                <GooglePrompt config={review.config} tr={tr} step={review.step} onExpired={fail} onCredential={(step, token) => {
                    if (step !== review.step) return;
                    try { review.google(token); setGoogle(true); } catch { fail(); }
                }} />
            </>}
        <Button className="w-full" variant="ghost" onClick={close}><LockKeyhole />{tr ? 'Kilitle' : 'Lock'}</Button>
    </dialog>;
}

export function PayoutReview() {
    const { turkish: tr } = useBrowserLanguages();
    const [data, setData] = useState<PayoutOverview | null>(null);
    const [pages, setPages] = useState(['']);
    const [historyPage, setHistoryPage] = useState(0);
    const [form, setForm] = useState<{ account: PayoutAccount; step: Step } | null>(null);
    const [pending, setPending] = useState<Pending | null>(null);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const request = useRef<AbortController | null>(null);
    const changing = useRef(false);

    function lock() {
        request.current?.abort();
        request.current = null;
        setPending(null);
        setData(null);
        setForm(null);
        setMessage('');
        setError(changing.current ? 'unconfirmed' : '');
        changing.current = false;
        setBusy(false);
        setPages(['']);
        setHistoryPage(0);
    }

    useEffect(() => {
        window.addEventListener('pagehide', lock);
        const timer = data && window.setTimeout(lock, 5 * 60_000);
        return () => {
            window.removeEventListener('pagehide', lock);
            if (timer) clearTimeout(timer);
        };
    }, [data]);
    useEffect(() => () => request.current?.abort(), []);

    function failure(reason: unknown) {
        const changed = changing.current;
        lock();
        const code = reason instanceof Error ? reason.message : '';
        setError(code === 'review_403' || code === 'review_401' ? (tr ? 'Yetkili hesap doğrulanamadı.' : 'Reviewer verification failed.')
            : code === 'review_400' ? (tr ? 'İşlem bilgilerini kontrol et.' : 'Check the transaction details.')
            : code === 'review_409' ? (tr ? 'Bakiye, talep, alıcı veya dekont bilgileri değişti. Kayıtları yeniden kontrol et.'
                : 'Balance, request, beneficiary or receipt mismatch. Check the records again.')
            : code === 'refresh' ? (tr ? 'Kayıt doğrulandı. Listeyi yeniden aç.' : 'Record confirmed. Reopen the list.')
            : changed ? 'unconfirmed'
            : tr ? 'Doğrulama tamamlanamadı. Yetkili Google hesabını ve kayıtlı geçiş anahtarını kullan.'
                : 'Verification failed. Use your authorized Google account and registered passkey.');
    }

    async function run(action: PayoutAction = { kind: 'list' }, cursors = pages, page = historyPage) {
        if (request.current) return;
        const controller = new AbortController();
        request.current = controller;
        setBusy(true);
        setError('');
        setMessage('');
        try {
            const review = await beginPayoutReview(action, cursors.at(-1)!, page, controller.signal);
            if (controller.signal.aborted) return;
            const timer = window.setTimeout(() => {
                if (request.current === controller) failure(new Error('expired'));
            }, Math.max(0, review.expires - Date.now()));
            controller.signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
            setPending({ review, action, cursors, page });
        } catch (reason) {
            if (!controller.signal.aborted) failure(reason);
        }
    }

    async function verify() {
        const controller = request.current;
        if (!pending || !controller) return;
        const { review, action, cursors, page } = pending;
        try {
            const result = await review.finish(() => { changing.current = action.kind !== 'list'; });
            if (controller.signal.aborted) return;
            controller.abort();
            request.current = null;
            changing.current = false;
            setPending(null);
            setBusy(false);
            setData(result);
            setPages(cursors);
            setHistoryPage(page);
            setForm(null);
            if (result.outcome === 'duplicate') setMessage(tr ? 'Bu kayıt zaten mevcut. Güncel durumu kontrol et.' : 'Already recorded. Check the current status.');
            else if (action.kind === 'approve') setMessage(tr ? 'Tutar onaylandı. Banka transferi henüz doğrulanmadı.' : 'Amount approved. The bank transfer is still unconfirmed.');
            else if (action.kind === 'record') setMessage(tr ? 'Dekont kaydedildi. Bakiye güncellendi.' : 'Receipt saved. Balance updated.');
            else if (action.kind === 'cancel') setMessage(tr ? 'Onay iptal edildi.' : 'Approval cancelled.');
            else if (action.kind === 'decline') setMessage(tr ? 'Talep reddedildi.' : 'Request declined.');
        } catch (reason) {
            if (!controller.signal.aborted) failure(reason);
        }
    }

    return <div lang={tr ? 'tr' : 'en'} className="mx-auto max-w-5xl space-y-6 text-white">
        {pending && <ReviewConfirmation pending={pending} tr={tr} close={lock} verify={() => void verify()}
            fail={() => failure(new Error('review_401'))} />}
        <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
                <p className="mb-2 flex items-center gap-2 text-sm font-medium text-indigo-200"><ShieldCheck className="size-4" />
                    {tr ? 'Yönetim · Test ağı' : 'Administration · Testnet'}</p>
                <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{tr ? 'Sanatçı ödemeleri' : 'Creator payments'}</h1>
            </div>
            {data && <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void run()}><RefreshCw />{tr ? 'Yenile' : 'Refresh'}</Button>
                <Button size="sm" variant="ghost" onClick={lock}><LockKeyhole />{tr ? 'Kilitle' : 'Lock'}</Button>
            </div>}
        </div>
        <p className="text-sm leading-relaxed text-zinc-300">{tr
            ? 'Talebi ve doğrulanmış alıcıyı kontrol et. Bankada tamamlanan transferin dekontunu kaydet. Bu ekran para göndermez.'
            : 'Check the request and verified beneficiary. Record the receipt after the bank transfer clears. This screen never sends money.'}</p>
        {error && <p className="text-sm text-red-200" role="alert">{error === 'unconfirmed'
            ? (tr ? 'Sonuç doğrulanamadı. Transferi tekrarlama. Önce geçmişi kontrol et.' : 'Outcome unconfirmed. Do not repeat the transfer. Check the history first.')
            : error}</p>}
        {busy || message ? <p role="status" className="text-sm text-indigo-200">{busy ? (tr ? 'Doğrulanıyor…' : 'Verifying…') : message}</p> : null}
        {!data ? <Button disabled={busy} onClick={() => void run()}><LockKeyhole />{tr ? 'Yetkili girişi' : 'Verify access'}</Button> : <>
            <section className="space-y-3">
                <h2 className="text-xl font-semibold">{tr ? 'Kart hakedişleri' : 'Card balances'}</h2>
                {!data.accounts.length && !data.unavailable?.length && <p>{tr ? 'Bu sayfada hakediş yok.' : 'No balances on this page.'}</p>}
                {data.unavailable?.map(creator => <div key={creator} className="rounded-xl border border-amber-200/30 p-4 text-sm text-amber-200">
                    <p>{tr ? 'Bakiye doğrulanamadı. Ödeme yapmadan önce bu hesabı incele.' : 'Balance unavailable. Review this account before paying.'}</p>
                    <code className="break-all">{creator}</code>
                </div>)}
                {data.accounts.map(account => {
                    const { creator, currency, payable, pending, approval, review, offset, request, beneficiary_current } = account;
                    const stale = !!request && beneficiary_current !== true;
                    const blocked = stale || offset > 0 || (review && !payable)
                        || (approval?.amount_minor ?? request?.amount_minor ?? 0) > payable;
                    const show = (step: Step) => { setMessage(''); setForm({ account, step }); };
                    return <article key={creator + currency} className="min-w-0 rounded-2xl border border-white/15 bg-zinc-950 p-4 sm:p-5">
                        <div className="grid items-center gap-4 lg:grid-cols-[1.3fr_1.55fr_1.5fr]">
                            <div>
                                <p className={`mb-1 text-sm font-medium ${blocked ? 'text-amber-200' : approval ? 'text-indigo-200' : 'text-zinc-300'}`}>
                                    {blocked ? (tr ? 'İnceleme gerekiyor' : 'Review required') : approval ? (tr ? 'Dekont bekliyor' : 'Awaiting receipt')
                                        : request ? (tr ? 'Onay bekliyor' : 'Awaiting approval') : (tr ? 'Talep yok' : 'No request')}</p>
                                <code className="text-sm">{short(creator)}</code>
                            </div>
                            <dl className="grid grid-cols-2 gap-3 [overflow-wrap:anywhere]">
                                {[[tr ? 'Ödenebilir' : 'Payable', payable], [tr ? 'Bekleyen' : 'Pending', pending]].map(([label, amount], i) =>
                                    <div key={label}><dt className="text-xs text-zinc-400">{label}</dt>
                                        <dd className={`mt-1 text-lg font-semibold tabular-nums ${!i ? 'text-emerald-200' : ''}`}>{money(Number(amount), currency, tr)}</dd></div>)}
                            </dl>
                            <div className="flex flex-wrap gap-2 lg:justify-end">
                                {approval ? <>
                                    <Button size="sm" disabled={busy} onClick={() => show('record')}>{tr ? 'Dekont ekle' : 'Add receipt'}</Button>
                                    <Button size="sm" variant="outline" disabled={busy} onClick={() => show('cancel')}>{tr ? 'Onayı iptal et' : 'Cancel approval'}</Button>
                                </> : <>
                                    <Button size="sm" disabled={busy || !request || blocked} onClick={() => show('approve')}>{tr ? 'Ödemeyi incele' : 'Review payment'}</Button>
                                    {request && <Button size="sm" variant="outline" disabled={busy} onClick={() => show('decline')}>{tr ? 'Talebi reddet' : 'Decline request'}</Button>}
                                </>}
                            </div>
                        </div>
                        {request && !approval && <p className="mt-3 text-sm text-indigo-200">{tr ? 'Talep' : 'Requested'} · {money(request.amount_minor, currency, tr)} · {date(request.requested_at_ms, tr)}</p>}
                        {approval && <p className="mt-3 text-sm text-indigo-200">{tr ? 'Onaylanan tutar' : 'Approved amount'} · {money(approval.amount_minor, currency, tr)} · {date(approval.approved_at_ms, tr)}</p>}
                        {approval && request && form?.account !== account && <p className="mt-2 text-sm text-zinc-300 [overflow-wrap:anywhere]">
                            {tr ? 'Sanatçı hesabı' : 'Creator account'} · <code>{creator}</code><br />
                            {tr ? 'Alıcı kaydı' : 'Beneficiary record'} · <code>{request.beneficiary_ref}</code>
                        </p>}
                        {approval && !request && <p className="mt-2 text-sm text-amber-200">{tr
                            ? 'Eski onay. Yeni transfer yapma. Banka kaydını ve geçmişi kontrol et.'
                            : 'Earlier approval. Do not send a new transfer. Reconcile the bank record and history.'}</p>}
                        {review && !blocked && <p className="mt-2 text-sm text-amber-200">{tr ? 'İncelemedeki biletler ödenebilir tutarın dışında.' : 'Tickets under review are excluded from the payable amount.'}</p>}
                        {blocked && <p className="mt-2 text-sm text-amber-200">{stale
                            ? (tr ? 'Alıcı kaydı doğrulanamadı. Transfer yapma.' : 'Beneficiary record unverified. Do not transfer.')
                            : offset > 0
                                ? (tr ? 'Mahsup bekleyen tutar' : 'Outstanding adjustment') + ' · ' + money(offset, currency, tr)
                                : (tr ? 'Transfer yapma. İade ve itiraz kayıtlarını kontrol et.' : 'Do not transfer. Check refunds and disputes.')}</p>}
                        {form?.account === account && <ReviewForm key={form.step} account={account} step={form.step} tr={tr} busy={busy}
                            close={() => setForm(null)} submit={action => void run(action, pages, 0)} />}
                    </article>;
                })}
                {(pages.length > 1 || data.next) && <div className="flex justify-between">
                    <Button disabled={busy || pages.length === 1} variant="outline" onClick={() => void run(undefined, pages.slice(0, -1))}><ChevronLeft />{tr ? 'Önceki' : 'Previous'}</Button>
                    <Button disabled={busy || !data.next} variant="outline" onClick={() => void run(undefined, [...pages, data.next!])}>{tr ? 'Sonraki' : 'Next'}<ChevronRight /></Button>
                </div>}
            </section>
            <section className="space-y-3 pt-2">
                <h2 className="flex items-center gap-2 text-xl font-semibold"><ReceiptText className="size-5" />{tr ? 'Dekont ve iptal geçmişi' : 'Receipts and cancellations'}</h2>
                {!data.history.length && <p className="text-sm text-zinc-400">{tr ? 'Henüz kayıt yok.' : 'No records yet.'}</p>}
                {data.history.map(item => <details key={item.receipt_ref ? 'paid-' + item.receipt_ref : 'cancel-' + item.approval_id} className="group border-t border-white/15 text-sm [overflow-wrap:anywhere]">
                    <summary className="grid min-h-14 cursor-pointer grid-cols-2 items-center gap-2 py-3 md:grid-cols-5">
                        <span className={item.receipt_ref ? 'text-emerald-200' : 'text-zinc-400'}>{item.receipt_ref ? (tr ? 'Ödendi' : 'Paid') : (tr ? 'İptal edildi' : 'Cancelled')}</span>
                        <strong className="tabular-nums">{money(item.amount_minor, item.currency, tr)}</strong>
                        <code className="text-xs text-zinc-300">{short(item.creator)}</code>
                        <span>{item.receipt_ref ?? '—'}</span>
                        <span className="flex items-center justify-between gap-2 text-zinc-300 max-md:col-span-2">{date(item.paid_at_ms ?? item.cancelled_at_ms!, tr)}<ChevronDown className="size-4 group-open:rotate-180" /></span>
                    </summary>
                    <div className="space-y-1 pb-4 text-zinc-300">
                        <p>{tr ? 'Sanatçı' : 'Creator'} · {item.creator}</p>
                        {item.approved_at_ms && <p>{tr ? 'Onay' : 'Approval'} · {date(item.approved_at_ms, tr)} · {item.approval_id}</p>}
                    </div>
                </details>)}
                {(historyPage > 0 || data.moreHistory) && <div className="flex justify-between">
                    <Button variant="outline" disabled={busy || !historyPage} onClick={() => void run(undefined, pages, historyPage - 1)}>{tr ? 'Daha yeni' : 'Newer'}</Button>
                    <Button variant="outline" disabled={busy || !data.moreHistory} onClick={() => void run(undefined, pages, historyPage + 1)}>{tr ? 'Daha eski' : 'Older'}</Button>
                </div>}
            </section>
        </>}
    </div>;
}

function ReviewForm({ account, step, tr, busy, close, submit }: {
    account: PayoutAccount; step: Step; tr: boolean; busy: boolean; close: () => void; submit: (action: PayoutAction) => void;
}) {
    const { creator, currency, payable, approval, request } = account;
    const [receipt, setReceipt] = useState('');
    const [time, setTime] = useState('');
    const [future, setFuture] = useState(false);
    const [checked, setChecked] = useState(false);
    const timestamp = new Date(time).getTime();
    const valid = step === 'approve' ? !!request && account.beneficiary_current === true && !approval && !account.offset && request.amount_minor <= payable
        : step === 'decline' ? !!request && !approval
        : step === 'cancel' || (!future && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(receipt) && timestamp >= approval!.approved_at_ms);
    const field = 'mt-2 block min-h-12 w-full rounded-xl border border-white/20 bg-zinc-950 px-3 text-base text-white';
    return <form className="mt-4 space-y-4 rounded-xl bg-indigo-400/10 p-4 text-sm" autoComplete="off"
        onSubmit={event => {
            event.preventDefault();
            if (!checked || !valid || busy) return;
            if (step === 'approve') submit({ kind: step, creator, currency, amount_minor: request!.amount_minor,
                approval_id: request!.request_id, beneficiary_ref: request!.beneficiary_ref, confirmed: true });
            else if (step === 'decline') submit({ kind: step, request_id: request!.request_id, not_sent: true });
            else if (step === 'cancel') submit({ kind: step, approval_id: approval!.approval_id, not_sent: true });
            else submit({ kind: step, creator, currency, amount_minor: approval!.amount_minor, approval_id: approval!.approval_id,
                paid_at_ms: timestamp, receipt_ref: receipt, confirmed: true });
        }}>
        <p className="break-all">{tr ? 'Sanatçı hesabı' : 'Creator account'} · <code>{creator}</code></p>
        {approval && <p className="break-all">{tr ? 'Onay numarası' : 'Approval ID'} · {approval.approval_id}</p>}
        {request && <>
            <p className="break-all">{tr ? 'Alıcı kaydı' : 'Beneficiary record'} · <code>{request.beneficiary_ref}</code></p>
            <p className="break-all">{tr ? 'Talep numarası' : 'Request ID'} · {request.request_id}</p>
            <p className="text-lg font-semibold">{money(request.amount_minor, currency, tr)}</p>
        </>}
        {step === 'record' && <div className="grid gap-4 sm:grid-cols-2">
            <label className="min-w-0">{tr ? 'Dekont referansı' : 'Receipt reference'}
                <input autoFocus disabled={busy} id="payout-reference" className={field} maxLength={128} value={receipt} onChange={e => { setReceipt(e.target.value.trim()); setChecked(false); }} />
            </label>
            <label className="min-w-0">{tr ? 'Transfer zamanı (yerel)' : 'Transfer time (local)'}
                <input disabled={busy} id="payout-time" className={field} type="datetime-local" step="1" value={time} onChange={e => {
                    setTime(e.target.value);
                    setFuture(new Date(e.target.value).getTime() > Date.now());
                    setChecked(false);
                }} />
            </label>
            {!valid && <p className="text-zinc-300 sm:col-span-2">{future ? (tr ? 'Transfer zamanı gelecekte olamaz.' : 'Transfer time cannot be in the future.')
                : (tr ? 'Dekont numarasını ve onaydan sonraki işlem zamanını gir.' : 'Enter a receipt reference and a transfer time after approval.')}</p>}
        </div>}
        <label className="flex min-h-11 items-center gap-3">
            <input type="checkbox" className="size-5 shrink-0" disabled={busy} checked={checked} onChange={e => setChecked(e.target.checked)} />
            {step === 'approve' ? (tr ? 'Sanatçı hesabını, tutarı ve alıcı kaydını doğrulanmış banka kayıtlarıyla karşılaştırdım.' : 'I checked the creator, amount and beneficiary against the verified bank record.')
                : step === 'record' ? (tr ? 'Transferin tamamlandığını dekonttan doğruladım.' : 'I verified the completed transfer against the receipt.')
                    : (tr ? 'Banka transferinin yapılmadığını doğruladım.' : 'I verified that no transfer was made.')}
        </label>
        <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy || !checked || !valid}>{step === 'approve' ? (tr ? 'Tutarı onayla' : 'Approve amount')
                : step === 'record' ? (tr ? 'Dekontu kaydet' : 'Save receipt')
                : step === 'decline' ? (tr ? 'Reddi doğrula' : 'Confirm decline') : (tr ? 'İptali doğrula' : 'Confirm cancellation')}</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={close}>{tr ? 'Vazgeç' : 'Dismiss'}</Button>
        </div>
    </form>;
}
