import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const navState = vi.hoisted(() => ({ turkish: false, v2: false, closed: false, pathname: '/' }));
vi.mock('@/hooks/useBrowserLanguages', () => ({ useBrowserLanguages: () => ({ turkish: navState.turkish }) }));
vi.mock('next/navigation', () => ({ usePathname: () => navState.pathname }));
vi.mock('@/lib/v2/config', async original => ({ ...await original<typeof import('@/lib/v2/config')>(), v2Config: () => navState.v2 ? { marketContractId: 'market.testnet' } : null }));
vi.mock('@/lib/constants', () => ({ NEAR_CONFIG: { marketContractId: 'market.testnet' }, LAUNCH_STAGE: 'prova', FEATURE_FLAGS: { get enableStream() { return !navState.closed; } } }));
import { RETIRED_COPY } from './public-copy-rules';
import { RuntimeClosed } from '@/components/RuntimeClosed';
import { Navbar } from '@/components/Navbar';
import { LegalFooter } from '@/components/legal/LegalFooter';

describe('Navbar', () => {
    afterEach(() => {
        navState.closed = navState.turkish = false; navState.v2 = false; navState.pathname = '/';
        vi.clearAllMocks();
    });

    it('offers working public actions while Discover is closed', () => {
        navState.closed = true;
        navState.pathname = '/discover';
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
            expect((screen + menu).replace(/<[^>]+>/g, ' ')).not.toMatch(RETIRED_COPY);
            expect(menu).not.toMatch(/Connect|href="\/(upload|discover)"/);
            expect(footer).toContain(`href="${prefix}/report"`);
        }
    });

    it.each(['/discover', '/tickets', '/tickets/buy', '/studio', '/invite'])('links to V2 tickets without a competing wallet login on %s', (pathname) => {
        navState.v2 = true;
        navState.pathname = pathname;
        const html = renderToStaticMarkup(React.createElement(Navbar));
        expect(html).toContain('href="/tickets"');
        expect(html).toContain('href="/discover"');
        expect(html).toContain('href="/studio"');
        expect(html).not.toMatch(/Connect|Disconnect|creator.testnet|href="\/upload"/);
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
    it.each([
        ['/privacy', 'en', '/notify', 'Notify me when it opens', '/#artists'],
        ['/faq', 'en', '/notify', 'Notify me when it opens', '/#viewers'],
        ['/tr/faq', 'tr', '/tr/notify', 'Açılıştan haberdar ol', '/tr#viewers'],
    ])('gives the public page %s the landing navigation in %s', (pathname, _locale, notify, label, section) => {
        navState.pathname = pathname;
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
        const html = renderToStaticMarkup(React.createElement(Navbar));
        const link = html.match(new RegExp(`<a hrefLang="${lang}" lang="${lang}"[^>]*>[\\s\\S]*?</a>`))?.[0];
        expect(link).toContain(`href="${target}"`);
        expect(link).toContain(label);
    });

    it('offers no language link on the English-only legal pages', () => {
        for (const pathname of ['/privacy', '/terms', '/refund-policy']) {
            navState.pathname = pathname;
            expect(renderToStaticMarkup(React.createElement(Navbar))).not.toContain('hrefLang=');
        }
    });

    it('leaves the legal strip to the landing footer on the landing pages only', () => {
        navState.pathname = '/';
        expect(renderToStaticMarkup(React.createElement(LegalFooter, { lang: 'en' }))).toBe('');
        navState.pathname = '/tr';
        expect(renderToStaticMarkup(React.createElement(LegalFooter, { lang: 'tr' }))).toBe('');
        navState.pathname = '/faq';
        expect(renderToStaticMarkup(React.createElement(LegalFooter, { lang: 'en' }))).toContain('href="/terms"');
    });
});
