import Link from 'next/link';
import { ArrowRight, ArrowUpRight, Ticket } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import { display, focus } from '@/components/ui/styles';
import {
    type MediaPublication,
} from '@/lib/media-publication';
import { NEAR_CONFIG } from '@/lib/constants';
import { ScreeningCover } from '@/components/v2/ScreeningCover';
import { screeningInfo } from '@/lib/v2/screening-guide';
import { displayPrice, ticketOffer } from '@/lib/v2/ticket-offer';
import { v2Config } from '@/lib/v2/config';

export function publicationHref(publicationId: string): string | null {
    if (v2Config()) return `/tickets/buy?publication=${encodeURIComponent(publicationId)}`;
    return null;
}

export function VideoCard({ publication, languages = null, lead = false, ownWork = false, artistName, cover }: {
    publication: MediaPublication; languages?: readonly string[] | null; lead?: boolean; ownWork?: boolean; artistName?: string; cover?: string;
}) {
    const config = v2Config();
    const href = publicationHref(publication.publication_id);
    if (!config || !href) return null;
    const offer = ticketOffer(publication, languages, config.paymentServiceUrl);
    // Direct screenings show the card subtotal until checkout verifies the payout wallet on chain.
    const cryptoRail = !config.direct && offer.cryptoRail;
    const price = config.direct && offer.price ? offer.cardPrice : offer.price;
    const tr = /^tr(?:-|$)/i.test(languages?.[0] ?? '');
    const info = screeningInfo(publication, NEAR_CONFIG.marketContractId);
    const artist = artistName ?? info?.artist.name ?? (/^[a-f0-9]{64}$/.test(publication.creator_id) ? null : publication.creator_id);
    const work = info?.work;
    const details = [artist, work?.genre?.[tr ? 'tr' : 'en'], work?.durationMinutes && `${work.durationMinutes} ${tr ? 'dk' : 'min'}`].filter(Boolean).join(' · ');
    const availability = ownWork ? <span className="text-sm font-medium text-indigo-200">
        {tr ? 'Eserin · Ücretsiz izle' : 'Your work · Watch for free'}
    </span> : <span className="inline-flex items-center gap-2 text-sm font-medium text-zinc-200">
        <Ticket aria-hidden="true" className="size-4 shrink-0 text-indigo-300" />
        {price && !cryptoRail && (tr ? 'Ara toplam · ' : 'Subtotal · ')}
        {languages === null ? '…' : price ? displayPrice(price, tr) : (tr ? 'Yeni bilet alınamıyor' : 'Tickets are unavailable')}
    </span>;

    if (lead) return <Link href={href} className={`group relative isolate col-span-full flex min-h-80 items-end overflow-hidden rounded-2xl bg-card p-5 sm:min-h-[25rem] sm:p-10 lg:p-12 ${focus}`}>
        <ScreeningCover item={publication} cover={cover} backdrop />
        <div aria-hidden="true" className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/60 to-black/55 sm:bg-[linear-gradient(90deg,#070914e8,#05060ba6_55%,transparent_96%),linear-gradient(0deg,#03040a80,transparent_75%)]" />
        <div className="relative min-w-0 sm:max-w-[60%]">
            <div className="mb-4 flex items-center gap-3 text-xs font-semibold uppercase tracking-[0.14em] text-white">
                <span aria-hidden="true" className="size-2 rounded-full bg-link shadow-[0_0_12px_#809dff]" />
                {tr ? 'Öne çıkan gösterim' : 'Featured screening'}
            </div>
            <h2 className={`${display} max-w-[22ch] text-[clamp(2.4rem,5.4vw,4.75rem)] leading-[1.02] [overflow-wrap:anywhere]`}>{publication.title}</h2>
            {details && <p className="mt-3 text-zinc-200 [overflow-wrap:anywhere] sm:text-lg">{details}</p>}
            <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-3">
                <span className={buttonVariants({ className: 'group-hover:bg-zinc-200' })}>
                    {tr ? 'Gösterimi incele' : 'View screening'}<ArrowRight className="size-4" aria-hidden="true" />
                </span>
                {availability}
            </div>
        </div>
    </Link>;

    return <Link href={href} className={`group min-w-0 rounded-2xl ${focus}`}>
        <div className="relative aspect-video overflow-hidden rounded-2xl bg-card">
            <ScreeningCover item={publication} cover={cover} />
            <span aria-hidden="true" className="absolute right-3 top-3 grid size-9 place-items-center rounded-full border border-white/25 bg-black/55 text-white backdrop-blur transition-colors group-hover:bg-white group-hover:text-black">
                <ArrowUpRight className="size-[18px]" />
            </span>
        </div>
        <div className="mt-4 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-2">
            <h2 className="min-w-0 text-[1.375rem] font-semibold leading-tight tracking-tight [overflow-wrap:anywhere] group-hover:text-spotlight">{publication.title}</h2>
            {availability}
        </div>
        {details && <p className="mt-1 text-[15px] text-muted-foreground [overflow-wrap:anywhere]">{details}</p>}
    </Link>;
}
