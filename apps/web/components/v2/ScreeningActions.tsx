'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Check, Play, Share2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { field } from '@/components/ui/styles';
import type { Trailer } from '@/lib/v2/screening-editor';
import { screeningUrl } from '@/lib/v2/screening-guide';

export function ScreeningActions({ publication, title, trailer, tr, compact = false }: {
    publication: string; title: string; trailer: Trailer | null; tr: boolean; compact?: boolean;
}) {
    const [copied, setCopied] = useState(false);
    const [manual, setManual] = useState('');

    useEffect(() => {
        if (!compact || !copied) return;
        const timer = window.setTimeout(() => setCopied(false), 2500);
        return () => window.clearTimeout(timer);
    }, [compact, copied]);

    async function share() {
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
            {trailer && <TrailerPlayer title={title} trailer={trailer} tr={tr} />}
            <Button type="button" variant="outline" className={compact ? 'w-32 px-3' : 'border-white/45 bg-black/40 px-4 hover:bg-black/70 sm:px-5 sm:text-base'}
                onClick={() => void share()}>
                {copied ? <Check aria-hidden="true" className="size-4" /> : <Share2 aria-hidden="true" className="size-4" />}
                {compact && copied ? (tr ? 'Kopyalandı' : 'Copied') : (tr ? 'Paylaş' : 'Share')}
            </Button>
            <span role="status" className={compact ? 'sr-only' : 'text-sm text-zinc-200 empty:hidden'}>{copied && (tr ? 'Bağlantı kopyalandı' : 'Link copied')}</span>
        </div>
        {manual && <label className="mt-3 block max-w-lg text-sm text-white">
            {tr ? 'Bağlantıyı seçip kopyala' : 'Select and copy the link'}
            <input readOnly autoFocus value={manual} onFocus={event => event.target.select()} className={`${field} mt-2`} />
        </label>}
    </>;
}

export function TrailerPlayer({ title, trailer, tr, onCheck }: {
    title: string; trailer: Trailer; tr: boolean; onCheck?: (played: boolean) => void;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const dialogTitle = useId();
    const [open, setOpen] = useState(false);
    const [unavailable, setUnavailable] = useState(false);
    const direct = trailer.provider === 'MP4';
    const source = direct ? new URL(trailer.url).hostname : trailer.provider;
    const label = onCheck ? (tr ? 'Önizle' : 'Preview') : (tr ? 'Fragmanı izle' : 'Watch trailer');

    return <>
        <Button type="button" title={source} className="px-4 sm:px-5 sm:text-base"
            onClick={() => {
                dialog.current?.showModal();
                setUnavailable(false);
                setOpen(true);
            }}>
            <Play className="size-4 fill-current" aria-hidden="true" />{label}
        </Button>
        <dialog ref={dialog} aria-labelledby={dialogTitle} onClose={() => setOpen(false)}
            className="fixed m-auto max-h-[95dvh] w-[min(95vw,64rem)] overflow-auto rounded-xl border border-white/20 bg-black text-white backdrop:bg-black/90">
            <div className="flex items-center justify-between gap-3 py-1 pl-4 pr-1">
                <h2 id={dialogTitle} className="truncate font-semibold">{title} · {source}</h2>
                <button type="button" aria-label={tr ? 'Fragmanı kapat' : 'Close trailer'} onClick={() => dialog.current?.close()}
                    className="grid size-11 shrink-0 place-items-center rounded-full hover:bg-white/15"><X className="size-5" /></button>
            </div>
            {open && !unavailable && (direct
                ? <video src={trailer.src} controls playsInline autoPlay aria-labelledby={dialogTitle}
                    onPlaying={event => {
                        const video = event.currentTarget;
                        if (!video.videoWidth) setUnavailable(true);
                        onCheck?.(video.videoWidth > 0);
                    }}
                    onError={() => { setUnavailable(true); onCheck?.(false); }}
                    className="aspect-video max-h-[calc(95dvh-4rem)] w-full" />
                : <iframe src={trailer.src} title={`${title} · ${source}`} allowFullScreen allow="encrypted-media; picture-in-picture"
                    referrerPolicy="strict-origin-when-cross-origin" className="aspect-video min-h-[200px] w-full" />)}
            {unavailable && <p role="alert" className="p-8 text-center">{tr ? 'Fragman şu anda oynatılamıyor.' : 'The trailer is unavailable right now.'}</p>}
            {onCheck && !direct && <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                <p className="max-w-lg text-sm text-zinc-300">{tr ? 'Fragmanı başlat. Açılmıyorsa bağlantıyı ve yerleştirme izinlerini kontrol et.' : 'Start the trailer. If it won’t play, check the link and embedding permissions.'}</p>
                <Button type="button" size="sm"
                    onClick={() => { onCheck(true); dialog.current?.close(); }}>
                    <Check className="size-4" />{tr ? 'Fragman oynuyor' : 'Trailer plays correctly'}
                </Button>
            </div>}
        </dialog>
    </>;
}
