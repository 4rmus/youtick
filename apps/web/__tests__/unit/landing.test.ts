import { access, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { metadata } from '@/app/(site)/page';
import TurkishHome from '@/app/(tr)/tr/page';
import TurkishNotice from '@/app/(tr)/tr/notify/page';
import { LandingPage } from '@/components/landing/LandingPage';
import {
    faqHref,
    getLandingCopy,
    getLandingCtas,
    heroProgrammeLink,
    landingCopy,
    landingCopyLayers,
    landingNavSections,
    type LandingLocale,
} from '@/components/landing/landing-copy';
import { openingProgrammeMode, type OpeningProgrammeEntry } from '@/components/landing/opening-programme';
import { LAUNCH_STAGES, type LaunchStage } from '@/lib/constants';
import { isPublicRootRequest } from '@/lib/public-routes';
import { FORBIDDEN_IN_PUBLIC, FORBIDDEN_IN_TURKISH, RETIRED_COPY } from './public-copy-rules';

vi.mock('next/image', () => ({
    default: (props: { alt: string }) => React.createElement('img', { alt: props.alt }),
}));

const LOCALES: readonly LandingLocale[] = ['en', 'tr'];
const SECTIONS = ['how-it-works', 'works', 'viewers', 'artists'];

/** Type shape of the copy; arrays compare by element shape, not by length. */
function shape(value: unknown): unknown {
    if (Array.isArray(value)) return value.length ? [shape(value[0])] : [];
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, shape(child)]));
    }
    return typeof value;
}

/**
 * Rendered landing text plus its link targets: tags and class attributes are removed so utility
 * classes (`text-near-green`) and markup are not read as copy.
 */
function renderLandingText(locale: LandingLocale, stage: LaunchStage, programme: readonly OpeningProgrammeEntry[] = []): string {
    const html = renderToStaticMarkup(React.createElement(LandingPage, { locale, stage, programme }));
    const hrefs = Array.from(html.matchAll(/ href="[^"]*"/g), (match) => match[0].trim());
    return `${html.replace(/ class="[^"]*"/g, '').replace(/<[^>]+>/g, ' ')}\n${hrefs.join(' ')}`;
}

/** Every string value in the copy (keys such as `items` are not copy). */
function copyText(value: unknown): string[] {
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.flatMap(copyText);
    if (value && typeof value === 'object') return Object.values(value).flatMap(copyText);
    return [];
}

/** Everything a stage can publish: the copy values and the rendered page. */
function publicOutput(locale: LandingLocale, stage: LaunchStage = 'prova'): string {
    return `${copyText(getLandingCopy(locale, stage)).join('\n')}\n${renderLandingText(locale, stage)}`;
}

// Two-audience landing (owner, 2026-10-20; retold 2026-11-28): the page speaks to the viewer who comes back
// to the root page and to the artist who checks the site before applying, in decisions rather than
// mechanism. Ticket rights beyond the cancellation window, the refund rules, the networks behind playback
// and the worked revenue example are not landing copy.
const NOT_ON_THE_LANDING: readonly RegExp[] = [
    /Livepeer|Cloudflare Stream/, /\bNEAR\b/, /\$\d/, /statutory/, /licence/, /personal right/,
    /screen recording/i, /ekran kaydı/i, /refunds? (?:cover|go back)/i, /resold/, /devredilemez.*kopyalama/,
    /own screening page/i, /kendi gösterim sayfası/i, /reads every application/i, /başvuruyu bir kişi okur/i,
];

const ARTISTS: readonly OpeningProgrammeEntry[] = [{ artist: 'Example Artist' }];
const PROGRAMME: readonly OpeningProgrammeEntry[] = [
    { artist: 'Example Artist', work: { title: 'Example Concert', type: 'concert', note: { en: 'A live set.', tr: 'Canlı bir set.' }, href: '/s/example' } },
];

describe('bilingual landing', () => {
    it('keeps English and Turkish copy in the same typed shape; the refund link only in English', () => {
        const strip = (copy: (typeof landingCopy)['en']) => {
            const { footer: { refund, ...footer }, ...rest } = copy;
            return { refund, rest: { ...rest, footer } };
        };
        const english = strip(landingCopy.en);
        const turkish = strip(landingCopy.tr);
        expect(shape(turkish.rest)).toEqual(shape(english.rest));
        expect(english.refund).toBe('Refund policy');
        expect(turkish.refund).toBeNull();
    });

    it('announces the February 2027 opening with a viewer and an artist path', () => {
        expect(getLandingCopy('en').hero.badge).toBe('Opening February 2027');
        expect(getLandingCopy('tr').hero.badge).toBe('Şubat 2027’de açılıyor');
        expect(getLandingCtas('en')).toEqual({
            primary: { label: 'Notify me when it opens', href: '/notify' },
            secondary: { label: 'Apply as an artist', href: '/apply' },
        });
        expect(getLandingCtas('tr')).toEqual({
            primary: { label: 'Açılıştan haberdar ol', href: '/tr/notify' },
            secondary: { label: 'Sanatçı olarak başvur', href: '/tr/apply' },
        });
        for (const locale of LOCALES) {
            const html = renderToStaticMarkup(React.createElement(LandingPage, { locale, stage: 'prova', programme: [] }));
            const ids = Array.from(html.matchAll(/ id="([^"]+)"/g), (match) => match[1]);
            expect(ids).toEqual(SECTIONS);
            // Both readers get their button in the hero and again at the end of their own section.
            expect(html.split(`href="${locale === 'tr' ? '/tr/notify' : '/notify'}"`)).toHaveLength(3);
            expect(html.split(`href="${locale === 'tr' ? '/tr/apply' : '/apply'}"`)).toHaveLength(3);
            expect(html).toContain(`href="${faqHref(locale)}"`);
            expect(html).toContain('href="/terms"');
            expect(html).not.toContain('roi-calculator');
            expect(html).not.toContain('github.com');
        }
        expect(renderToStaticMarkup(React.createElement(LandingPage, { locale: 'en', stage: 'prova', programme: [] }))).toContain('href="/refund-policy"');
        expect(renderToStaticMarkup(React.createElement(LandingPage, { locale: 'tr', stage: 'prova', programme: [] }))).not.toContain('refund-policy');
    });

    it('keeps a single headline, three kinds of work and four facts per audience', () => {
        for (const locale of LOCALES) {
            const copy = getLandingCopy(locale);
            expect(copy.hero.title.match(/[.!?]/g)).toHaveLength(1);
            expect(copy.hero.lead).toContain(locale === 'tr' ? 'Her eser için tek bilet. Abonelik yok.' : 'One ticket per title. No subscription.');
            expect(copy.viewers.lead).toContain(locale === 'tr' ? 'istediğin kadar' : 'as often as you like');
            expect(copy.artists.title).toContain(locale === 'tr' ? 'Nereden izleyebiliriz?' : 'Where can we watch it?');
            expect(copy.works.items.map((item) => item.kind)).toEqual(['film', 'documentary', 'concert']);
            expect(copy.viewers.facts).toHaveLength(4);
            expect(copy.artists.facts).toHaveLength(4);
            expect(copy.nav.sections.map((section) => section.hash)).toEqual(SECTIONS);
            const prose = [
                copy.hero.title, copy.hero.lead, copy.steps.title, ...copy.steps.items.flatMap((step) => [step.title, step.text]),
                copy.works.title, copy.works.lead, ...copy.works.items.map((item) => item.text),
                copy.viewers.title, copy.viewers.lead, ...copy.viewers.facts.map((fact) => fact.text),
                copy.artists.title, copy.artists.lead, ...copy.artists.facts.map((fact) => fact.text),
            ];
            const proseWords = prose.join(' ').split(/\s+/).length;
            expect(proseWords, `${locale}: ${proseWords} prose words`).toBeLessThan(380);
            const words = copyText(copy).join(' ').split(/\s+/).length;
            expect(words, `${locale}: ${words} words`).toBeLessThan(600);
            for (const sentence of prose.flatMap((text) => text.split(/(?<=[.?;])\s+/))) {
                expect(sentence.split(/\s+/).length, sentence).toBeLessThanOrEqual(18);
            }
            // Owner, 2026-11-29: the first screen sells the works, not link sharing ("every app has that"),
            // and the page carries no template or placeholder wording.
            const firstScreens = [copy.hero.title, copy.hero.lead, copy.works.title, copy.works.lead, ...copy.works.items.map((item) => item.text)].join(' ');
            expect(firstScreens).not.toMatch(/\blink|bağlant/i);
            expect(copyText(copy).join(' ')).not.toMatch(/template|şablon|placeholder|Your film’s title|Filminin adı/i);
        }
        // The English artist section carries the fee; the interim Turkish section carries no payment line at all.
        expect(getLandingCopy('en').artists.facts.map((fact) => fact.title)).toContain('Your share');
        expect(getLandingCopy('tr').artists.facts.map((fact) => fact.text).join(' ')).not.toMatch(/%|pay|ücret/);
    });

    it.each(LOCALES)('renders the %s headline, film button and three ordered steps without loading either film', (locale) => {
        const copy = getLandingCopy(locale);
        const html = renderToStaticMarkup(React.createElement(LandingPage, { locale, programme: [] }));
        expect(html.match(/<h1\b[^>]*>[\s\S]*?<\/h1>/)?.[0]).toContain(renderToStaticMarkup(copy.hero.title));
        const button = html.match(/<button\b[^>]*aria-haspopup="dialog"[^>]*>[\s\S]*?<\/button>/)?.[0];
        expect(button).toContain(renderToStaticMarkup(copy.hero.promo.watch));
        expect(html).not.toMatch(/showtime-(?:tr|en)\.(?:mp4|vtt)/);

        const section = html.match(/<section\b[^>]*id="how-it-works"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? '';
        expect(section).toContain(renderToStaticMarkup(copy.steps.title));
        const list = section.match(/<ol\b[^>]*>([\s\S]*?)<\/ol>/)?.[1] ?? '';
        const items = Array.from(list.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g), (match) => match[1]);
        expect(copy.steps.items).toHaveLength(3);
        expect(items).toHaveLength(3);
        copy.steps.items.forEach((step, index) => {
            expect(items[index]).toContain(renderToStaticMarkup(step.title));
            expect(items[index]).toContain(renderToStaticMarkup(step.text));
        });
    });

    it.each(LOCALES)('ships a public %s film within the Workers asset limit and matching WebVTT captions', async (locale) => {
        const base = `/brand/landing/showtime-${locale}`;
        const [film, captions] = await Promise.all([stat(`public${base}.mp4`), readFile(`public${base}.vtt`, 'utf8')]);
        expect(film.isFile()).toBe(true);
        expect(film.size).toBeGreaterThan(0);
        expect(film.size).toBeLessThan(25 * 1024 * 1024);
        const [header, ...cues] = captions.trimEnd().split(/\r?\n\r?\n/);
        expect(header).toBe('WEBVTT');
        expect(cues[0]).toContain(locale === 'tr' ? 'Fragmanını belki de üç kez izledin.' : 'You’ve watched the trailer three times.');
        for (const cue of cues) expect(cue).toMatch(/^[0-5]\d:[0-5]\d\.\d{3} --> [0-5]\d:[0-5]\d\.\d{3}\r?\n\S/);
        for (const path of [`${base}.mp4`, `${base}.vtt`]) {
            expect(isPublicRootRequest(path, 'GET')).toBe(true);
            expect(isPublicRootRequest(path, 'HEAD')).toBe(true);
        }
    });

    it('illustrates with licensed stock photos and a muted background video that plays only from script', async () => {
        for (const locale of LOCALES) {
            const copy = getLandingCopy(locale);
            const html = renderToStaticMarkup(React.createElement(LandingPage, { locale, stage: 'prova', programme: [] }));
            // One described photo per kind of work and one per reader; the alt text is landing copy and obeys its rules.
            const alts = Array.from(html.matchAll(/<img alt="([^"]*)"/g), (match) => match[1].replace(/&#x27;|&#39;/g, '’'));
            expect(alts).toEqual([...copy.works.items.map((item) => item.alt), copy.viewers.alt, copy.artists.alt]);
            // The video is decorative and has no source in the server HTML: it never plays without script,
            // and the script leaves it on its poster under reduced motion or Save-Data.
            const video = html.match(/<video[^>]*>[\s\S]*?<\/video>/)?.[0] ?? '';
            expect(video).toContain('aria-hidden="true"');
            expect(video).toContain('playsInline');
            expect(video).not.toContain('loop');
            expect(video).not.toContain('<source');
            expect(video).not.toMatch(/autoplay/i);
        }
        const [video, sources] = await Promise.all([stat('public/brand/landing/hero.mp4'), readFile('components/landing/media/SOURCES.md', 'utf8')]);
        expect(video.size).toBeLessThan(4 * 1024 * 1024);
        expect(sources).toContain('https://www.pexels.com/license/');
        for (const file of ['hero.mp4', 'hero-poster.jpg', 'film.jpg', 'documentary.jpg', 'concert.jpg', 'home.jpg', 'artist.jpg']) expect(sources).toContain(file);
        // The root-host gate already serves the brand folder, so the video plays on youtick.net without a gate change.
        expect(isPublicRootRequest('/brand/landing/hero.mp4', 'GET')).toBe(true);
    });

    it('publishes no rehearsal, provider, crypto or never-used wording at any stage', () => {
        for (const locale of LOCALES) {
            for (const stage of LAUNCH_STAGES) {
                const output = `${publicOutput(locale, stage)}\n${renderLandingText(locale, stage, PROGRAMME)}`;
                for (const pattern of FORBIDDEN_IN_PUBLIC) expect(output, `${locale}/${stage}: ${pattern}`).not.toMatch(pattern);
                expect(output).not.toMatch(RETIRED_COPY);
                for (const pattern of NOT_ON_THE_LANDING) expect(output, `${locale}/${stage}: ${pattern}`).not.toMatch(pattern);
            }
        }
    });

    it('keeps the interim Turkish page free of payment, price, refund, card and chain wording', () => {
        const output = `${publicOutput('tr')}\n${renderLandingText('tr', 'prova', PROGRAMME)}`;
        for (const pattern of FORBIDDEN_IN_TURKISH) expect(output, String(pattern)).not.toMatch(pattern);
        expect('İade politikası').toMatch(FORBIDDEN_IN_TURKISH.find((pattern) => pattern.source === '[iİ]ade')!);
    });

    it('states the card payment and the fee on the English page only', () => {
        const english = renderLandingText('en', 'prova');
        expect(english).toContain('Pay by credit or debit card on the work’s screening page.');
        expect(english).toContain('a 5% youtick fee on the pre-VAT price');
        expect(english).toContain('Your share is paid monthly.');
        expect(english).toContain('cancel within 14 days of purchase if playback hasn’t started');
        expect(english).toContain('ticket code to request a refund');
        expect(english).not.toMatch(/pressed play|Technical problems are refunded/);
        expect(english).not.toMatch(/card payment provider/);
        expect(renderLandingText('tr', 'prova')).not.toMatch(/%|VAT|KDV/);
    });

    it('renders the opening programme only once entries exist, and follows its state in the links', () => {
        expect(openingProgrammeMode([])).toBe('hidden');
        expect(openingProgrammeMode(ARTISTS)).toBe('artists');
        expect(openingProgrammeMode(PROGRAMME)).toBe('programme');
        expect(renderLandingText('en', 'prova', [])).not.toContain('Opening programme');

        const artists = renderToStaticMarkup(React.createElement(LandingPage, { locale: 'en', stage: 'prova', programme: ARTISTS }));
        expect(artists).toContain('id="opening-programme"');
        expect(artists).toContain('Opening artists');
        expect(artists).toContain('Example Artist');
        expect(artists).toContain('See the opening artists');

        const programme = renderToStaticMarkup(React.createElement(LandingPage, { locale: 'tr', stage: 'prova', programme: PROGRAMME }));
        expect(programme).toContain('Açılış programı');
        expect(programme).toContain('Example Concert');
        expect(programme).toContain('Konser kaydı');
        expect(programme).toContain('Canlı bir set.');
        expect(programme).toContain('href="/s/example"');
        expect(programme).toContain('Açılış programına göz at');

        const en = getLandingCopy('en');
        expect(landingNavSections(en, 'hidden').map((section) => section.hash)).toEqual(SECTIONS);
        expect(landingNavSections(en, 'programme').map((section) => section.hash)).toEqual(['opening-programme', ...SECTIONS]);
        expect(landingNavSections(en, 'programme')[0]).toEqual({ hash: 'opening-programme', label: 'Opening programme' });
        expect(landingNavSections(en, 'artists')[0]).toEqual({ hash: 'opening-programme', label: 'Opening artists' });
        expect(heroProgrammeLink(en, 'hidden')).toBeNull();
        expect(heroProgrammeLink(en, 'programme')).toEqual({ label: 'See the opening programme', hash: 'opening-programme' });
    });

    it('keeps the launch-stage mechanism with empty stage overrides', () => {
        for (const locale of LOCALES) {
            const shared = getLandingCopy(locale, 'prova');
            expect(getLandingCopy(locale)).toBe(shared);
            expect(landingCopy[locale]).toBe(shared);
            expect(landingCopyLayers.gala[locale]).toEqual({});
            expect(landingCopyLayers.vizyon[locale]).toEqual({});
            expect(getLandingCopy(locale, 'gala')).toEqual(shared);
            expect(getLandingCopy(locale, 'vizyon')).toEqual(shared);
        }
    });

    it('offers Turkish visitors a localized notice page and language alternatives', async () => {
        expect(metadata.alternates?.languages).toMatchObject({ en: '/', tr: '/tr', 'x-default': '/' });
        expect(renderToStaticMarkup(React.createElement(TurkishHome))).toContain('href="/tr/notify"');
        expect(renderToStaticMarkup(React.createElement(TurkishNotice))).toContain('lang="tr"');
        await expect(access('public/hero-concert.webp', constants.F_OK)).resolves.toBeUndefined();
    });
});
