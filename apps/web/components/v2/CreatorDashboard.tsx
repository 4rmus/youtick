'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ArrowLeft, ArrowUpRight, ChevronDown, LockKeyhole, Pencil, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NEAR_NETWORK } from '@/lib/constants';
import { formatUsdc, readCreatorBalance, type LivepeerPublication } from '@/lib/livepeer-publication';
import { creatorPage, loadCreatorReport, reportTotals, statsFor, type CreatorReport } from '@/lib/v2/creator-dashboard';
import { useScreeningDetails } from '@/lib/v2/screening-editor';
import { screeningInfo } from '@/lib/v2/screening-guide';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { ScreeningActions } from './ScreeningActions';
import { ScreeningCover } from './ScreeningCover';
import { shortAccountId } from './SignInPanel';

type Props = {
    creator: string; tr: boolean; select: (id: string) => void; back: () => void;
    report: CreatorReport | null; setReport: (report: CreatorReport | null) => void;
};

export function CreatorDashboard({ creator, tr, select, back, report, setReport }: Props) {
    const { config } = useNearAuthV2();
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
        queryKey: ['studioBalance', ...scope], queryFn: () => readCreatorBalance(creator),
        retry: false, staleTime: 0, refetchOnWindowFocus: false, gcTime: 0,
    });
    const works = list.data?.pages.flatMap(page => page.items) ?? [];
    const total = report && reportTotals(report.items);
    const amount = (value: string) => tr ? formatUsdc(value).replace('.', ',') : formatUsdc(value);
    const usdc = (value: string) => amount(value) + ' USDC';
    const date = (ms: number) => new Date(ms).toLocaleString(tr ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });

    async function openReport() {
        const popup = window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!popup) return setError(tr ? 'Açılır pencereye izin verip tekrar dene.' : 'Allow popups and try again.');
        setBusy(true);
        setError('');
        try {
            const result = await loadCreatorReport(config, creator, popup);
            setReport(result);
            void balance.refetch();
            void list.refetch();
        } catch (reason) {
            const code = reason instanceof Error ? reason.message : '';
            setReport(null);
            setError(code === 'report_403' ? (tr ? 'Eseri yüklediğin hesapla doğrula.' : 'Confirm with your publishing account.')
                : code === 'near_auth_login_cancelled' || code === 'near_auth_access_denied'
                    ? (tr ? 'Doğrulama iptal edildi.' : 'Verification cancelled.')
                    : (tr ? 'Rapor alınamadı. Tekrar deneyebilirsin.' : 'The report is unavailable. Try again.'));
        } finally {
            if (!popup.closed) popup.close();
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
                    <h2 className="text-xl font-semibold">{tr ? 'Bilet raporu' : 'Ticket report'}</h2>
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
            {total && <div role="status">
                {report.items.length ? <dl className="mb-3 grid grid-cols-2 gap-4 border-y border-white/15 py-4 lg:grid-cols-4">
                    {[
                        [tr ? 'Toplam bilet satışı' : 'Total tickets sold', total.tickets],
                        [tr ? 'İlk oynatma izni verilen biletler' : 'Tickets approved for first playback', total.starts],
                        [tr ? 'Kesinleşen · USDC' : 'Settled · USDC', amount(total.settled)],
                        [tr ? 'Bekleyen · USDC' : 'Pending · USDC', amount(total.pending)],
                    ].map(([label, value]) => <div key={label} className="flex min-w-0 flex-col justify-between">
                        <dt className="text-sm text-zinc-300">{label}</dt>
                        <dd className="mt-1 text-xl font-semibold tracking-tight tabular-nums [overflow-wrap:anywhere] sm:text-2xl">{value}</dd>
                    </div>)}
                </dl> : <p>{tr ? 'Raporda henüz eser kaydı yok.' : 'No screenings in the report yet.'}</p>}
                <p className="text-sm text-zinc-300">{tr
                    ? `Toplam satışa ${total.reversed} iade veya iptal dahil. Kart gelirleri hariç.`
                    : `Sales include ${total.reversed} refunds or cancellations. Card revenue is excluded.`}</p>
                <p className="mt-1 text-sm text-zinc-300">{tr
                    ? 'Video açılmasa da ilk oynatma izni verilen biletlerin sayısı artabilir.'
                    : 'A ticket can count towards first playback approvals even if the video never starts.'}</p>
                <details className="group text-sm text-zinc-300">
                    <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-white">
                        {tr ? 'Rakamlar ne anlama geliyor?' : 'What do the numbers mean?'}<ChevronDown className="size-4 group-open:rotate-180" />
                    </summary>
                    <p className="max-w-prose leading-relaxed">{tr
                        ? 'Her bilet için yalnızca ilk oynatma izni sayılır. Bu sayı videonun izlendiğini veya tamamlandığını göstermez. Bekleyen pay iadelerle değişebilir ve kaldırılan eserleri kapsamaz. Kesinleşen pay daha önce çekilen tutarları da içerir.'
                        : 'Each ticket counts once when first approved for playback. This does not measure views or completed screenings. Pending shares exclude removed works and may change after refunds. Settled shares include prior withdrawals.'}</p>
                    <p className="mt-2 max-w-prose leading-relaxed">{tr
                        ? `Kartla alınan ${total.cards} bilet satış sayısına dahil. Burada yalnızca USDC ile alınan biletlerdeki payını görürsün.`
                        : `Sales include ${total.cards} card tickets. Shares cover only tickets paid in USDC.`}</p>
                </details>
                <p className="text-xs leading-relaxed text-zinc-400">{tr ? 'Tüm eserlerin için kayda geçen işlemler. Gecikme veya eksik kayıt olabilir.' : 'Recorded activity across all your works. Records may be delayed or incomplete.'}</p>
            </div>}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/15 pt-4 text-sm">
                <span className="text-zinc-300">{tr ? 'Sözleşme bakiyesi' : 'Contract balance'}</span>
                {balance.isError ? <button className="min-h-11 underline" onClick={() => void balance.refetch()}>{tr ? 'Bakiye alınamadı · Tekrar dene' : 'Balance unavailable · Retry'}</button>
                    : <strong>{balance.data === undefined ? '…' : usdc(balance.data)}</strong>}
            </div>
        </section>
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
                        {stats ? <dl className="grid grid-cols-6 gap-x-2 gap-y-3 sm:grid-cols-5">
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
                        </dl> : <span className="text-zinc-400">{tr ? 'Bu eser için rapor kaydı yok.' : 'No report data for this work.'}</span>}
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

function WorkSummary({ work, tr, select, busy, price }: Pick<Props, 'tr' | 'select'> & {
    work: LivepeerPublication; busy: boolean; price: string;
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
