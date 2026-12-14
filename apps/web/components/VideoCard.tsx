import Link from 'next/link';
import Image from 'next/image';
import { ArrowRight, ArrowUpRight, Play, Ticket } from 'lucide-react';
import { Card } from '@/components/ui/card';
import {
    formatUsdc,
    livepeerPublicationCoverUrl,
    type LivepeerPublication,
} from '@/lib/livepeer-publication';
import { FEATURE_FLAGS, NEAR_CONFIG } from '@/lib/constants';
import { ScreeningCover } from '@/components/v2/ScreeningCover';
import { screeningInfo } from '@/lib/v2/screening-guide';
import { displayPrice, ticketOffer } from '@/lib/v2/ticket-offer';
import { v2Config } from '@/lib/v2/config';

/** V2 buyers sign in with NEAR Auth on the ticket page; the V1 watch page is wallet-only. */
export function publicationHref(publicationId: string): string | null {
    if (v2Config()) return `/tickets/buy?publication=${encodeURIComponent(publicationId)}`;
    return FEATURE_FLAGS.enablePaidMediaLivepeerV1 ? `/watch?job=${encodeURIComponent(publicationId)}` : null;
}

export function VideoCard({ publication, languages = null, lead = false, artistName, cover }: {
    publication: LivepeerPublication; languages?: readonly string[] | null; lead?: boolean; artistName?: string; cover?: string;
}) {
    const config = v2Config();
    const href = publicationHref(publication.publication_id);
    if (config && href) {
        const { price } = ticketOffer(publication, languages, config.paymentServiceUrl);
        const tr = /^tr(?:-|$)/i.test(languages?.[0] ?? '');
        const info = screeningInfo(publication, NEAR_CONFIG.marketContractId);
        const artist = artistName ?? info?.artist.name ?? (/^[a-f0-9]{64}$/.test(publication.creator_id) ? null : publication.creator_id);
        const work = info?.work;
        const details = [artist, work?.genre?.[tr ? 'tr' : 'en'], work?.durationMinutes && `${work.durationMinutes} ${tr ? 'dk' : 'min'}`].filter(Boolean).join(' · ');
        const availability = <span className="inline-flex items-center gap-2 text-sm font-medium text-zinc-200">
            <Ticket aria-hidden="true" className="size-4 shrink-0 text-indigo-300" />
            {languages === null ? '…' : price ? displayPrice(price, tr) : (tr ? 'Yeni bilet alınamıyor' : 'Tickets are unavailable')}
        </span>;

        if (lead) return <Link href={href} className="group relative isolate col-span-full flex min-h-80 items-end overflow-hidden rounded-2xl p-5 focus-visible:outline-2 focus-visible:outline-offset-4 sm:min-h-96 sm:p-10">
            <ScreeningCover item={publication} cover={cover} backdrop />
            <div aria-hidden="true" className="absolute inset-0 bg-gradient-to-t from-black via-black/45 to-transparent sm:bg-[linear-gradient(90deg,#060609e0,transparent_95%),linear-gradient(0deg,#06060980,transparent_85%)]" />
            <div className="relative min-w-0">
                <h2 className="max-w-[22ch] text-[clamp(2rem,4.5vw,4rem)] font-semibold leading-tight tracking-[-0.04em] text-balance [overflow-wrap:anywhere]">{publication.title}</h2>
                {details && <p className="mt-2 text-zinc-200 [overflow-wrap:anywhere]">{details}</p>}
                <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-3">
                    <span className="inline-flex min-h-11 items-center gap-3 rounded-full bg-white px-5 text-sm font-semibold text-black group-hover:bg-zinc-200">
                        {tr ? 'Gösterimi incele' : 'View screening'}<ArrowRight className="size-4" aria-hidden="true" />
                    </span>
                    {availability}
                </div>
            </div>
        </Link>;

        return <Link href={href} className="group min-w-0 rounded-xl focus-visible:outline-2 focus-visible:outline-offset-4">
            <div className="relative aspect-video overflow-hidden rounded-xl"><ScreeningCover item={publication} cover={cover} /></div>
            <div className="mt-3 flex items-start justify-between gap-2">
                <h2 className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere] group-hover:text-indigo-200">{publication.title}</h2>
                <ArrowUpRight aria-hidden="true" className="mt-1 size-5 shrink-0 text-zinc-400" />
            </div>
            {details && <p className="mt-1 text-sm text-zinc-400 [overflow-wrap:anywhere]">{details}</p>}
            <div className="mt-3">{availability}</div>
        </Link>;
    }

    const coverUrl = livepeerPublicationCoverUrl(publication);
    const card = (
        <Card className="overflow-hidden transition group-hover:-translate-y-1 group-hover:border-emerald-400/40">
            <div className="relative flex aspect-video items-center justify-center overflow-hidden bg-gradient-to-br from-zinc-800 to-zinc-950">
                {coverUrl && (
                    <Image
                        fill
                        unoptimized
                        src={coverUrl}
                        alt=""
                        sizes="(min-width: 1024px) 33vw, (min-width: 640px) 50vw, 100vw"
                        className="object-cover"
                        onError={(event) => { event.currentTarget.hidden = true; }}
                    />
                )}
                <span aria-hidden="true" className="absolute inset-0 bg-black/20" />
                <span className="relative flex h-14 w-14 items-center justify-center rounded-full border border-white/20 bg-black/50">
                    <Play className="h-6 w-6 fill-current" />
                </span>
            </div>
            <div className="p-4">
                <div className="flex items-start justify-between gap-4">
                    <h2 className="font-semibold [overflow-wrap:anywhere] group-hover:text-emerald-300">{publication.title}</h2>
                    <span className="shrink-0 text-xs font-bold">{formatUsdc(publication.price_usdc)} USDC</span>
                </div>
                <p className="mt-3 truncate text-xs text-zinc-400">{publication.creator_id}</p>
            </div>
        </Card>
    );
    return href ? (
        <Link href={href} className="group rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400">
            {card}
        </Link>
    ) : (
        <div className="group rounded-lg">{card}</div>
    );
}
