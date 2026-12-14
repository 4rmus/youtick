import type { ReactNode } from 'react';

import { buttonVariants } from '@/components/ui/button';
import { display, field, focus, frame, surface } from '@/components/ui/styles';
import { cn } from '@/lib/utils';

interface PageShellProps {
    children: ReactNode;
    className?: string;
}

export function PageShell({ children, className }: PageShellProps) {
    return (
        <div className={cn(frame, 'page-shell min-h-[calc(100svh-4rem)] py-7 sm:py-10 lg:py-12', className)}>
            {children}
        </div>
    );
}

export const publicPage = {
    wrap: frame,
    display,
    eyebrow: 'mb-3 flex items-center gap-3 text-xs font-semibold uppercase tracking-[0.13em] text-zinc-200 before:size-2 before:rounded-full before:bg-link before:shadow-[0_0_12px_#4466ff] sm:mb-5 sm:text-sm',
    lead: 'text-lg leading-relaxed text-zinc-300',
    focus,
    primary: buttonVariants({ size: 'lg' }),
    /** A link that stands on its own line (FAQ links, the way back home). */
    link: cn('inline-flex min-h-11 items-center gap-2 text-[15px] font-semibold text-white underline-offset-4 hover:underline', focus),
    /** A link inside a sentence. */
    inlineLink: cn('font-medium text-white underline decoration-white/40 underline-offset-4 hover:decoration-white', focus),
    panel: cn(surface, 'p-5 sm:p-8'),
    legend: 'mb-4 text-xl font-semibold tracking-[-0.02em] text-white',
    label: 'mb-2 block text-[15px] font-medium text-zinc-100',
    hint: 'mt-2 text-sm leading-snug text-zinc-400',
    field,
    checkbox: cn('mt-0.5 size-5 shrink-0 cursor-pointer accent-spotlight', focus),
    consent: 'flex min-h-11 cursor-pointer gap-3 text-[15px] leading-relaxed text-zinc-300',
    alert: 'rounded-xl border border-red-400/40 bg-red-500/10 px-4 py-3 text-[15px] leading-snug text-red-200',
} as const;

export function PublicPageShell({ locale, children }: { locale: 'en' | 'tr'; children: ReactNode }) {
    return (
        <div lang={locale} dir="ltr" className="min-h-[calc(100svh-4rem)] text-zinc-300">
            <div className={cn(frame, 'py-9 sm:py-14 lg:py-20')}>{children}</div>
        </div>
    );
}
