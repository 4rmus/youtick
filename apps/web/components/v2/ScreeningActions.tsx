'use client';

import { useId, useRef, useState } from 'react';
import { Check, Play, Share2, X } from 'lucide-react';
import { screeningUrl } from '@/lib/v2/screening-guide';

export function ScreeningActions({ publication, title, trailer, tr }: {
    publication?: string; title: string; trailer?: string; tr: boolean;
}) {
    const [copied, setCopied] = useState(false);
    const [manual, setManual] = useState('');
    const dialog = useRef<HTMLDialogElement>(null);
    const video = useRef<HTMLVideoElement>(null);
    const [unavailable, setUnavailable] = useState(false);
    const dialogTitle = useId();

    async function share() {
        if (!publication) return;
        const url = screeningUrl(window.location.origin, publication);
        setManual('');
        setCopied(false);
        if (navigator.share) {
            try {
                await navigator.share({ title, url });
                return;
            } catch (error) {
                if (error instanceof Error && error.name === 'AbortError') return;
            }
        }
        try {
            await navigator.clipboard.writeText(url);
            setCopied(true);
        } catch {
            setManual(url);
        }
    }

    return <>
        <div className="flex flex-wrap items-center gap-3">
            {trailer && <button type="button" className="inline-flex min-h-12 items-center gap-2 rounded-full bg-white px-4 text-sm font-semibold text-black hover:bg-zinc-200 sm:px-5 sm:text-base"
                onClick={() => {
                    dialog.current?.showModal();
                    const player = video.current!;
                    player.src = trailer;
                    void player.play().catch(() => { /* Native controls remain available when autoplay is blocked. */ });
                }}>
                <Play className="size-4 fill-current" aria-hidden="true" />{tr ? 'Fragmanı izle' : 'Watch trailer'}
            </button>}
            {publication && <button type="button" className="inline-flex min-h-12 items-center gap-2 rounded-full border border-white/40 bg-black/30 px-4 text-sm font-medium text-white hover:bg-white/15 sm:px-5 sm:text-base"
                onClick={() => void share()}>
                {copied ? <Check aria-hidden="true" className="size-4" /> : <Share2 aria-hidden="true" className="size-4" />}
                {tr ? 'Paylaş' : 'Share'}
            </button>}
            <span role="status" className="text-sm text-zinc-200 empty:hidden">{copied && (tr ? 'Bağlantı kopyalandı' : 'Link copied')}</span>
        </div>
        {manual && <label className="mt-3 block max-w-lg text-sm text-white">
            {tr ? 'Bağlantıyı seçip kopyala' : 'Select and copy the link'}
            <input readOnly autoFocus value={manual} onFocus={event => event.target.select()} className="mt-2 block min-h-11 w-full rounded-lg border border-white/30 bg-black/80 px-3" />
        </label>}
        {trailer && <dialog ref={dialog} aria-labelledby={dialogTitle} className="fixed m-auto w-[min(95vw,64rem)] overflow-hidden rounded-xl border border-white/20 bg-black text-white backdrop:bg-black/90"
            onClose={() => {
                const player = video.current!;
                player.pause();
                player.removeAttribute('src');
                player.load();
                setUnavailable(false);
            }}>
            <div className="flex items-center justify-between gap-3 py-1 pl-4 pr-1">
                <h2 id={dialogTitle} className="truncate font-semibold">{title} · {tr ? 'Fragman' : 'Trailer'}</h2>
                <button type="button" aria-label={tr ? 'Fragmanı kapat' : 'Close trailer'} onClick={() => dialog.current?.close()}
                    className="grid size-11 shrink-0 place-items-center rounded-full hover:bg-white/15"><X className="size-5" /></button>
            </div>
            <video ref={video} crossOrigin="anonymous" controls playsInline preload="none" aria-labelledby={dialogTitle} hidden={unavailable}
                onError={() => { if (dialog.current?.open) setUnavailable(true); }} className="aspect-video max-h-[calc(95dvh-4rem)] w-full" />
            {unavailable && <p role="alert" className="p-8 text-center">{tr ? 'Fragman şu anda oynatılamıyor.' : 'The trailer is unavailable right now.'}</p>}
        </dialog>}
    </>;
}
