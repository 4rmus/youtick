'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { DeviceKey } from '@/lib/v2/device-key';
import type { Screening } from '@/lib/v2/screening-guide';
import { deviceIsListed, playableStatus, type MarketTicket } from '@/lib/v2/tickets';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { PublishedCover, screeningTitle } from './ScreeningCover';
import { SignedInBar } from './SignInPanel';
import { TicketPlayer } from './TicketPlayer';
import { useTicketRefresh } from './useTicketRefresh';

/** Only the ticket confirmed for this checkout can open the player. Play remains explicit. */
export function PurchasedScreening({ item, ticket: initial, device, tr }: {
    item: Screening; ticket: MarketTicket; device: DeviceKey; tr: boolean;
}) {
    const { config } = useNearAuthV2();
    const [{ ticket, checkedAt }, setTicket] = useState(() => ({ ticket: initial, checkedAt: Date.now() }));
    const [active, setActive] = useState(false);
    const title = screeningTitle(item, item.publication_id, tr);
    const available = ticket.publication_id === item.publication_id && ticket.creator_id === item.creator_id
        && (item.availability === 'ACTIVE' || item.availability === 'SALES_SUSPENDED') && playableStatus(ticket.status);
    const playable = available && deviceIsListed(ticket, device.sessionPublicKey, checkedAt);
    const entries = useMemo(() => [{ ticket }], [ticket]);
    const refresh = useTicketRefresh(playable ? entries : undefined, ticket.ticket_id, device, active,
        (previous, next) => {
            const updated = { ticket: next, checkedAt: Date.now() };
            setTicket(current => current.ticket === previous ? updated : current);
        });

    return <section id="ticket-player" aria-labelledby="screening-title" lang={tr ? 'tr' : 'en'} className="mx-auto max-w-5xl space-y-5 px-4 py-6 text-white sm:px-8">
        <SignedInBar tr={tr} />
        <header className="space-y-2">
            {available && <p role="status" className="flex items-center gap-2 text-sm font-semibold text-emerald-300">
                <CheckCircle2 className="size-5" aria-hidden="true" />{tr ? 'Biletin hazır' : 'Your ticket is ready'}
            </p>}
            <h1 id="screening-title" className="text-3xl font-semibold tracking-tight [overflow-wrap:anywhere]">{title}</h1>
        </header>
        {playable ? <TicketPlayer bridgeUrl={config.bridgeUrl} network={config.auth.network} contractId={config.marketContractId}
            ticketId={ticket.ticket_id} device={device} firstPlay={ticket.status === 'purchased'}
            title={title} cover={<PublishedCover item={item} />} onActiveChange={setActive} onTicketChange={() => refresh.current?.()} />
            : <p role="alert" className="text-zinc-300">{available
                ? (tr ? 'Bu cihazın bağlantısını Biletlerim’den kontrol et.' : 'Check this device in My tickets.')
                : (tr ? 'Bu gösterim artık izlenemiyor. Biletinin durumunu kontrol et.' : 'This screening is no longer available. Check your ticket status.')}</p>}
        <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-zinc-300">{ticket.rail === 'card'
                ? (tr ? 'Kart iadesi için Biletlerim’den destek alabilirsin.' : 'Find card refund support in My tickets.')
                : (tr ? 'İade başvurunu Biletlerim’den takip edebilirsin.' : 'Track refund requests in My tickets.')}</p>
            <Button asChild variant="outline"><Link href="/tickets">{tr ? 'Biletlerim’e git' : 'Go to My tickets'}</Link></Button>
        </div>
    </section>;
}
