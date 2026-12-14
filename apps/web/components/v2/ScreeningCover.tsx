import Image from 'next/image';
import { Film } from 'lucide-react';
import { livepeerPublicationCoverUrl } from '@/lib/livepeer-publication';
import { v2Config } from '@/lib/v2/config';
import { useScreeningDetails } from '@/lib/v2/screening-editor';
import type { Screening } from '@/lib/v2/screening-guide';
import type { TicketPublication } from '@/lib/v2/tickets';

export function screeningTitle(item: TicketPublication | undefined, id: string, tr = false): string {
    return (typeof item?.title === 'string' && item.title.trim()) || `${tr ? 'Gösterim' : 'Screening'} · ${id}`;
}

export function PublishedCover({ item }: { item: Screening }) {
    const details = useScreeningDetails(v2Config(), item);
    return <ScreeningCover item={item} cover={details.cover} />;
}

export function ScreeningCover({ item, backdrop = false, cover }: { item?: TicketPublication; backdrop?: boolean; cover?: string }) {
    const generation = item?.generation;
    const url = item && item.availability !== 'TAKEDOWN' && generation && Number.isSafeInteger(generation) && generation > 0
        ? livepeerPublicationCoverUrl({ publication_id: item.publication_id, generation }) : null;
    return <div aria-hidden="true" className="absolute inset-0 grid place-items-center bg-gradient-to-br from-slate-800 to-zinc-950">
        {!backdrop && <Film className="size-8 text-slate-400" />}
        {url && <Image key={url} fill unoptimized loading={backdrop ? 'eager' : 'lazy'} src={url} alt="" className="object-cover" onError={(event) => { event.currentTarget.hidden = true; }} />}
        {cover && item?.availability !== 'TAKEDOWN' && <Image key={cover} fill unoptimized crossOrigin="anonymous" loading={backdrop ? 'eager' : 'lazy'}
            src={cover} alt="" className="object-cover" onError={event => { event.currentTarget.hidden = true; }} />}
    </div>;
}
