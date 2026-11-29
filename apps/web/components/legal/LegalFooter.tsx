'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { LANDING_NAV_PATHS } from '@/components/landing/landing-paths';
import { cn } from '@/lib/utils';

/** The landing pages end in their own footer with these links, so the strip would repeat them. */
const PAGES_WITH_OWN_FOOTER = ['/', '/tr'];

/**
 * Legal navigation under every page except the landing pages. English pages link the English legal drafts; Turkish pages carry
 * only the neutral navigation label to the (English) report page, because Turkish legal texts wait for
 * counsel (launch brief 2026-10-18, K14).
 */
export const LEGAL_LINKS = {
    en: [
        { href: '/terms', label: 'Terms' },
        { href: '/refund-policy', label: 'Refund policy' },
        { href: '/privacy', label: 'Privacy' },
        { href: '/report', label: 'Report content' },
    ],
    tr: [
        { href: '/report', label: 'İçerik bildir' },
    ],
} as const;

export function LegalFooter({ lang }: { lang: 'en' | 'tr' }) {
    const pathname = usePathname();
    if (pathname && PAGES_WITH_OWN_FOOTER.includes(pathname)) return null;
    // Pages with the landing navigation line the strip up with its grid; the app pages keep their container.
    const grid = pathname && LANDING_NAV_PATHS.includes(pathname) ? 'mx-auto w-full max-w-[1280px] px-4 sm:px-8 lg:px-12' : 'container mx-auto px-4';
    return <footer className="border-t border-white/10 bg-black">
        {/* zinc-400 on black keeps the 12px links above 4.5:1. */}
        <nav aria-label={lang === 'tr' ? 'Yasal' : 'Legal'} className={cn(grid, 'flex flex-wrap gap-x-5 gap-y-2 py-4 text-xs text-zinc-400')}>
            {LEGAL_LINKS[lang].map((item) => <Link key={item.href} href={item.href} className="inline-flex min-h-11 items-center hover:text-white focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-white">{item.label}</Link>)}
        </nav>
    </footer>;
}
