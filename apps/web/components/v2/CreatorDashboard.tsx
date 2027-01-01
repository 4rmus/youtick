'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ArrowLeft, ArrowUpRight, ChevronDown, Coins, CreditCard, LockKeyhole, Pencil, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NEAR_NETWORK } from '@/lib/constants';
import { formatUsdc, readCreatorBalance, type MediaPublication } from '@/lib/media-publication';
import { creatorPage, loadCreatorReport, reportTotals, statsFor, type CreatorReport, type ScreeningStats } from '@/lib/v2/creator-dashboard';
import { cardAmount } from '@/lib/v2/creator-payouts';
import { useScreeningDetails } from '@/lib/v2/screening-editor';
import { screeningInfo } from '@/lib/v2/screening-guide';
import { StudioWatch } from './StudioWatch';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { CreatorCardPayouts } from './CreatorCardPayouts';
import { ScreeningActions } from './ScreeningActions';
import { ScreeningCover } from './ScreeningCover';
import { shortAccountId } from './SignInPanel';

type Props = {
    creator: string; tr: boolean; select: (id: string) => void; back: () => void;
    report: CreatorReport | null; setReport: (report: CreatorReport | null) => void;
};

export function CreatorDashboard({ creator, tr, select, back, report, setReport }: Props) {
    const { config, session } = useNearAuthV2();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const scope = [NEAR_NETWORK, config.marketContractId, creator];
    const list = useInfiniteQuery({
        queryKey: ['studioWorks', ...scope], initialPageParam: null as number | null,
        queryFn: ({ pageParam }) => creatorPage(creator, pageParam),
        getNextPageParam: page => page.next,
        retry: false, staleTime: 0, refetchOnWindowFocus: false,
    });
    const balance = useQuery({
        queryKey: ['studioBalance', ...scope], enabled: !config.direct, queryFn: () => readCreatorBalance(creator),
        retry: false, staleTime: 0, refetchOnWindowFocus: false, gcTime: 0,
    });
    const works = list.data?.pages.flatMap(page => page.items) ?? [];
    const total = report && reportTotals(report.items);
    const usdc = (value: string) => displayUsdc(value, tr);
    const balanceValue = balance.isFetching ? '…' : balance.isError
        ? <button className="min-h-11 text-sm underline" onClick={() => void balance.refetch()}>{tr ? 'Bakiye alınamadı · Tekrar dene' : 'Balance unavailable · Retry'}</button>
        : balance.data === undefined ? '…' : usdc(balance.data);
    const date = (ms: number) => new Date(ms).toLocaleString(tr ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });

    async function openReport() {
        const popup = config.direct ? null : window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!config.direct && !popup) {
            setReport(null);
            return setError(tr ? 'Açılır pencereye izin verip tekrar dene.' : 'Allow popups and try again.');
        }
        setBusy(true);
        setError('');
        try {
            const result = await loadCreatorReport(config, creator, popup, session.status === 'signed_in' ? session.studio : undefined);
            if (!config.direct) void balance.refetch();
            setReport(result);
            void list.refetch();
        } catch (reason) {
            const code = reason instanceof Error ? reason.message : '';
            setReport(null);
            setError(code === 'report_403' ? (tr ? 'Eseri yüklediğin hesapla doğrula.' : 'Confirm with your publishing account.')
                : code === 'near_auth_login_cancelled' || code === 'near_auth_access_denied'
                    ? (tr ? 'Doğrulama iptal edildi.' : 'Verification cancelled.')
                    : (tr ? 'Rapor alınamadı. Tekrar deneyebilirsin.' : 'The report is unavailable. Try again.'));
        } finally {
            if (popup && !popup.closed) popup.close();
            setBusy(false);
        }
    }

    return <div lang={tr ? 'tr' : 'en'} className="mx-auto max-w-5xl space-y-4 sm:space-y-5 text-white">
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-zinc-300">
            <button disabled={busy} className="inline-flex min-h-11 items-center gap-2 hover:text-white" onClick={back}>
                <ArrowLeft className="size-4" />{tr ? 'Stüdyo' : 'Studio'}
            </button>
            <span className="break-all">{NEAR_NETWORK === 'testnet' && (tr ? 'Test ağı · ' : 'Testnet · ')}{shortAccountId(creator)}</span>
        </div>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">{tr ? 'Sanatçı paneli' : 'Artist dashboard'}</h1>
        <section className="space-y-4 rounded-2xl border border-white/15 bg-linear-to-br from-indigo-400/15 to-zinc-950 p-4 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                    <h2 className="text-xl font-semibold">{tr ? 'Kazançlar ve biletler' : 'Earnings and tickets'}</h2>
                    <p className="mt-1 text-sm text-zinc-300">{report
                        ? date(report.asOfMs)
                        : (tr ? 'Satışları ve payını görmek için hesabını doğrula.' : 'Verify your account to see sales and your share.')}</p>
                </div>
                <Button className="min-h-11 min-w-11 rounded-full bg-white px-4 text-black hover:bg-zinc-200" disabled={busy} onClick={() => void openReport()}>
                    {report ? <RefreshCw className={busy ? 'animate-spin' : ''} /> : <LockKeyhole />}
                    <span className={report ? 'max-sm:sr-only' : undefined}>
                        {busy ? (tr ? 'Doğrulanıyor…' : 'Verifying…') : report ? (tr ? 'Raporu yenile' : 'Refresh report') : (tr ? 'Raporu aç' : 'Open report')}
                    </span>
                </Button>
            </div>
            {error && <p role="alert" className="text-sm text-red-200">{error}</p>}
            {total && report ? <div role="status" className="space-y-4 [overflow-wrap:anywhere]">
                <table className="w-full table-fixed border-y border-white/15 text-right text-sm tabular-nums sm:text-base">
                    <caption className="pb-2 text-left text-base font-semibold">{tr ? 'Hakedişler' : 'Creator balances'}</caption>
                    <thead className="text-xs text-zinc-300 sm:text-sm">
                        <tr>
                            <th scope="col" className="w-[21%] py-3 text-left font-normal">{tr ? 'Yöntem' : 'Method'}</th>
                            <th scope="col" className="font-normal">{tr ? 'Bekleyen' : 'Pending'}</th>
                            <th scope="col" className="font-normal text-emerald-200">{tr ? 'Ödenebilir' : 'Payable'}</th>
                            <th scope="col" className="font-normal">{tr ? 'Ödenmiş' : 'Paid'}</th>
                        </tr>
                    </thead>
                    <tbody className="font-semibold max-sm:text-xs sm:text-lg [&_td]:pl-2">
                        <tr className="border-t border-white/10">
                            <th scope="row" className="py-3 text-left font-medium sm:text-sm">USDC</th>
                            <td>{usdc(total.pending)}</td>
                            <td className="text-emerald-200">{config.direct ? '—' : balanceValue}</td>
                            <td>{config.direct || report.withdrawn === '0' ? '—' : usdc(report.withdrawn)}</td>
                        </tr>
                        {report.cardBalances?.map(row => <tr key={row.currency} className="border-t border-white/10">
                            <th scope="row" className="py-3 text-left font-medium sm:text-sm">{tr ? 'Kart' : 'Card'} · {row.currency}</th>
                            <td>{row.review && !row.pending && !row.offset ? '—' : cardAmount(row.pending, row.currency, tr)}</td>
                            <td className="text-emerald-200">{cardAmount(row.payable, row.currency, tr)}</td>
                            <td>{cardAmount(row.paid, row.currency, tr)}</td>
                        </tr>)}
                    </tbody>
                </table>
                <div className="space-y-1 text-sm leading-relaxed text-zinc-300">
                    {report.cardBalances?.map(row => row.review && <p key={row.currency} className="text-amber-200">
                        {row.offset ? (tr
                            ? `İade sonrası kalan ${cardAmount(row.offset, row.currency, tr)} incelenmeli. Bu tutar aynı para birimindeki sonraki hakedişten düşülecek.`
                            : `Review the remaining ${cardAmount(row.offset, row.currency, tr)} after reversals. It will reduce future earnings in this currency.`)
                            : (tr ? `${row.currency} kayıtları incelemede. Yalnızca doğrulanan tutarlar gösterilir.`
                                : `${row.currency} records are under review. Only verified amounts are shown.`)}
                    </p>)}
                    <p>{tr ? 'Kesinleşen USDC payın' : 'Settled USDC share'} <strong>{usdc(total.settled)}</strong>. {config.direct
                        ? (tr ? 'Cüzdan bakiyesi ve çekimler eser bazında gösterilmez.' : 'Wallet balances and withdrawals are account-wide.')
                        : tr ? 'Ödenebilir tutar sözleşme bakiyen, ödenmiş tutar kayda geçen başarılı çekimlerindir.'
                        : 'Payable is your contract balance. Paid includes recorded successful withdrawals.'}
                        {!config.direct && report.withdrawn === '0' && (tr ? ' Başarılı çekim kaydı yok.' : ' No successful withdrawals recorded.')}</p>
                    {total.cards > 0 && <p>{report.cardBalances?.length ? (tr
                        ? 'Kart payın, sağlayıcının YouTick’e ödemesi doğrulandığında ödenebilir. İade veya itiraz incelemesi süren paylar bekler.'
                        : 'Card shares become payable when the provider’s payment to YouTick is confirmed. Disputed shares remain on hold.')
                        : (tr ? 'Kart hakediş bilgisi henüz alınamadı.' : 'Card balances are not available yet.')}</p>}
                </div>
                {report.items.length ? <SalesBreakdown stats={total} tr={tr} />
                    : <p>{tr ? 'Raporda henüz eser kaydı yok.' : 'No screenings in the report yet.'}</p>}
                <div className="space-y-1 text-sm text-zinc-300">
                    <p className="font-medium text-white">{tr
                        ? `${total.tickets} bilet satıldı · ${total.starts} ilk oynatma izni`
                        : `${total.tickets} ticket${total.tickets === 1 ? '' : 's'} sold · ${total.starts} first playback approval${total.starts === 1 ? '' : 's'}`}</p>
                    <p>{tr
                        ? `Toplam satışa ${total.reversed} iade veya iptal dahil. Video açılmasa da ilk oynatma izni sayılabilir.`
                        : `Sales include ${total.reversed} refunds or cancellations. A first playback approval can count even if the video never starts.`}</p>
                </div>
                <p className="text-xs leading-relaxed text-zinc-400">{tr ? 'Tüm eserlerin için kayda geçen işlemler. Gecikme veya eksik kayıt olabilir.' : 'Recorded activity across all your works. Records may be delayed or incomplete.'}</p>
            </div> : !config.direct && <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/15 pt-4 text-sm">
                <span className="text-zinc-300">{tr ? 'Sözleşme bakiyesi' : 'Contract balance'}</span>
                <strong className="[overflow-wrap:anywhere]">{balanceValue}</strong>
            </div>}
        </section>
        {config.direct?.cardPayoutsEnabled && config.paymentServiceUrl && session.status === 'signed_in' && session.direct
            && session.accountId === creator && session.studio?.creatorId === creator && session.publicKey === session.studio.publicKey
            && <CreatorCardPayouts key={[session.direct.loginId, creator, session.publicKey].join(':')}
                config={config} studio={session.studio} tr={tr} />}
        <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
                <h2 className="text-2xl font-semibold tracking-tight">{tr ? 'Eserlerim' : 'My screenings'}</h2>
                <button disabled={list.isFetching} className="inline-flex min-h-11 items-center gap-2 text-sm text-zinc-300" onClick={() => void list.refetch()}>
                    <RefreshCw className={`size-4 ${list.isFetching ? 'animate-spin' : ''}`} />{tr ? 'Listeyi yenile' : 'Refresh list'}
                </button>
            </div>
            {list.isLoading && <p role="status">{tr ? 'Eserler yükleniyor…' : 'Loading screenings…'}</p>}
            {!list.isFetching && !list.error && !works.length && <p className="text-zinc-300">{list.hasNextPage
                ? (tr ? 'Son gösterimlerde sana ait bir eser bulunamadı.' : 'No works of yours among the latest screenings.')
                : (tr ? 'Henüz yayımlanmış bir eserin yok.' : 'You haven’t published a screening yet.')}</p>}
            {works.map(work => {
                const stats = report && statsFor(report, work);
                return <article key={work.publication_id} aria-label={work.title} className="rounded-2xl border border-white/15 bg-zinc-950 p-4 sm:p-5">
                    <WorkSummary work={work} tr={tr} select={select} busy={busy} price={usdc(work.price_usdc)} />
                    {report && <div className="mt-4 border-t border-white/10 pt-4 text-sm [overflow-wrap:anywhere]">
                        {stats ? <><dl className="grid grid-cols-6 gap-x-2 gap-y-3 sm:grid-cols-5">
                            {[
                                [tr ? 'Toplam bilet satışı' : 'Total tickets sold', stats.tickets],
                                [tr ? 'İade / iptal' : 'Reversed', stats.reversed],
                                [tr ? 'İlk oynatma izni' : 'First playback approvals', stats.starts],
                                [tr ? 'Kesinleşen' : 'Settled', usdc(stats.settled)],
                                [tr ? 'Bekleyen' : 'Pending', usdc(stats.pending)],
                            ].map(([label, value], i) => <div key={label} className={`flex flex-col justify-between ${i < 3 ? 'max-sm:col-span-2' : 'max-sm:col-span-3'}`}>
                                <dt className="text-xs text-zinc-400">{label}</dt>
                                <dd className="mt-1 font-medium tabular-nums">{value}</dd>
                            </div>)}
                        </dl>
                        <details className="group mt-1">
                            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-indigo-200">
                                {tr ? 'Satış dökümü' : 'Sales breakdown'}<ChevronDown className="size-4 group-open:rotate-180" />
                            </summary>
                            <SalesBreakdown stats={stats} tr={tr} />
                        </details></> : <span className="text-zinc-400">{tr ? 'Bu eser için rapor kaydı yok.' : 'No report data for this work.'}</span>}
                    </div>}
                </article>;
            })}
            {list.error ? <p role="alert" className="text-red-200">{tr ? 'Liste güncellenemedi. Listeyi yenileyerek tekrar dene.' : 'Could not update screenings. Refresh the list to retry.'}</p>
                : list.hasNextPage && <Button className="min-h-12 rounded-full" disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>
                    {tr ? 'Daha eski gösterimlere bak' : 'Check older screenings'}
                </Button>}
        </section>
    </div>;
}

function displayUsdc(value: string, tr: boolean) {
    const amount = formatUsdc(value);
    return (tr ? amount.replace('.', ',') : amount) + ' USDC';
}

function AmountRows({ rows, share, title }: { rows: string[][]; share: string; title: string }) {
    return <dl className="my-3 space-y-2 border-t border-white/10 pt-3 tabular-nums">
        {rows.map(([label, value]) => <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-3">
            <dt className="text-zinc-300">{label}</dt>
            <dd className="ml-auto font-medium">{value}</dd>
        </div>)}
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 border-t border-white/10 pt-3 font-semibold text-indigo-200">
            <dt>{title}</dt>
            <dd className="ml-auto">{share}</dd>
        </div>
    </dl>;
}

function SalesBreakdown({ stats, tr }: { stats: Omit<ScreeningStats, 'publication' | 'generation'>; tr: boolean }) {
    const sales = stats.tickets - stats.cards;
    const refunds = stats.reversed - stats.cardVoids;
    const earnings = stats.cardEarnings;
    const tickets = (n: number) => tr ? `${n} bilet` : `${n} ticket${n === 1 ? '' : 's'}`;
    const rows = [
        [tr ? 'Brüt bilet satışı' : 'Gross ticket sales', stats.gross],
        [tr ? 'İadeler' : 'Refunds', stats.refunded],
        ...(stats.excluded === '0' ? [] : [[tr ? 'Kaldırılan eserler' : 'Removed screenings', stats.excluded]]),
        [tr ? 'KDV' : 'VAT', stats.vat],
        [tr ? 'YouTick komisyonu (%5)' : 'YouTick fee (5%)', stats.commission],
    ];
    return <div className="grid gap-3 text-sm md:grid-cols-2">
        <div className="rounded-xl border border-white/10 bg-black/20 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 font-semibold"><Coins className="size-4 text-indigo-300" />USDC</h3>
                <span className="text-zinc-300">{tickets(sales)} · {tr ? `${refunds} iade` : `${refunds} refund${refunds === 1 ? '' : 's'}`}</span>
            </div>
            <AmountRows title={tr ? 'Payın (bekleyen dahil)' : 'Share incl. pending'}
                share={displayUsdc(String(BigInt(stats.settled) + BigInt(stats.pending)), tr)}
                rows={rows.map(([label, value], i) => [label, (i > 0 && value !== '0' ? '−' : '') + displayUsdc(value, tr)])} />
            <p className="text-xs leading-relaxed text-zinc-300">{tr
                ? 'Komisyon, iade edilmeyen biletlerin KDV hariç fiyatı üzerinden hesaplanır.'
                : 'The fee applies to the price before VAT on non-refunded tickets.'}</p>
            {stats.excluded !== '0' && <p className="mt-1 text-xs text-amber-200">{tr
                ? 'Kaldırılan eserlerde henüz kesinleşmeyen satışlar hesap dışında tutulur.'
                : 'Unsettled sales of removed screenings are excluded from this calculation.'}</p>}
        </div>
        <div className="rounded-xl border border-white/10 bg-black/20 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 font-semibold"><CreditCard className="size-4 text-indigo-300" />{tr ? 'Kart' : 'Card'}</h3>
                <span className="text-zinc-300">{tickets(stats.cards)} · {tr ? `${stats.cardVoids} iptal` : `${stats.cardVoids} void${stats.cardVoids === 1 ? '' : 's'}`}</span>
            </div>
            {Array.isArray(earnings) ? <>
                {earnings.map(line => {
                    const money = (value: number, deduct = false) => (deduct && value ? '−' : '') + cardAmount(value, line.currency, tr);
                    return <AmountRows key={line.currency} title={tr ? 'Hesaplanan payın' : 'Calculated share'} share={money(line.share)} rows={[
                        [tr ? 'Brüt tahsilat' : 'Gross charges', money(line.gross)],
                        [tr ? 'İade ve ters ibraz' : 'Refunds and chargebacks', money(line.refunded, true)],
                        [tr ? 'KDV' : 'VAT', money(line.vat, true)],
                        [tr ? 'YouTick komisyonu (%5)' : 'YouTick fee (5%)', money(line.commission, true)],
                        [tr ? 'İşlem masrafı' : 'Processing fee', money(line.fee, true)],
                    ]} />;
                })}
                <p className="text-xs leading-relaxed text-zinc-300">{tr
                    ? 'Komisyon KDV hariç tutardan hesaplanır. İşlem masrafı payından bir kez düşülür. Ödeme durumu ayrıca doğrulanır.'
                    : 'The fee applies before VAT. Processing costs are deducted once. Payout status is verified separately.'}</p>
            </> : <div className="mt-3 border-t border-white/10 pt-3 text-zinc-300">
                {!stats.cards ? <p>{tr ? 'Henüz kartla bilet satılmadı.' : 'No card tickets sold yet.'}</p> : earnings === 'review' ? <>
                    <p className="font-medium text-amber-200">{tr ? 'İnceleme gerekiyor' : 'Review required'}</p>
                    <p className="mt-2">{tr ? 'Kart kayıtları doğrulanana kadar payın gösterilmez.' : 'Your card share is hidden until records are verified.'}</p>
                </> : <>
                    <p className="font-medium text-amber-200">{tr ? 'Hesaplama bekleniyor' : 'Calculation pending'}</p>
                    <p className="mt-2">{tr ? 'Kart gelirleri, tahsilat ve masraf kayıtları doğrulandığında burada görünür.'
                        : 'Card earnings appear here once the charges and costs are verified.'}</p>
                </>}
            </div>}
        </div>
    </div>;
}

function WorkSummary({ work, tr, select, busy, price }: Pick<Props, 'tr' | 'select'> & {
    work: MediaPublication; busy: boolean; price: string;
}) {
    const { config } = useNearAuthV2();
    const details = useScreeningDetails(config, work);
    const removed = work.availability === 'TAKEDOWN';
    const active = work.availability === 'ACTIVE';
    const missing = !details.loading && details.data === null && !screeningInfo(work, config.marketContractId)?.artist.name;
    return <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 flex-1 basis-72 items-center gap-4">
            <div className="relative aspect-video w-24 shrink-0 overflow-hidden rounded-lg sm:w-36"><ScreeningCover item={work} cover={details.cover} /></div>
            <div className="min-w-0 space-y-1">
                <p className={`text-xs font-medium ${active ? 'text-emerald-300' : 'text-zinc-400'}`}>{active ? (tr ? 'Yayında' : 'Published')
                    : removed ? (tr ? 'Kaldırıldı' : 'Removed') : (tr ? 'Satış duraklatıldı' : 'Sales paused')}</p>
                <h3 className="text-lg font-semibold leading-tight [overflow-wrap:anywhere]">{work.title}</h3>
                {!removed && <p className="text-sm text-zinc-300">{tr ? 'Bilet fiyatı' : 'Ticket price'} · {price}</p>}
                {missing && <p className="text-sm text-amber-200">{tr ? 'Sanatçı adı eksik' : 'Artist name missing'}</p>}
                {!removed && details.error && <button className="min-h-11 text-left text-sm text-zinc-300 underline" onClick={() => void details.retry()}>
                    {tr ? 'Tanıtım alınamadı · Tekrar dene' : 'Details unavailable · Retry'}
                </button>}
            </div>
        </div>
        {!removed && <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 max-sm:w-full sm:gap-4">
            <StudioWatch item={work} tr={tr} />
            <Link className="inline-flex min-h-11 items-center gap-1 text-sm" href={`/tickets/buy?publication=${encodeURIComponent(work.publication_id)}`}>
                {tr ? 'Gösterimi aç' : 'View screening'}<ArrowUpRight className="size-4" />
            </Link>
            <div className="min-w-0 max-w-full">
                <ScreeningActions compact publication={work.publication_id} title={work.title} trailer={null} tr={tr} />
            </div>
            <Button variant={missing ? 'default' : 'outline'} className="max-sm:w-full" disabled={busy} onClick={() => select(work.publication_id)}>
                <Pencil />{missing ? (tr ? 'Tanıtımı tamamla' : 'Complete screening details') : (tr ? 'Düzenle' : 'Edit')}
            </Button>
        </div>}
    </div>;
}
