import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const navState = vi.hoisted(() => ({ turkish: false, v2: false, closed: false, publicTestnetVideoV1: false, menuOpen: false, pathname: '/', accountId: 'creator.testnet' as string | null, connect: vi.fn(), signOut: vi.fn() }));
vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(), useState: () => [navState.menuOpen, vi.fn()] }));

vi.mock('@/hooks/useBrowserLanguages', () => ({ useBrowserLanguages: () => ({ turkish: navState.turkish }) }));
vi.mock('next/navigation', () => ({ usePathname: () => navState.pathname }));
vi.mock('@/lib/v2/config', async original => ({ ...await original<typeof import('@/lib/v2/config')>(), v2Config: () => navState.v2 ? { marketContractId: 'market.testnet' } : null }));
vi.mock('@/lib/constants', () => ({ NEAR_CONFIG: { marketContractId: 'market.testnet' }, LAUNCH_STAGE: 'prova', FEATURE_FLAGS: { get enablePaidMediaLivepeerV1() { return !navState.closed; }, get publicTestnetVideoV1() { return navState.publicTestnetVideoV1; } } }));
vi.mock('@/components/providers/WalletProvider', () => ({
    useWallet: () => ({
        accountId: navState.accountId,
        connect: navState.connect,
        isReady: true,
        signOut: navState.signOut,
    }),
}));

import { RuntimeClosed } from '@/components/RuntimeClosed';
import { Navbar } from '@/components/Navbar';
import { LegalFooter } from '@/components/legal/LegalFooter';

describe('Navbar', () => {
    afterEach(() => {
        navState.closed = navState.turkish = false; navState.v2 = false; navState.publicTestnetVideoV1 = false; navState.menuOpen = false; navState.pathname = '/'; navState.accountId = 'creator.testnet';
        vi.clearAllMocks();
    });

    it.each(['/discover', '/watch', '/upload', '/profile'])('offers working public actions while %s is closed', pathname => {
        navState.closed = true;
        navState.accountId = null;
        navState.pathname = pathname;
        for (const tr of [true, false]) {
            navState.turkish = tr;
            const prefix = tr ? '/tr' : '';
            const screen = renderToStaticMarkup(React.createElement(RuntimeClosed));
            const menu = renderToStaticMarkup(React.createElement(Navbar));
            const footer = renderToStaticMarkup(React.createElement(LegalFooter, { lang: 'en' }));
            expect(screen).toContain(`href="${prefix}/notify"`);
            expect(screen).toContain(`href="${prefix}/apply"`);
            expect(menu).toContain(`href="${prefix}/apply"`);
            expect(menu).toContain(`href="${prefix}/faq"`);
            expect(menu).not.toMatch(/Connect|href="\/(upload|discover)"/);
            expect(footer).toContain(`href="${prefix}/report"`);
        }
    });

    it.each(['/discover', '/tickets', '/tickets/buy', '/studio', '/invite'])('links to V2 tickets without a competing wallet login on %s', (pathname) => {
        navState.v2 = true;
        navState.pathname = pathname;
        for (const accountId of [null, 'creator.testnet']) {
            navState.accountId = accountId;
            const html = renderToStaticMarkup(React.createElement(Navbar));
            expect(html).toContain('href="/tickets"');
            expect(html).toContain('href="/discover"');
            expect(html).toContain('href="/studio"');
            expect(html).not.toMatch(/Connect|Disconnect|creator.testnet|href="\/upload"/);
        }
    });

    it('returns Turkish V2 visitors to the Turkish home and labels English legal destinations', () => {
        navState.pathname = '/studio';
        navState.turkish = navState.v2 = true;
        expect(renderToStaticMarkup(React.createElement(Navbar))).toContain('href="/tr"');
        const footer = renderToStaticMarkup(React.createElement(LegalFooter, { lang: 'en' }));
        expect(footer).toContain('href="/tr/report"');
        expect(footer).toContain('Gizlilik (EN)');
        expect(footer).not.toContain('Report content');
    });

    it('keeps the Turkish public menu localized with a connected wallet', () => {
        navState.pathname = '/tr/report';
        navState.menuOpen = navState.publicTestnetVideoV1 = true;
        const menu = renderToStaticMarkup(React.createElement(Navbar));
        for (const text of ['Hesap değiştir', 'Bağlantıyı kes', 'Menüyü kapat', 'href="/tr"', 'href="/report"', 'English']) {
            expect(menu).toContain(text);
        }
        expect(menu).not.toMatch(/Disconnect|Switch account|Close menu/);
    });

    it('keeps V2 navigation off the public site and out of the wallet flow', () => {
        navState.accountId = null;
        navState.v2 = true;
        expect(renderToStaticMarkup(React.createElement(Navbar))).not.toContain('href="/tickets"');
        navState.v2 = false;
        navState.pathname = '/discover';
        const html = renderToStaticMarkup(React.createElement(Navbar));
        expect(html).not.toContain('href="/tickets"');
        expect(html).toContain('Connect');
    });

    it.each([false, true])('separates account switch and disconnect with mobile menu=%s', mobile => {
        navState.publicTestnetVideoV1 = true;
        navState.menuOpen = mobile;
        const tree = Navbar();
        const buttons: Array<React.ReactElement<{ onClick?: () => void; 'aria-label'?: string; children?: React.ReactNode }>> = [];
        function visit(node: React.ReactNode) {
            React.Children.forEach(node, child => {
                if (!React.isValidElement<{ onClick?: () => void; 'aria-label'?: string; children?: React.ReactNode }>(child)) return;
                if (child.props.onClick) buttons.push(child);
                visit(child.props.children);
            });
        }
        visit(tree);
        const switches = buttons.filter(button => button.props['aria-label'] === 'Switch account' || button.props.children === 'Switch account');
        expect(switches).toHaveLength(mobile ? 2 : 1);
        switches.forEach(button => button.props.onClick!());
        expect(navState.connect).toHaveBeenCalledTimes(switches.length);
        expect(navState.signOut).not.toHaveBeenCalled();
        const html = renderToStaticMarkup(React.createElement(Navbar));
        expect(html).toContain('Switch account');
        expect(html).toContain('aria-label="Disconnect"');
    });

    it('shows app links and the connected account on the landing page', () => {
        const html = renderToStaticMarkup(React.createElement(Navbar));

        expect(html).toContain('href="/discover"');
        expect(html).toContain('href="/profile"');
        expect(html).toContain('creator.testnet');
    });

    it.each([
        ['/privacy', 'en', '/notify', 'Notify me when it opens', '/#artists'],
        ['/faq', 'en', '/notify', 'Notify me when it opens', '/#viewers'],
        ['/tr/faq', 'tr', '/tr/notify', 'Açılıştan haberdar ol', '/tr#viewers'],
    ])('gives the public page %s the landing navigation in %s', (pathname, _locale, notify, label, section) => {
        navState.pathname = pathname;
        navState.accountId = null;
        const html = renderToStaticMarkup(React.createElement(Navbar));
        expect(html).toContain(`href="${notify}"`);
        expect(html).toContain(label);
        expect(html).toContain(`href="${section}"`);
        expect(html).not.toContain('href="/discover"');
        expect(html).not.toContain('href="/upload"');
        expect(html).not.toMatch(/invited creators|davetli/i);
    });

    it.each([
        ['/', '/tr', 'tr', 'Türkçe'],
        ['/tr', '/', 'en', 'English'],
        ['/apply', '/tr/apply', 'tr', 'Türkçe'],
        ['/tr/notify', '/notify', 'en', 'English'],
        ['/faq', '/tr/faq', 'tr', 'Türkçe'],
        ['/report', '/tr/report', 'tr', 'Türkçe'],
        ['/tr/report', '/report', 'en', 'English'],
    ])('links %s to the same page in the other language', (pathname, target, lang, label) => {
        navState.pathname = pathname;
        navState.accountId = null;
        const html = renderToStaticMarkup(React.createElement(Navbar));
        const link = html.match(new RegExp(`<a hrefLang="${lang}" lang="${lang}"[^>]*>[\\s\\S]*?</a>`))?.[0];
        expect(link).toContain(`href="${target}"`);
        expect(link).toContain(label);
        // The short label shown on phones is part of the accessible name (WCAG 2.5.3).
        expect(link).toContain(`<span class="sm:hidden">${lang.toUpperCase()}</span>`);
    });

    it('offers no language link on the English-only legal pages', () => {
        navState.accountId = null;
        for (const pathname of ['/privacy', '/terms', '/refund-policy']) {
            navState.pathname = pathname;
            expect(renderToStaticMarkup(React.createElement(Navbar))).not.toContain('hrefLang=');
        }
    });

    it.each([
        ['/', '/faq', '/#works', 'Menu'],
        ['/tr', '/tr/faq', '/tr#works', 'Menü'],
        ['/apply', '/faq', '/#works', 'Menu'],
        ['/tr/apply', '/tr/faq', '/tr#works', 'Menü'],
        ['/notify', '/faq', '/#works', 'Menu'],
        ['/tr/notify', '/tr/faq', '/tr#works', 'Menü'],
    ])('keeps the mobile menu available without a competing notice button on %s', (pathname, faq, works, label) => {
        navState.pathname = pathname;
        navState.accountId = null;
        const html = renderToStaticMarkup(React.createElement(Navbar));
        expect(html).toContain(`aria-label="${label}"`);
        expect(html).toMatch(/popoverTarget="public-menu"/i);
        const menu = html.split('id="public-menu"')[1];
        expect(menu).toContain(`href="${works}"`);
        expect(menu).toContain(`href="${faq}"`);
        expect(html).not.toMatch(/Açılıştan haberdar ol|Notify me when it opens/);
    });

    it('leaves the legal strip to the landing footer on the landing pages only', () => {
        navState.pathname = '/';
        expect(renderToStaticMarkup(React.createElement(LegalFooter, { lang: 'en' }))).toBe('');
        navState.pathname = '/tr';
        expect(renderToStaticMarkup(React.createElement(LegalFooter, { lang: 'tr' }))).toBe('');
        navState.pathname = '/faq';
        expect(renderToStaticMarkup(React.createElement(LegalFooter, { lang: 'en' }))).toContain('href="/terms"');
    });

    it('lines the legal strip up with the landing grid under the landing navigation only', () => {
        for (const pathname of ['/apply', '/tr/notify', '/faq', '/terms']) {
            navState.pathname = pathname;
            const footer = renderToStaticMarkup(React.createElement(LegalFooter, { lang: pathname.startsWith('/tr') ? 'tr' : 'en' }));
            expect(footer, pathname).toContain('max-w-[1280px] px-4 sm:px-8 lg:px-12');
            expect(footer, pathname).not.toContain('text-zinc-500');
        }
        navState.pathname = '/discover';
        expect(renderToStaticMarkup(React.createElement(LegalFooter, { lang: 'en' }))).toContain('container mx-auto px-4');
    });
});
