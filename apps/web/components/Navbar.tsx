'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Clapperboard, Globe, Menu, Ticket } from 'lucide-react';
import { BrandWordmark } from '@/components/BrandWordmark';
import { Button } from '@/components/ui/button';
import { frame } from '@/components/ui/styles';
import { faqHref, getLandingCopy, getLandingCtas, landingHomeHref, landingNavSections, type LandingLocale } from '@/components/landing/landing-copy';
import { openingProgrammeMode } from '@/components/landing/opening-programme';
import { isClosedViewerPage } from '@/components/landing/landing-paths';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { TURKISH_APP_TITLES } from '@/lib/v2/page-titles';
import { isScreenPreview, previewScreensEnabled, studioEnabled, v2Config } from '@/lib/v2/config';
import { FEATURE_FLAGS, LAUNCH_STAGE } from '@/lib/constants';

const TURKISH_PATHS = ['/tr', '/tr/apply', '/tr/notify', '/tr/faq', '/tr/report'];
/** Public pages that exist in both languages, mapped to their counterpart; the legal pages are English only. */
const LANGUAGE_COUNTERPARTS: Readonly<Record<string, string>> = {
    '/': '/tr', '/tr': '/',
    '/apply': '/tr/apply', '/tr/apply': '/apply',
    '/notify': '/tr/notify', '/tr/notify': '/notify',
    '/faq': '/tr/faq', '/tr/faq': '/faq',
    '/report': '/tr/report', '/tr/report': '/report',
};

function TicketNavigation({ pathname, market }: { pathname: string; market?: string }) {
    const { turkish } = useBrowserLanguages();
    useEffect(() => {
        if (!turkish) return;
        const language = document.documentElement.lang;
        document.documentElement.lang = 'tr';
        return () => { document.documentElement.lang = language; };
    }, [turkish]);
    const studio = !market || studioEnabled(market);
    const discover = market && (FEATURE_FLAGS.enableStream || FEATURE_FLAGS.enableDerivedReadModel);
    const link = 'relative inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-full px-2 text-sm font-medium text-zinc-300 transition-colors hover:bg-white/5 hover:text-white aria-[current]:bg-spotlight/12 aria-[current]:text-spotlight sm:px-4 sm:text-[15px]';
    return <nav lang={turkish ? 'tr' : 'en'} className="ticket-navigation sticky top-0 z-40 border-b border-white/10 bg-background/95 backdrop-blur-lg">
        <div className="container mx-auto flex min-h-16 items-center gap-2 px-4 min-[360px]:gap-4 sm:gap-7">
            <Link href={turkish ? '/tr' : '/'} className="mr-auto inline-flex min-h-11 items-center text-lg sm:text-[22px]"><BrandWordmark /></Link>
            {discover && <Link href="/discover" aria-current={pathname === '/discover' ? 'page' : undefined} className={link}>
                {turkish ? 'Keşfet' : 'Discover'}
            </Link>}
            <Link href="/tickets" aria-current={pathname === '/tickets' ? 'page' : undefined} className={link}>
                <Ticket className="hidden size-4 min-[390px]:block" aria-hidden="true" />{turkish ? 'Biletlerim' : 'My tickets'}
            </Link>
            {!market && <Link href="/tickets/buy" aria-current={pathname === '/tickets/buy' ? 'page' : undefined} className={link}>
                {turkish ? 'Ödeme' : 'Checkout'}
            </Link>}
            {studio && <Link href="/studio" aria-current={pathname === '/studio' ? 'page' : undefined} className={`${link} min-w-11`}>
                <Clapperboard className="size-4" aria-hidden="true" /><span className="sr-only sm:not-sr-only">{turkish ? 'Stüdyo' : 'Studio'}</span>
            </Link>}
        </div>
    </nav>;
}

export function Navbar() {
    const pathname = usePathname();
    const { turkish } = useBrowserLanguages();
    const closed = isClosedViewerPage(pathname);
    if (!closed && Object.hasOwn(TURKISH_APP_TITLES, pathname)) {
        const config = v2Config();
        if (config) return <TicketNavigation pathname={pathname} market={config.marketContractId} />;
        if (isScreenPreview(pathname)) return <TicketNavigation pathname={pathname} />;
    }
    // The public pages use the landing navigation in their own language.
    const locale: LandingLocale = TURKISH_PATHS.includes(pathname) || (closed && turkish) ? 'tr' : 'en';
    const copy = getLandingCopy(locale, LAUNCH_STAGE);
    const ctas = getLandingCtas(locale, LAUNCH_STAGE);
    const landingHome = landingHomeHref(locale);
    const sections = landingNavSections(copy, openingProgrammeMode());
    const counterpart = LANGUAGE_COUNTERPARTS[pathname];
    const otherLocale: LandingLocale = locale === 'tr' ? 'en' : 'tr';
    const showNotice = ![landingHome, ctas.primary.href, ctas.secondary.href].includes(pathname);
    const links = [
        ...(previewScreensEnabled() && (pathname === landingHome || closed)
            ? [{ href: '/tickets', label: locale === 'tr' ? 'Biletlerim' : 'My tickets' }] : []),
        ...(closed ? [ctas.secondary] : []),
        ...sections.map(({ hash, label }) => ({ href: `${landingHome}#${hash}`, label })),
        { href: faqHref(locale), label: locale === 'tr' ? 'SSS' : 'FAQ' },
    ].map(({ href, label }) => (
        <Link
            key={href}
            href={href}
            aria-current={pathname === href ? 'page' : undefined}
            className="flex min-h-12 items-center text-base font-medium text-zinc-300 hover:text-white aria-[current]:text-white lg:px-3 lg:text-sm"
        >
            {label}
        </Link>
    ));
    return (
        <nav lang={locale} className="sticky top-0 z-40 border-b border-white/10 bg-background/95 backdrop-blur-lg">
            {/* The same grid as the landing (components/landing/LandingPage.tsx), so the wordmark lines up with the page. */}
            <div className={`${frame} flex min-h-16 items-center justify-between gap-2 py-2`}>
                <Link href={landingHome} className="inline-flex min-h-11 items-center text-[22px]"><BrandWordmark /></Link>
                <div className="hidden items-center lg:flex">{links}</div>
                <div className="flex items-center gap-1 sm:gap-3">
                    {counterpart && (
                        <Link href={counterpart} hrefLang={otherLocale} lang={otherLocale} className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md px-2 text-sm font-medium text-zinc-200 hover:text-white">
                            <Globe aria-hidden="true" className="size-4" />
                            <span className="sm:hidden">{copy.nav.language.short}</span>{' '}
                            <span className="sr-only sm:not-sr-only">{copy.nav.language.label}</span>
                        </Link>
                    )}
                    {showNotice && <Button asChild size="sm" className="hidden min-h-11 rounded-full px-4 text-[13px] lg:inline-flex"><Link href={ctas.primary.href}>{ctas.primary.label}</Link></Button>}
                    <button type="button" popoverTarget="public-menu" aria-label={locale === 'tr' ? 'Menü' : 'Menu'} className="grid size-11 place-items-center lg:hidden">
                        <Menu aria-hidden="true" className="size-5" />
                    </button>
                </div>
            </div>
            <div id="public-menu" popover="auto" onClick={(event) => event.currentTarget.hidePopover()} className="fixed inset-x-0 top-16 m-0 max-h-[calc(100dvh-4rem)] w-full divide-y divide-white/10 overflow-y-auto border-b border-white/15 bg-black px-4 py-2 shadow-xl sm:px-8 lg:hidden">
                {links}
                {showNotice && <Link href={ctas.primary.href} className="flex min-h-12 items-center font-semibold text-white">{ctas.primary.label}</Link>}
            </div>
        </nav>
    );
}
