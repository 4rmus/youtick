'use client';

import { useId, useRef, useState } from 'react';
import { Play, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { StudioKey } from '@/lib/v2/direct-studio';
import type { Screening } from '@/lib/v2/screening-guide';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { TicketPlayer } from './TicketPlayer';

export function ownsScreening(studio: StudioKey | undefined, item: Screening | null | undefined) {
    return !!studio && !!item && studio.creatorId === item.creator_id
        && (item.availability === 'ACTIVE' || item.availability === 'SALES_SUSPENDED');
}

export function StudioWatch({ item, tr, playbackStudio }: {
    item: Screening; tr: boolean; playbackStudio?: StudioKey;
}) {
    const { config, session } = useNearAuthV2();
    const dialog = useRef<HTMLDialogElement>(null);
    const heading = useId();
    const [open, setOpen] = useState(false);
    if (!config.direct || session.status !== 'signed_in' || !session.direct || !session.deviceSession) return null;
    const studio = playbackStudio ?? session.studio;
    if (session.studio && (session.studio !== studio || session.publicKey !== studio.publicKey
        || session.accountId !== studio.creatorId)) return null;
    if (!studio || !ownsScreening(studio, item) || !item.generation) return null;
    const title = item.title || (tr ? 'Eserim' : 'My work');
    return <>
        <Button type="button" className="max-sm:w-full" onClick={() => {
            dialog.current?.showModal();
            setOpen(true);
        }}>
            <Play className="fill-current" aria-hidden="true" />{tr ? 'Eserimi izle' : 'Watch my work'}
        </Button>
        <dialog ref={dialog} aria-labelledby={heading} onClose={() => setOpen(false)}
            className="fixed m-auto max-h-[95dvh] w-[min(96vw,72rem)] overflow-auto rounded-2xl border border-white/20 bg-black text-white backdrop:bg-black/90">
            <div className="flex items-center justify-between gap-3 py-1 pl-4 pr-1">
                <h2 id={heading} className="truncate font-semibold">{title}</h2>
                <Button type="button" variant="ghost" size="icon" aria-label={tr ? 'Oynatıcıyı kapat' : 'Close player'}
                    onClick={() => dialog.current?.close()}><X aria-hidden="true" /></Button>
            </div>
            {open && <TicketPlayer key={[session.direct.loginId, studio.publicKey, item.publication_id, item.generation].join(':')}
                bridgeUrl={config.bridgeUrl} network={config.auth.network} contractId={config.marketContractId}
                studio={studio} publication={item.publication_id} generation={item.generation} firstPlay={false} title={title} />}
        </dialog>
    </>;
}
