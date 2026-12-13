import Link from 'next/link';
import Image from 'next/image';
import { ArrowUpRight, Play, Ticket } from 'lucide-react';
import { Card } from '@/components/ui/card';
import {
    formatUsdc,
    livepeerPublicationCoverUrl,
    type LivepeerPublication,
} from '@/lib/livepeer-publication';
import { FEATURE_FLAGS } from '@/lib/constants';
import { ticketOffer } from '@/lib/v2/ticket-offer';
import { v2Config } from '@/lib/v2/config';

/** V2 buyers sign in with NEAR Auth on the ticket page; the V1 watch page is wallet-only. */
export function publicationHref(publicationId: string): string | null {
    if (v2Config()) return `/tickets/buy?publication=${encodeURIComponent(publicationId)}`;
    return FEATURE_FLAGS.enablePaidMediaLivepeerV1 ? `/watch?job=${encodeURIComponent(publicationId)}` : null;
}

export function VideoCard({ publication, languages = null }: { publication: LivepeerPublication; languages?: readonly string[] | null }) {
    const config = v2Config();
    const offer = config && ticketOffer(publication, languages, config.paymentServiceUrl);
    const turkish = /^tr(?:-|$)/i.test(languages?.[0] ?? '');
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
                {!offer && <>
                    <span aria-hidden="true" className="absolute inset-0 bg-black/20" />
                    <span className="relative flex h-14 w-14 items-center justify-center rounded-full border border-white/20 bg-black/50">
                        <Play className="h-6 w-6 fill-current" />
                    </span>
                </>}
            </div>
            <div className="p-4">
                <div className="flex items-start justify-between gap-4">
                    <h2 className="font-semibold [overflow-wrap:anywhere] group-hover:text-emerald-300">{publication.title}</h2>
                    {offer ? <ArrowUpRight aria-hidden="true" className="size-5 shrink-0 text-zinc-400" />
                        : <span className="shrink-0 text-xs font-bold">{formatUsdc(publication.price_usdc)} USDC</span>}
                </div>
                {(!offer || !/^[a-f0-9]{64}$/.test(publication.creator_id)) &&
                    <p className="mt-3 truncate text-xs text-zinc-400">{publication.creator_id}</p>}
                {offer && <p className="mt-4 flex items-center gap-2 border-t border-white/10 pt-3 text-sm font-medium text-zinc-200">
                    <Ticket aria-hidden="true" className="size-4 text-indigo-300" />
                    {languages === null ? '…' : offer.price ?? (turkish ? 'Yeni bilet alınamıyor' : 'Tickets are unavailable')}
                </p>}
            </div>
        </Card>
    );
    const href = publicationHref(publication.publication_id);
    return href ? (
        <Link href={href} className="group rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400">
            {card}
        </Link>
    ) : (
        <div className="group rounded-lg">{card}</div>
    );
}
