'use client';

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, LockKeyhole, ReceiptText, RefreshCw, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { minorAmount, reviewPayouts, type PayoutAccount, type PayoutAction, type PayoutOverview } from '@/lib/v2/payout-review';

type Step = 'approve' | 'record' | 'cancel';
const short = (value: string) => value.slice(0, 10) + '…' + value.slice(-8);
const date = (ms: number, tr: boolean) => new Date(ms).toLocaleString(tr ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'medium' });
function money(amount: number, currency: string, tr: boolean) {
    const value = String(amount).padStart(3, '0');
    return value.slice(0, -2) + (tr ? ',' : '.') + value.slice(-2) + ' ' + currency;
}

export function PayoutReview() {
    const { turkish: tr } = useBrowserLanguages();
    const [data, setData] = useState<PayoutOverview | null>(null);
    const [pages, setPages] = useState(['']);
    const [historyPage, setHistoryPage] = useState(0);
    const [form, setForm] = useState<{ account: PayoutAccount; step: Step } | null>(null);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');
    const request = useRef<AbortController | null>(null);
    const changing = useRef(false);

    function lock() {
        request.current?.abort();
        request.current = null;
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

    async function run(action: PayoutAction = { kind: 'list' }, cursors = pages, page = historyPage) {
        if (request.current) return;
        const controller = new AbortController();
        changing.current = action.kind !== 'list';
        request.current = controller;
        setBusy(true);
        setError('');
        setMessage('');
        try {
            const result = await reviewPayouts(action, cursors.at(-1)!, page, controller.signal);
            if (controller.signal.aborted) return;
            setData(result);
            setPages(cursors);
            setHistoryPage(page);
            setForm(null);
            if (result.outcome === 'duplicate') setMessage(tr ? 'Bu kayıt zaten mevcut. Güncel durumu kontrol et.' : 'Already recorded. Check the current status.');
            else if (action.kind === 'approve') setMessage(tr ? 'Tutar onaylandı. Banka transferi henüz doğrulanmadı.' : 'Amount approved. The bank transfer is still unconfirmed.');
            else if (action.kind === 'record') setMessage(tr ? 'Dekont kaydedildi. Bakiye güncellendi.' : 'Receipt saved. Balance updated.');
            else if (action.kind === 'cancel') setMessage(tr ? 'Onay iptal edildi.' : 'Approval cancelled.');
        } catch (reason) {
            if (controller.signal.aborted) return;
            lock();
            const code = reason instanceof Error ? reason.message : '';
            setError(code === 'popup' ? (tr ? 'Açılır pencereye izin verip tekrar dene.' : 'Allow popups and try again.')
                : code === 'review_403' || code === 'review_401' ? (tr ? 'Yetkili hesap doğrulanamadı.' : 'Reviewer verification failed.')
                : code === 'review_400' ? (tr ? 'İşlem bilgilerini kontrol et.' : 'Check the transaction details.')
                : code === 'review_409' ? (tr ? 'Bakiye, onay veya dekont bilgileri uyuşmuyor. Kayıtları yeniden kontrol et.' : 'Balance, approval or receipt mismatch. Check the records again.')
                : code === 'refresh' ? (tr ? 'Kayıt doğrulandı. Listeyi yeniden aç.' : 'Record confirmed. Reopen the list.')
                : action.kind === 'list' ? (tr ? 'Ödeme kayıtları alınamadı.' : 'Could not load payment records.')
                : 'unconfirmed');
        } finally {
            if (request.current === controller) { request.current = null; changing.current = false; setBusy(false); }
        }
    }

    return <div lang={tr ? 'tr' : 'en'} className="mx-auto max-w-5xl space-y-6 text-white">
        <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
                <p className="mb-2 flex items-center gap-2 text-sm font-medium text-indigo-200"><ShieldCheck className="size-4" />
                    {tr ? 'Yönetim · Test ağı' : 'Administration · Testnet'}</p>
                <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{tr ? 'Üretici ödemeleri' : 'Creator payments'}</h1>
            </div>
            {data && <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void run()}><RefreshCw />{tr ? 'Yenile' : 'Refresh'}</Button>
                <Button size="sm" variant="ghost" onClick={lock}><LockKeyhole />{tr ? 'Kilitle' : 'Lock'}</Button>
            </div>}
        </div>
        <p className="text-sm leading-relaxed text-zinc-300">{tr
            ? 'Kart gelirleri için önce tutarı onayla. Transferi bankada yaptıktan sonra dekontu kaydet. Bu ekran para göndermez.'
            : 'Approve the amount for card earnings, then record the receipt after the bank transfer. This screen never sends money.'}</p>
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
                    const { creator, currency, payable, pending, approval, review, offset } = account;
                    const blocked = (review && !payable) || (approval && approval.amount_minor > payable);
                    const show = (step: Step) => { setMessage(''); setForm({ account, step }); };
                    return <article key={creator + currency} className="min-w-0 rounded-2xl border border-white/15 bg-zinc-950 p-4 sm:p-5">
                        <div className="grid items-center gap-4 lg:grid-cols-[1.3fr_1.55fr_1.5fr]">
                            <div>
                                <p className={`mb-1 text-sm font-medium ${blocked ? 'text-amber-200' : approval ? 'text-indigo-200' : 'text-zinc-300'}`}>
                                    {blocked ? (tr ? 'İnceleme gerekiyor' : 'Review required') : approval ? (tr ? 'Dekont bekliyor' : 'Awaiting receipt')
                                        : payable ? (tr ? 'Onay bekliyor' : 'Awaiting approval') : (tr ? 'Ödenebilir bakiye yok' : 'No payable balance')}</p>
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
                                </> : <Button size="sm" disabled={busy || !payable} onClick={() => show('approve')}>{tr ? 'Ödemeyi incele' : 'Review payment'}</Button>}
                            </div>
                        </div>
                        {approval && <p className="mt-3 text-sm text-indigo-200">{tr ? 'Onaylanan tutar' : 'Approved amount'} · {money(approval.amount_minor, currency, tr)} · {date(approval.approved_at_ms, tr)}</p>}
                        {review && !blocked && <p className="mt-2 text-sm text-amber-200">{tr ? 'İncelemedeki biletler ödenebilir tutarın dışında.' : 'Tickets under review are excluded from the payable amount.'}</p>}
                        {blocked && <p className="mt-2 text-sm text-amber-200">{offset > 0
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
                        <p>{tr ? 'Üretici' : 'Creator'} · {item.creator}</p>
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
    const { creator, currency, payable, approval } = account;
    const [amount, setAmount] = useState(money(payable, currency, tr).split(' ')[0]);
    const [receipt, setReceipt] = useState('');
    const [time, setTime] = useState('');
    const [future, setFuture] = useState(false);
    const [checked, setChecked] = useState(false);
    const minor = minorAmount(amount);
    const timestamp = new Date(time).getTime();
    const valid = step === 'approve' ? minor > 0 && minor <= payable
        : step === 'cancel' || (!future && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(receipt) && timestamp >= approval!.approved_at_ms);
    const field = 'mt-2 block min-h-12 w-full rounded-xl border border-white/20 bg-zinc-950 px-3 text-base text-white';
    return <form className="mt-4 space-y-4 rounded-xl bg-indigo-400/10 p-4 text-sm" autoComplete="off"
        onSubmit={event => {
            event.preventDefault();
            if (!checked || !valid || busy) return;
            if (step === 'approve') submit({ kind: step, creator, currency, amount_minor: minor, approval_id: crypto.randomUUID(), confirmed: true });
            else if (step === 'cancel') submit({ kind: step, approval_id: approval!.approval_id, not_sent: true });
            else submit({ kind: step, creator, currency, amount_minor: approval!.amount_minor, approval_id: approval!.approval_id,
                paid_at_ms: timestamp, receipt_ref: receipt, confirmed: true });
        }}>
        <p className="break-all">{tr ? 'Üretici hesabı' : 'Creator account'} · <code>{creator}</code></p>
        {approval && <p className="break-all">{tr ? 'Onay numarası' : 'Approval ID'} · {approval.approval_id}</p>}
        {step === 'approve' && <label className="block">{tr ? 'Onaylanacak tutar' : 'Amount to approve'} ({currency})
            <input autoFocus disabled={busy} id="payout-amount" className={field} inputMode="decimal" value={amount} aria-invalid={!valid} onChange={e => { setAmount(e.target.value); setChecked(false); }} />
            {!valid && <span className="text-amber-200">{tr ? 'Bakiyeyi aşmayan, en fazla iki ondalıklı bir tutar gir.' : 'Enter a positive amount within the balance, with at most two decimals.'}</span>}
        </label>}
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
            {step === 'approve' ? (tr ? 'Üretici hesabını ve tutarı kontrol ettim.' : 'I checked the creator account and amount.')
                : step === 'record' ? (tr ? 'Transferin tamamlandığını dekonttan doğruladım.' : 'I verified the completed transfer against the receipt.')
                    : (tr ? 'Banka transferinin yapılmadığını doğruladım.' : 'I verified that no transfer was made.')}
        </label>
        <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy || !checked || !valid}>{step === 'approve' ? (tr ? 'Tutarı onayla' : 'Approve amount')
                : step === 'record' ? (tr ? 'Dekontu kaydet' : 'Save receipt') : (tr ? 'İptali doğrula' : 'Confirm cancellation')}</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={close}>{tr ? 'Vazgeç' : 'Dismiss'}</Button>
        </div>
    </form>;
}
