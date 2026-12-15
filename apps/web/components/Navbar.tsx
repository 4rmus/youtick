'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ArrowRightLeft, Clapperboard, Globe, LogOut, Menu, Ticket, User, X } from 'lucide-react';
import { BrandWordmark } from '@/components/BrandWordmark';
import { useWallet } from '@/components/providers/WalletProvider';
import { Button } from '@/components/ui/button';
import { frame } from '@/components/ui/styles';
import { faqHref, getLandingCopy, getLandingCtas, landingHomeHref, landingNavSections, type LandingLocale } from '@/components/landing/landing-copy';
import { isClosedViewerPage, LANDING_NAV_PATHS } from '@/components/landing/landing-paths';
import { openingProgrammeMode } from '@/components/landing/opening-programme';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { TURKISH_APP_TITLES } from '@/lib/v2/page-titles';
import { studioEnabled, v2Config } from '@/lib/v2/config';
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

const LINKS = [
    { href: '/discover', label: 'Discover', tr: 'Keşfet' },
    { href: '/upload', label: 'Upload', tr: 'Yükle' },
    { href: '/profile', label: 'Profile', tr: 'Profil' },
];

function TicketNavigation({ pathname, market }: { pathname: string; market: string }) {
    const { turkish } = useBrowserLanguages();
    useEffect(() => {
        if (!turkish) return;
        const language = document.documentElement.lang;
        document.documentElement.lang = 'tr';
        return () => { document.documentElement.lang = language; };
    }, [turkish]);
    const studio = studioEnabled(market);
    const discover = FEATURE_FLAGS.enablePaidMediaLivepeerV1 || FEATURE_FLAGS.enableDerivedReadModel;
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
            {studio && <Link href="/studio" aria-current={pathname === '/studio' ? 'page' : undefined} className={`${link} min-w-11`}>
                <Clapperboard className="size-4" aria-hidden="true" /><span className="sr-only sm:not-sr-only">{turkish ? 'Stüdyo' : 'Studio'}</span>
            </Link>}
        </div>
    </nav>;
}

export function Navbar() {
    const pathname = usePathname();
    const { turkish } = useBrowserLanguages();
    const { accountId, connect, isReady, signOut } = useWallet();
    const [isMenuOpen, setIsMenuOpen] = useState(false);
    if (Object.hasOwn(TURKISH_APP_TITLES, pathname)) {
        const config = v2Config();
        if (config) return <TicketNavigation pathname={pathname} market={config.marketContractId} />;
    }
    // The public pages use the landing navigation in their own language.
    const closed = isClosedViewerPage(pathname);
    const isLanding = LANDING_NAV_PATHS.includes(pathname);
    const locale: LandingLocale = TURKISH_PATHS.includes(pathname) || (closed && turkish) ? 'tr' : 'en';
    const copy = getLandingCopy(locale, LAUNCH_STAGE);
    const ctas = getLandingCtas(locale, LAUNCH_STAGE);
    const landingHome = landingHomeHref(locale);
    const sections = landingNavSections(copy, openingProgrammeMode());
    const counterpart = LANGUAGE_COUNTERPARTS[pathname];
    const otherLocale: LandingLocale = locale === 'tr' ? 'en' : 'tr';
    const appLinks = accountId ? LINKS : LINKS.filter((link) => link.href !== '/profile');

    if (closed || (isLanding && !accountId)) {
        const showNotice = ![landingHome, ctas.primary.href, ctas.secondary.href].includes(pathname);
        const links = [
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
                        {FEATURE_FLAGS.enablePaidMediaLivepeerV1 && (
                            <Button size="sm" className="min-h-11 px-3.5 text-[13px]" disabled={!isReady} onClick={() => void connect()}>{copy.nav.connect}</Button>
                        )}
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

    const tr = locale === 'tr';
    const changeAccount = tr ? 'Hesap değiştir' : 'Switch account';
    const disconnect = tr ? 'Bağlantıyı kes' : 'Disconnect';
    return (
        <nav className="sticky top-0 z-50 w-full border-b border-white/10 bg-black/95 backdrop-blur-md">
            <div className="container relative mx-auto flex h-16 items-center justify-between px-4">
                <div className="flex items-center gap-4">
                    <Link href={landingHome} className="text-xl text-white"><BrandWordmark /></Link>
                    {counterpart && <Link href={counterpart} hrefLang={otherLocale} lang={otherLocale}
                        className="inline-flex min-h-11 items-center gap-1.5 text-sm text-zinc-300">
                        <Globe className="size-4" aria-hidden="true" />{copy.nav.language.label}
                    </Link>}
                </div>

                <div className="absolute left-1/2 top-1/2 hidden -translate-x-1/2 -translate-y-1/2 items-center gap-8 md:flex">
                    {appLinks.map((link) => (
                        <Link
                            key={link.href}
                            href={link.href}
                            className={pathname === link.href ? 'text-sm font-bold text-near-green' : 'text-sm font-medium text-zinc-400 transition-colors hover:text-near-green'}
                        >
                            {tr ? link.tr : link.label}
                        </Link>
                    ))}
                </div>

                <div className="hidden items-center md:flex">
                    {accountId ? (
                        <div className="flex items-center gap-2 rounded-full border border-near-green/30 bg-black py-1 pl-3 pr-1">
                            <User className="h-3 w-3 text-near-green" />
                            <span className="max-w-[100px] truncate font-mono text-xs text-zinc-400">{accountId}</span>
                            {FEATURE_FLAGS.publicTestnetVideoV1 && (
                                <Button aria-label={changeAccount} title={changeAccount} size="icon" variant="ghost"
                                    className="h-11 w-11 rounded-full" disabled={!isReady} onClick={() => void connect()}>
                                    <ArrowRightLeft />
                                </Button>
                            )}
                            <Button
                                aria-label={disconnect}
                                size="icon"
                                variant="ghost"
                                className="h-11 w-11 rounded-full text-zinc-500 hover:bg-near-red/10 hover:text-near-red focus-visible:ring-near-red"
                                onClick={() => void signOut()}
                            >
                                <LogOut />
                            </Button>
                        </div>
                    ) : (
                        <Button className="rounded-full" disabled={!isReady} onClick={() => void connect()}>{copy.nav.connect}</Button>
                    )}
                </div>

                <button
                    type="button"
                    aria-label={isMenuOpen ? (tr ? 'Menüyü kapat' : 'Close menu') : (tr ? 'Menüyü aç' : 'Open menu')}
                    aria-expanded={isMenuOpen}
                    className="flex h-11 w-11 items-center justify-center rounded-md text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-near-green md:hidden"
                    onClick={() => setIsMenuOpen((open) => !open)}
                >
                    {isMenuOpen ? <X /> : <Menu />}
                </button>
            </div>

            {isMenuOpen && (
                <div className="absolute left-0 top-full flex w-full flex-col gap-4 border-b border-white/10 bg-black p-4 shadow-xl md:hidden">
                    {appLinks.map((link) => (
                        <Link
                            key={link.href}
                            href={link.href}
                            onClick={() => setIsMenuOpen(false)}
                            className={pathname === link.href ? 'min-h-11 py-2 text-lg font-bold text-white' : 'min-h-11 py-2 text-lg font-medium text-zinc-400'}
                        >
                            {tr ? link.tr : link.label}
                        </Link>
                    ))}
                    <div className="h-px bg-white/10" />
                    <div className="flex min-h-11 items-center gap-4 text-sm">
                        <Link href="/terms" onClick={() => setIsMenuOpen(false)} className="text-zinc-500 hover:text-zinc-300">{tr ? 'Koşullar (EN)' : 'Terms'}</Link>
                        <Link href="/privacy" onClick={() => setIsMenuOpen(false)} className="text-zinc-500 hover:text-zinc-300">{tr ? 'Gizlilik (EN)' : 'Privacy'}</Link>
                    </div>
                    <div className="h-px bg-white/10" />
                    {accountId ? (
                        <div className="flex min-h-11 flex-wrap items-center justify-between gap-4">
                            <span className="truncate font-mono text-xs text-zinc-400">{accountId}</span>
                            {FEATURE_FLAGS.publicTestnetVideoV1 && (
                                <button type="button" disabled={!isReady} onClick={() => void connect()}
                                    className="min-h-11 rounded-md text-near-green focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-near-green disabled:opacity-50">{changeAccount}</button>
                            )}
                            <button type="button" onClick={() => void signOut()} className="min-h-11 rounded-md font-medium text-near-red focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-near-red">{disconnect}</button>
                        </div>
                    ) : (
                        <button type="button" disabled={!isReady} onClick={() => void connect()} className="min-h-11 rounded-md text-left font-bold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-near-green disabled:opacity-50">{copy.nav.connect}</button>
                    )}
                </div>
            )}
        </nav>
    );
}
