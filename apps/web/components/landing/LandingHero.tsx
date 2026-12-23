'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, ArrowUpRight, Bell, Play, X } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { display, focus, frame as wrap } from '@/components/ui/styles';
import { cn } from '@/lib/utils';
import { HeroVideo } from './HeroVideo';
import type { heroProgrammeLink, LandingCopy, LandingCtas, LandingLocale } from './landing-copy';

const notice = cn(buttonVariants({ size: 'lg', variant: 'outline' }), 'border-white/50 bg-black/35 px-5 hover:border-foreground hover:bg-black/60');

export function LandingHero({ locale, copy, ctas, programmeLink }: {
    locale: LandingLocale;
    copy: LandingCopy['hero'];
    ctas: LandingCtas;
    programmeLink: ReturnType<typeof heroProgrammeLink>;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    const [player, setPlayer] = useState<'closed' | 'open' | 'error'>('closed');
    const film = `/brand/landing/showtime-${locale}`;
    const duration = locale === 'tr' ? '0:51' : '0:50';
    const { promo } = copy;

    return (
        <section className="relative isolate overflow-hidden bg-background">
            <HeroVideo labels={copy.video} suspended={player !== 'closed'} />
            <div aria-hidden="true" className="absolute inset-0 bg-[linear-gradient(180deg,#0009,transparent_16%)] sm:bg-[linear-gradient(0deg,var(--background),transparent_36%),linear-gradient(90deg,var(--background)_38%,#070707db_44%,transparent_58%)]" />
            <div className={cn(wrap, 'relative z-10 pb-8 pt-[42vw] sm:py-16 lg:py-[clamp(5rem,10vh,8rem)]')}>
                <p className="flex items-center gap-2.5 text-xs font-semibold uppercase tracking-[0.115em] text-muted-foreground sm:text-sm">
                    <span aria-hidden="true" className="size-2 rounded-full bg-muted-foreground" />
                    {copy.badge}
                </p>
                <h1 className={cn(display, 'mt-3 whitespace-pre-line text-[clamp(2rem,10vw,3.75rem)] font-[650] leading-[1.02] tracking-[-0.05em] sm:mt-6 sm:text-[clamp(2.1rem,5.85vw,4.875rem)]')}>
                    {copy.title}
                </h1>
                <p className="mt-5 max-w-[26em] whitespace-pre-line text-pretty text-base leading-relaxed text-muted-foreground sm:max-w-[min(45%,24em)] lg:text-xl">{copy.lead}</p>
                <div className="mt-6 flex flex-col gap-3 sm:mt-8 sm:flex-row">
                    <Button type="button" size="lg" aria-haspopup="dialog" className="gap-3 px-6" onClick={() => {
                        dialog.current?.showModal();
                        setPlayer('open');
                    }}>
                        <Play aria-hidden="true" className="fill-current" />
                        {promo.watch}
                        <span aria-hidden="true" className="border-l border-black/20 pl-3 text-sm font-medium tabular-nums text-neutral-600">{duration}</span>
                    </Button>
                    <Link href={ctas.primary.href} className={notice}><Bell aria-hidden="true" />{ctas.primary.label}</Link>
                </div>
                <Link href={ctas.secondary.href} className={cn('mt-2 flex min-h-11 w-fit items-center gap-2 text-[15px] font-semibold text-muted-foreground underline-offset-4 hover:text-foreground hover:underline max-sm:mx-auto sm:mt-3', focus)}>
                    {ctas.secondary.label}<ArrowUpRight aria-hidden="true" className="size-4" />
                </Link>
                {programmeLink && (
                    <Link href={`#${programmeLink.hash}`} className={cn('mt-6 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-white underline-offset-4 hover:underline', focus)}>
                        {programmeLink.label}<ArrowRight aria-hidden="true" className="size-4" />
                    </Link>
                )}
            </div>
            <dialog
                ref={dialog}
                aria-label={promo.title}
                onClose={() => setPlayer('closed')}
                className="fixed inset-0 m-auto w-[min(96vw,68rem)] max-w-none overflow-y-auto overscroll-contain rounded-2xl border border-white/15 bg-background text-foreground shadow-2xl backdrop:bg-black/90"
            >
                <div className="flex items-center justify-between gap-2 py-2 pl-5 pr-2">
                    <p className="font-semibold">{promo.title}</p>
                    <Button type="button" variant="ghost" size="icon" aria-label={promo.close} onClick={() => dialog.current?.close()}>
                        <X aria-hidden="true" />
                    </Button>
                </div>
                {player === 'open' && (
                    <video
                        src={`${film}.mp4`}
                        aria-label={promo.title}
                        controls
                        autoPlay
                        playsInline
                        onError={() => setPlayer('error')}
                        className="aspect-video max-h-[min(75dvh,calc(100dvh-9rem))] w-full bg-black"
                    >
                        <track kind="captions" src={`${film}.vtt`} srcLang={locale} label={promo.language} />
                    </video>
                )}
                {player === 'error' && (
                    <div className="grid justify-items-center gap-4 bg-black py-12">
                        <p role="alert">{promo.error}</p>
                        <Button type="button" onClick={() => setPlayer('open')}>{promo.retry}</Button>
                    </div>
                )}
                <p className="px-5 py-4 text-sm text-muted-foreground">{promo.note}</p>
            </dialog>
        </section>
    );
}
