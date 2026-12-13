import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

interface PageShellProps {
    children: ReactNode;
    className?: string;
}

export function PageShell({ children, className }: PageShellProps) {
    return (
        <div className={cn('container mx-auto min-h-[calc(100vh-4rem)] px-4 py-8 sm:py-10 md:py-12', className)}>
            {children}
        </div>
    );
}

const focus = 'focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-white';

/**
 * Class names of the public form and FAQ pages (/apply, /notify, /faq and their Turkish pages). They repeat the
 * landing's (components/landing/LandingPage.tsx): the same grid as the landing navbar, Instrument Sans, white
 * rounded-full buttons, zinc text on #0b0b0c and 44px targets. Field borders keep 3:1 against the page and the
 * smallest text stays at zinc-400 or lighter (AA on #0b0b0c).
 */
export const publicPage = {
    wrap: 'mx-auto w-full max-w-[1280px] px-4 sm:px-8 lg:px-12',
    display: 'font-semibold tracking-[-0.03em] [font-stretch:90%] text-balance text-white',
    eyebrow: 'mb-3 flex items-center gap-3 text-xs font-semibold uppercase tracking-[0.13em] text-zinc-200 before:size-2 before:rounded-full before:bg-[#708bff] before:shadow-[0_0_12px_#4466ff] sm:mb-5 sm:text-sm',
    lead: 'text-lg leading-relaxed text-zinc-300',
    focus,
    primary: cn('inline-flex min-h-13 items-center justify-center gap-2.5 rounded-full bg-white px-7 text-base font-semibold text-black transition-colors hover:bg-zinc-200 disabled:cursor-wait disabled:opacity-70', focus),
    /** A link that stands on its own line (FAQ links, the way back home). */
    link: cn('inline-flex min-h-11 items-center gap-2 text-[15px] font-semibold text-white underline-offset-4 hover:underline', focus),
    /** A link inside a sentence. */
    inlineLink: cn('font-medium text-white underline decoration-white/40 underline-offset-4 hover:decoration-white', focus),
    panel: 'rounded-2xl border border-white/10 bg-white/[0.035] p-4 sm:p-8',
    legend: 'mb-4 text-xl font-semibold tracking-[-0.02em] text-white',
    label: 'mb-2 block text-[15px] font-medium text-zinc-100',
    hint: 'mt-2 text-sm leading-snug text-zinc-400',
    field: 'block min-h-12 w-full rounded-xl border border-white/40 bg-[#0b0b0c] px-4 py-3 text-base text-white transition-colors placeholder:text-zinc-400 hover:border-white/60 focus-visible:border-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white',
    checkbox: 'mt-0.5 size-5 shrink-0 cursor-pointer accent-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white',
    consent: 'flex min-h-11 cursor-pointer gap-3 text-[15px] leading-relaxed text-zinc-300',
    alert: 'rounded-xl border border-red-400/40 bg-red-500/10 px-4 py-3 text-[15px] leading-snug text-red-200',
} as const;

/**
 * The page frame of the public form and FAQ pages: the landing's dark page and type (`fontClassName` sets the
 * Instrument Sans variable; each route page loads it with `next/font`, as the landing pages do).
 */
export function PublicPageShell({ locale, fontClassName, children }: { locale: 'en' | 'tr'; fontClassName?: string; children: ReactNode }) {
    return (
        <div lang={locale} dir="ltr" className={cn(fontClassName, 'min-h-[calc(100svh-4rem)] bg-[#0b0b0c] font-landing text-zinc-300 antialiased [color-scheme:dark] selection:bg-white selection:text-black')}>
            <div className={cn(publicPage.wrap, 'py-9 sm:py-14 lg:py-20')}>{children}</div>
        </div>
    );
}
