'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { isClosedViewerPage, LANDING_NAV_PATHS } from '@/components/landing/landing-paths';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { isScreenPreview, v2Config } from '@/lib/v2/config';
import { TURKISH_APP_TITLES } from '@/lib/v2/page-titles';
import { cn } from '@/lib/utils';

/** The landing pages end in their own footer with these links, so the strip would repeat them. */
const PAGES_WITH_OWN_FOOTER = ['/', '/tr'];

// Public Turkish pages keep the neutral report link while legal drafts are English only.
export const LEGAL_LINKS = {
    en: [
        { href: '/terms', label: 'Terms' },
        { href: '/refund-policy', label: 'Refund policy' },
        { href: '/privacy', label: 'Privacy' },
        { href: '/report', label: 'Report content' },
    ],
    tr: [
        { href: '/tr/report', label: 'İçerik bildir' },
    ],
} as const;

const APP_LINKS_TR = [
    { href: '/terms', label: 'Koşullar (EN)' },
    { href: '/refund-policy', label: 'İade politikası (EN)' },
    { href: '/privacy', label: 'Gizlilik (EN)' },
    ...LEGAL_LINKS.tr,
];

export function LegalFooter({ lang }: { lang: 'en' | 'tr' }) {
    const pathname = usePathname();
    const { turkish } = useBrowserLanguages();
    const app = Object.hasOwn(TURKISH_APP_TITLES, pathname) && (!!v2Config() || isScreenPreview(pathname));
    const appTr = app && turkish;
    const locale = turkish && (app || isClosedViewerPage(pathname)) ? 'tr' : lang;
    const links = appTr ? APP_LINKS_TR : LEGAL_LINKS[locale];
    if (pathname && PAGES_WITH_OWN_FOOTER.includes(pathname)) return null;
    // Pages with the landing navigation line the strip up with its grid; the app pages keep their container.
    const grid = pathname && LANDING_NAV_PATHS.includes(pathname) ? 'mx-auto w-full max-w-[1280px] px-4 sm:px-8 lg:px-12' : 'container mx-auto px-4';
    return <footer lang={locale} className="border-t border-white/10 bg-black">
        {/* zinc-400 on black keeps the 12px links above 4.5:1. */}
        <nav aria-label={locale === 'tr' ? 'Yasal' : 'Legal'} className={cn(grid, 'flex flex-wrap gap-x-5 gap-y-2 py-4 text-xs text-zinc-400')}>
            {links.map((item) => <Link key={item.href} href={item.href} target={app ? '_blank' : undefined}
                rel={app ? 'noopener noreferrer' : undefined}
                className="inline-flex min-h-11 items-center hover:text-white focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-white">
                {item.label}{app && <span className="sr-only">{appTr ? ' (yeni sekme)' : ' (new tab)'}</span>}
            </Link>)}
        </nav>
    </footer>;
}
