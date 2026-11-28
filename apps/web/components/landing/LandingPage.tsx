import type { CSSProperties } from 'react';
import Link from 'next/link';
import { ArrowRight, Globe } from 'lucide-react';
import { BrandWordmark } from '@/components/BrandWordmark';
import { Button } from '@/components/ui/button';
import { LAUNCH_STAGE, type LaunchStage } from '@/lib/constants';
import { cn } from '@/lib/utils';
import {
    creatorApplyHref,
    faqHref,
    getLandingCopy,
    getLandingCtas,
    heroProgrammeLink,
    landingHomeHref,
    type LandingCopy,
    type LandingCtas,
    type LandingLocale,
} from './landing-copy';
import { OPENING_PROGRAMME, openingProgrammeMode, type OpeningProgrammeEntry, type OpeningWorkType } from './opening-programme';

type Props = {
    locale: LandingLocale;
    /** Copy layer to render; defaults to the configured stage. */
    stage?: LaunchStage;
    /** The opening programme to render; defaults to the configured list (empty hides the section). */
    programme?: readonly OpeningProgrammeEntry[];
    /** Class that sets `--font-landing-display` (the page's `next/font` variable); headings fall back to a system serif without it. */
    displayFontClassName?: string;
};

/*
 * Visual direction (2026-11-28): the house is black and off-white, colour lives only on the screens.
 * Interface elements use `black`, `sheet` and `ink`; the three hero frames are the only coloured
 * surfaces. Headings are set in the display serif, everything else in the app's sans.
 */

const eyebrowClass = 'text-xs font-medium uppercase tracking-[0.18em]';
const headingClass = 'font-display font-normal leading-[1.04] tracking-[-0.02em] text-balance';
const footerLinkClass = 'inline-flex min-h-11 items-center underline-offset-4 hover:text-sheet hover:underline';

/** The work types the three hero screens stand for, top to bottom; the styles are in globals.css (`.screen-*`). */
const HERO_SCREENS: readonly Extract<OpeningWorkType, 'film' | 'documentary' | 'concert'>[] = ['film', 'documentary', 'concert'];

function ActionButtons({ ctas }: { ctas: LandingCtas }) {
    return (
        <div className="flex flex-col gap-3 sm:flex-row">
            <Button asChild size="lg" className="w-full bg-white px-7 py-5 text-base font-semibold text-black hover:bg-sheet sm:py-6 sm:w-auto">
                <Link href={ctas.primary.href}>{ctas.primary.label}<ArrowRight aria-hidden="true" /></Link>
            </Button>
            <Button asChild size="lg" variant="outline" className="w-full border-white/25 bg-transparent px-7 py-5 text-base font-semibold text-sheet hover:border-white/60 hover:bg-white/5 hover:text-sheet sm:py-6 sm:w-auto">
                <Link href={ctas.secondary.href}>{ctas.secondary.label}</Link>
            </Button>
        </div>
    );
}

function LanguageSwitcher({ locale }: { locale: LandingLocale }) {
    const target = locale === 'tr' ? 'en' : 'tr';
    return (
        <Link
            href={target === 'tr' ? '/tr' : '/'}
            hrefLang={target}
            aria-label={locale === 'tr' ? 'Switch to English' : 'Türkçeye geç'}
            className="group fixed bottom-4 right-4 z-50 flex min-h-11 items-center gap-2 rounded-md border border-white/15 bg-black/85 px-3 py-2 backdrop-blur-sm transition-colors hover:border-white/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-near-green sm:bottom-6 sm:right-6"
        >
            <Globe aria-hidden="true" className="h-4 w-4 text-zinc-500 transition-colors group-hover:text-sheet" />
            <span className="text-xs font-semibold text-sheet">{locale.toUpperCase()}</span>
            <span className="text-xs text-zinc-400">→ {target.toUpperCase()}</span>
        </Link>
    );
}

/**
 * The three screens of the hero: one 2.39:1 frame per kind of work, labelled with the copy's own work
 * types. Decorative, so hidden from assistive technology (the heading already names the three kinds).
 * Stacked on a phone and beside the hero text on a desktop; in between they sit in one row.
 *
 * This block is the bounded slot for the promo video: once a video exists, a single player frame of the
 * same width replaces the three frames here, and nothing outside this component has to move.
 */
function HeroScreens({ workTypes, className }: { workTypes: LandingCopy['openingProgramme']['workTypes']; className?: string }) {
    return (
        <div aria-hidden="true" className={cn('grid gap-3 sm:grid-cols-3 lg:grid-cols-1', className)}>
            {HERO_SCREENS.map((kind, index) => (
                <div key={kind} className={`screen screen-${kind}`} style={{ '--screen-index': index } as CSSProperties}>
                    <span className={cn(eyebrowClass, 'absolute bottom-3 left-4 text-white/90 sm:bottom-4 sm:left-5')}>{workTypes[kind]}</span>
                </div>
            ))}
        </div>
    );
}

function OpeningProgramme({ copy, entries, locale }: { copy: LandingCopy['openingProgramme']; entries: readonly OpeningProgrammeEntry[]; locale: LandingLocale }) {
    const mode = openingProgrammeMode(entries);
    if (mode === 'hidden') return null;
    const intro = mode === 'programme' ? copy.programme : copy.artists;
    return (
        <section id="opening-programme" className="border-t border-white/10 bg-black">
            <div className="container mx-auto px-4 py-20 lg:py-28">
                <div className="mb-12 max-w-3xl">
                    <p className={cn(eyebrowClass, 'mb-5 text-zinc-400')}>{copy.eyebrow}</p>
                    <h2 className={cn(headingClass, 'mb-5 text-4xl md:text-6xl')}>{intro.title}</h2>
                    <p className="text-lg leading-relaxed text-zinc-400 md:text-xl">{intro.description}</p>
                </div>
                <div className="grid gap-x-8 sm:grid-cols-2 lg:grid-cols-4">
                    {entries.map((entry) => {
                        const work = mode === 'programme' ? entry.work : undefined;
                        return (
                            <article key={`${entry.artist}-${work?.title ?? ''}`} className="border-t border-white/20 py-6">
                                {work && <p className={cn(eyebrowClass, 'mb-4 text-zinc-400')}>{copy.workTypes[work.type]}</p>}
                                <h3 className="font-display text-2xl leading-tight">{work?.title ?? entry.artist}</h3>
                                {work && <p className="mt-2 text-sm text-zinc-300">{entry.artist}</p>}
                                {work?.note && <p className="mt-3 text-sm leading-relaxed text-zinc-400">{work.note[locale]}</p>}
                                {work?.href && (
                                    <Link href={work.href} className="mt-3 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-sheet underline-offset-4 hover:underline">
                                        {copy.screeningPage}<ArrowRight aria-hidden="true" className="h-4 w-4" />
                                    </Link>
                                )}
                            </article>
                        );
                    })}
                </div>
            </div>
        </section>
    );
}

/**
 * One audience's block, set like a programme sheet: the heading on the left, numbered lines between
 * hairlines on the right. `tone` picks the surface: `sheet` is the lit page, `house` the dark room.
 */
function Audience({ id, tone, title, lead, items, action }: {
    id: string; tone: 'sheet' | 'house'; title: string; lead?: string; items: readonly string[]; action?: { label: string; href: string };
}) {
    const onSheet = tone === 'sheet';
    const rule = onSheet ? 'border-ink/20' : 'border-white/15';
    return (
        <section id={id} className={onSheet ? 'bg-sheet text-ink selection:bg-ink selection:text-sheet' : 'border-t border-white/10 bg-black text-sheet'}>
            <div className="container mx-auto grid gap-10 px-4 py-20 lg:grid-cols-12 lg:gap-10 lg:py-28">
                <h2 className={cn(headingClass, 'text-4xl md:text-6xl lg:sticky lg:top-28 lg:col-span-5 lg:self-start')}>{title}</h2>
                <div className="lg:col-span-7">
                    {lead && <p className="mb-10 font-display text-2xl leading-snug md:text-3xl">{lead}</p>}
                    <ol className={cn('border-t', rule)}>
                        {items.map((item, index) => (
                            <li key={item} className={cn('grid grid-cols-[2.5rem_1fr] items-baseline gap-2 border-b py-6 md:grid-cols-[4rem_1fr] md:py-7', rule)}>
                                <span aria-hidden="true" className={cn('font-display text-2xl tabular-nums md:text-3xl', onSheet ? 'text-ink/35' : 'text-white/35')}>{index + 1}</span>
                                <span className={cn('text-lg leading-relaxed md:text-xl', onSheet ? 'text-ink' : 'text-zinc-200')}>{item}</span>
                            </li>
                        ))}
                    </ol>
                    {action && (
                        <Button asChild size="lg" className="mt-10 w-full bg-white px-7 py-5 text-base font-semibold text-black hover:bg-sheet sm:py-6 sm:w-auto">
                            <Link href={action.href}>{action.label}<ArrowRight aria-hidden="true" /></Link>
                        </Button>
                    )}
                </div>
            </div>
        </section>
    );
}

export function LandingPage({ locale, stage = LAUNCH_STAGE, programme = OPENING_PROGRAMME, displayFontClassName }: Props) {
    const copy = getLandingCopy(locale, stage);
    const ctas = getLandingCtas(locale, stage);
    const heroLink = heroProgrammeLink(copy, openingProgrammeMode(programme));
    // The subtitle's first sentence is the offer itself ("One ticket, one work."); the rest follows more quietly.
    const [offer, ...terms] = copy.hero.subtitle.split(/(?<=\.)\s+/);

    return (
        <div lang={locale} dir="ltr" className={cn('min-h-screen bg-black text-sheet selection:bg-sheet selection:text-black', displayFontClassName)}>
            <LanguageSwitcher locale={locale} />
            <section className="container mx-auto grid items-center gap-12 px-4 pb-20 pt-12 lg:min-h-[calc(100svh-4rem)] lg:grid-cols-12 lg:gap-10 lg:py-16">
                <div className="lg:col-span-7">
                    <p className={cn(eyebrowClass, 'flex items-center gap-3 text-zinc-400')}>
                        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-sheet" />
                        {copy.hero.badge}
                    </p>
                    <h1 className={cn(headingClass, 'mt-7 text-[clamp(2.5rem,5.4vw,5.25rem)] leading-[1.02]')}>{copy.hero.title}</h1>
                    <p className="mt-7 max-w-xl text-lg leading-relaxed text-zinc-400 md:text-xl">
                        <span className="text-sheet">{offer}</span>{' '}{terms.join(' ')}
                    </p>
                    <div className="mt-9"><ActionButtons ctas={ctas} /></div>
                    {heroLink && (
                        <Link href={`#${heroLink.hash}`} className="mt-5 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-zinc-300 underline-offset-4 hover:text-sheet hover:underline">
                            {heroLink.label}<ArrowRight aria-hidden="true" className="h-4 w-4" />
                        </Link>
                    )}
                </div>
                <HeroScreens workTypes={copy.openingProgramme.workTypes} className="lg:col-span-5" />
            </section>

            <OpeningProgramme copy={copy.openingProgramme} entries={programme} locale={locale} />

            <Audience id="ticket" tone="sheet" title={copy.ticket.title} items={copy.ticket.items} />
            <Audience
                id="artists"
                tone="house"
                title={copy.artists.title}
                lead={copy.artists.lead}
                items={copy.artists.items}
                action={{ label: copy.ctas.apply, href: creatorApplyHref(locale) }}
            />

            <footer className="border-t border-white/10 bg-black">
                <div className="container mx-auto px-4">
                    <p className="flex flex-wrap items-center gap-x-6 gap-y-1 border-b border-white/10 py-5 text-sm text-zinc-400">
                        <span className={eyebrowClass}>{copy.rules.label}</span>
                        <Link href="/terms" className={footerLinkClass}>{copy.rules.terms}</Link>
                        {copy.rules.refund && <Link href="/refund-policy" className={footerLinkClass}>{copy.rules.refund}</Link>}
                        <Link href={faqHref(locale)} className={footerLinkClass}>{copy.rules.faq}</Link>
                    </p>
                    <div className="flex flex-col gap-8 py-14 md:flex-row md:items-end md:justify-between">
                        <div>
                            <Link href={landingHomeHref(locale)} className="inline-block text-5xl leading-none text-sheet md:text-7xl"><BrandWordmark /></Link>
                            <p className="mt-5 max-w-md text-sm leading-relaxed text-zinc-400">{copy.footer.description}</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm text-zinc-400">
                            <Link href="/privacy" className={footerLinkClass}>{copy.footer.privacy}</Link>
                            <Link href="/terms" className={footerLinkClass}>{copy.footer.terms}</Link>
                            {copy.footer.refund && <Link href="/refund-policy" className={footerLinkClass}>{copy.footer.refund}</Link>}
                            <Link href="/report" className={footerLinkClass}>{copy.footer.report}</Link>
                            <a href="mailto:contact@youtick.net" className={footerLinkClass}>{copy.footer.support}</a>
                        </div>
                    </div>
                </div>
            </footer>
        </div>
    );
}
