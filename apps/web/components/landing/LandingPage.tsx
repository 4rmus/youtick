import Image, { type StaticImageData } from 'next/image';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { BrandWordmark } from '@/components/BrandWordmark';
import { LAUNCH_STAGE, type LaunchStage } from '@/lib/constants';
import { cn } from '@/lib/utils';
import { HeroVideo } from './HeroVideo';
import {
    faqHref,
    getLandingCopy,
    getLandingCtas,
    heroProgrammeLink,
    landingHomeHref,
    type LandingCopy,
    type LandingCtas,
    type LandingFact,
    type LandingLocale,
    type LandingWorkKind,
} from './landing-copy';
import artistPhoto from './media/artist.jpg';
import concertPhoto from './media/concert.jpg';
import documentaryPhoto from './media/documentary.jpg';
import filmPhoto from './media/film.jpg';
import homePhoto from './media/home.jpg';
import { OPENING_PROGRAMME, openingProgrammeMode, type OpeningProgrammeEntry } from './opening-programme';

type Props = {
    locale: LandingLocale;
    /** Copy layer to render; defaults to the configured stage. */
    stage?: LaunchStage;
    /** The opening programme to render; defaults to the configured list (empty hides the section). */
    programme?: readonly OpeningProgrammeEntry[];
    /** Classes that set the landing font variables (`next/font`, loaded by the two landing pages only). */
    fontClassName?: string;
};

/*
 * Design (2026-11-29): a dark, photographic page. A muted stock concert loop fills the hero behind the one
 * sentence of what youtick is; three photo cards show the kinds of work; the viewer and artist sections each
 * sit beside a photo; one black footer closes the page. Photos and video are licensed stock that illustrate
 * (./media/SOURCES.md). Type is Instrument Sans (width axis); link blue marks the opening badge.
 */

const WORK_PHOTOS: Record<LandingWorkKind, StaticImageData> = { film: filmPhoto, documentary: documentaryPhoto, concert: concertPhoto };

const wrap = 'mx-auto w-full max-w-[1280px] px-4 sm:px-8 lg:px-12';
const display = 'font-semibold tracking-[-0.03em] [font-stretch:90%] text-balance';
const eyebrow = 'mb-4 text-sm font-medium uppercase tracking-[0.14em] text-zinc-400';
const focus = 'focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-white';
const button = cn('inline-flex min-h-13 items-center justify-center gap-2.5 rounded-full px-7 text-base font-semibold transition-colors', focus);
const primary = cn(button, 'bg-white text-black hover:bg-zinc-200');
const secondary = cn(button, 'border border-white/40 text-white hover:border-white hover:bg-white/10');
const footerLink = cn('inline-flex min-h-11 items-center text-[15px] text-zinc-300 hover:text-white', focus);

function Hero({ copy, ctas, programmeLink }: { copy: LandingCopy; ctas: LandingCtas; programmeLink: ReturnType<typeof heroProgrammeLink> }) {
    return (
        <section className="relative isolate flex min-h-[min(92svh,900px)] items-end overflow-hidden bg-black">
            <HeroVideo labels={copy.hero.video} />
            {/* Keeps the text readable over any frame of the video. */}
            <div aria-hidden="true" className="absolute inset-0 bg-[linear-gradient(180deg,rgba(0,0,0,0.35)_0%,rgba(0,0,0,0.15)_35%,rgba(0,0,0,0.85)_100%),linear-gradient(90deg,rgba(0,0,0,0.6)_0%,rgba(0,0,0,0)_70%)]" />
            <div className={cn(wrap, 'relative z-10 pb-16 pt-32 sm:pb-20 lg:pb-24')}>
                <p className="mb-6 inline-flex items-center gap-2.5 rounded-full border border-white/25 bg-black/30 px-4 py-2 text-sm text-zinc-100 backdrop-blur-sm">
                    <span aria-hidden="true" className="size-2 rounded-full bg-link" />
                    {copy.hero.badge}
                </p>
                <h1 className={cn(display, 'max-w-[18ch] text-[clamp(2.4rem,5.6vw,5rem)] leading-[1.02] text-white')}>{copy.hero.title}</h1>
                <p className="mt-6 max-w-[36em] text-lg leading-relaxed text-zinc-200 sm:text-xl">{copy.hero.lead}</p>
                <div className="mt-9 grid gap-5 sm:grid-cols-[repeat(2,max-content)] sm:gap-x-4">
                    <div className="grid content-start gap-2 sm:justify-items-start">
                        <Link href={ctas.primary.href} className={primary}>{ctas.primary.label}<ArrowRight aria-hidden="true" className="size-4" /></Link>
                        <p className="text-sm leading-snug text-zinc-300 sm:max-w-[16rem]">{copy.hero.hints.notify}</p>
                    </div>
                    <div className="grid content-start gap-2 sm:justify-items-start">
                        <Link href={ctas.secondary.href} className={secondary}>{ctas.secondary.label}</Link>
                        <p className="text-sm leading-snug text-zinc-300 sm:max-w-[16rem]">{copy.hero.hints.apply}</p>
                    </div>
                </div>
                {programmeLink && (
                    <Link href={`#${programmeLink.hash}`} className={cn('mt-6 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-white underline-offset-4 hover:underline', focus)}>
                        {programmeLink.label}<ArrowRight aria-hidden="true" className="size-4" />
                    </Link>
                )}
            </div>
        </section>
    );
}

function Works({ copy }: { copy: LandingCopy['works'] }) {
    return (
        <section id="works" className="bg-[#0b0b0c]">
            <div className={cn(wrap, 'py-20 lg:py-28')}>
                <div className="mb-12 max-w-3xl lg:mb-14">
                    <p className={eyebrow}>{copy.eyebrow}</p>
                    <h2 className={cn(display, 'text-[clamp(2rem,3.6vw,3.25rem)] leading-[1.04] text-white')}>{copy.title}</h2>
                    <p className="mt-5 text-lg leading-relaxed text-zinc-300">{copy.lead}</p>
                </div>
                <ul className="grid gap-x-5 gap-y-10 md:grid-cols-3">
                    {copy.items.map((item) => (
                        <li key={item.kind}>
                            <div className="overflow-hidden rounded-2xl bg-zinc-900">
                                <Image
                                    src={WORK_PHOTOS[item.kind]}
                                    alt={item.alt}
                                    sizes="(min-width: 768px) 33vw, 100vw"
                                    className="aspect-[4/3] w-full object-cover md:aspect-[4/5]"
                                />
                            </div>
                            <h3 className="mt-5 text-2xl font-semibold tracking-[-0.02em] text-white">{item.title}</h3>
                            <p className="mt-2 text-[15.5px] leading-relaxed text-zinc-300">{item.text}</p>
                        </li>
                    ))}
                </ul>
            </div>
        </section>
    );
}

function OpeningProgramme({ copy, entries, locale }: { copy: LandingCopy['openingProgramme']; entries: readonly OpeningProgrammeEntry[]; locale: LandingLocale }) {
    const mode = openingProgrammeMode(entries);
    if (mode === 'hidden') return null;
    const intro = mode === 'programme' ? copy.programme : copy.artists;
    return (
        <section id="opening-programme" className="border-t border-white/10 bg-[#0b0b0c]">
            <div className={cn(wrap, 'py-20 lg:py-28')}>
                <div className="mb-12 max-w-3xl">
                    <p className={eyebrow}>{copy.eyebrow}</p>
                    <h2 className={cn(display, 'mb-5 text-[clamp(2rem,3.6vw,3.25rem)] leading-[1.04] text-white')}>{intro.title}</h2>
                    <p className="text-lg leading-relaxed text-zinc-300">{intro.description}</p>
                </div>
                <div className="grid gap-x-8 sm:grid-cols-2 lg:grid-cols-4">
                    {entries.map((entry) => {
                        const work = mode === 'programme' ? entry.work : undefined;
                        return (
                            <article key={`${entry.artist}-${work?.title ?? ''}`} className="border-t border-white/20 py-6">
                                {work && <p className="mb-3 text-xs font-medium uppercase tracking-[0.14em] text-zinc-400">{copy.workTypes[work.type]}</p>}
                                <h3 className="text-xl font-semibold leading-tight tracking-[-0.02em] text-white">{work?.title ?? entry.artist}</h3>
                                {work && <p className="mt-1.5 text-[15px] text-zinc-300">{entry.artist}</p>}
                                {work?.note && <p className="mt-3 text-[15px] leading-relaxed text-zinc-300">{work.note[locale]}</p>}
                                {work?.href && (
                                    <Link href={work.href} className={cn('mt-3 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-white underline-offset-4 hover:underline', focus)}>
                                        {copy.screeningPage}<ArrowRight aria-hidden="true" className="size-4" />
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

type AudienceBlock = { eyebrow: string; title: string; lead: string; facts: readonly LandingFact[]; note: string; alt: string };

function Facts({ facts }: { facts: readonly LandingFact[] }) {
    return (
        <dl className="grid gap-x-8 gap-y-7 sm:grid-cols-2">
            {facts.map((fact) => (
                <div key={fact.title} className="border-t border-white/15 pt-4">
                    <dt className="mb-1.5 text-base font-semibold text-white">{fact.title}</dt>
                    <dd className="text-[15.5px] leading-relaxed text-zinc-300">{fact.text}</dd>
                </div>
            ))}
        </dl>
    );
}

function Action({ action, note }: { action: { label: string; href: string }; note: string }) {
    return (
        <div className="mt-10 flex flex-wrap items-center gap-x-5 gap-y-3.5">
            <Link href={action.href} className={cn(primary, 'w-full sm:w-auto')}>{action.label}<ArrowRight aria-hidden="true" className="size-4" /></Link>
            <p className="max-w-[30em] text-[14.5px] leading-snug text-zinc-400">{note}</p>
        </div>
    );
}

/** The viewer section: a photo beside the heading, four short answers and the notice button. */
function ViewerSection({ block, action }: { block: AudienceBlock; action: { label: string; href: string } }) {
    return (
        <section id="viewers" className="border-t border-white/10 bg-[#0b0b0c]">
            <div className={cn(wrap, 'grid items-center gap-10 py-20 lg:grid-cols-2 lg:gap-16 lg:py-28')}>
                <div className="overflow-hidden rounded-2xl bg-zinc-900">
                    <Image src={homePhoto} alt={block.alt} sizes="(min-width: 1024px) 50vw, 100vw" className="aspect-[4/3] w-full object-cover lg:aspect-[5/6]" />
                </div>
                <div>
                    <p className={eyebrow}>{block.eyebrow}</p>
                    <h2 className={cn(display, 'text-[clamp(1.9rem,3.2vw,2.9rem)] leading-[1.05] text-white')}>{block.title}</h2>
                    <p className="mb-10 mt-5 max-w-[34em] text-lg leading-relaxed text-zinc-300">{block.lead}</p>
                    <Facts facts={block.facts} />
                    <Action action={action} note={block.note} />
                </div>
            </div>
        </section>
    );
}

/** The artist section: a wide photo band carrying the heading, then the situation, four answers and the apply button. */
function ArtistSection({ block, action }: { block: AudienceBlock; action: { label: string; href: string } }) {
    return (
        <section id="artists" className="border-t border-white/10 bg-[#0b0b0c]">
            <div className={cn(wrap, 'py-20 lg:py-28')}>
                <div className="relative">
                    <div className="relative overflow-hidden rounded-2xl bg-zinc-900">
                        {/* Weighted left so the editor, not the monitor, holds the crop. */}
                        <Image src={artistPhoto} alt={block.alt} sizes="(min-width: 1280px) 1184px, 100vw" className="aspect-[4/3] w-full object-cover object-[22%_40%] sm:aspect-[16/9] lg:aspect-[21/9]" />
                        <div aria-hidden="true" className="absolute inset-0 hidden bg-[linear-gradient(180deg,rgba(0,0,0,0)_25%,rgba(0,0,0,0.85)_100%)] sm:block" />
                    </div>
                    <div className="mt-8 sm:absolute sm:inset-x-0 sm:bottom-0 sm:mt-0 sm:p-10 lg:p-12">
                        <p className={eyebrow}>{block.eyebrow}</p>
                        <h2 className={cn(display, 'max-w-[22ch] text-[clamp(1.9rem,3.2vw,2.9rem)] leading-[1.05] text-white')}>{block.title}</h2>
                    </div>
                </div>
                <div className="mt-10 grid gap-10 lg:mt-14 lg:grid-cols-12 lg:gap-16">
                    <div className="lg:col-span-5">
                        <p className="text-lg leading-relaxed text-zinc-300">{block.lead}</p>
                        <Action action={action} note={block.note} />
                    </div>
                    <div className="lg:col-span-7"><Facts facts={block.facts} /></div>
                </div>
            </div>
        </section>
    );
}

function LandingFooter({ copy, locale }: { copy: LandingCopy; locale: LandingLocale }) {
    const other = locale === 'tr' ? 'en' : 'tr';
    const links = [
        { href: faqHref(locale), label: copy.footer.faq },
        { href: '/terms', label: copy.footer.terms },
        ...(copy.footer.refund ? [{ href: '/refund-policy', label: copy.footer.refund }] : []),
        { href: '/privacy', label: copy.footer.privacy },
        { href: '/report', label: copy.footer.report },
    ];
    return (
        <footer className="border-t border-white/10 bg-black text-zinc-300">
            <div className={cn(wrap, 'pb-10 pt-16')}>
                <div className="grid gap-10 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
                    <div>
                        <Link href={landingHomeHref(locale)} className={cn('inline-flex min-h-11 items-center text-[26px] text-white', focus)}><BrandWordmark /></Link>
                        <p className="mt-3 max-w-[28em] text-[15px] leading-relaxed text-zinc-400">{copy.footer.description}</p>
                    </div>
                    <nav aria-label={locale === 'tr' ? 'Bilgi' : 'Information'} className="grid grid-cols-[repeat(2,max-content)] content-start gap-x-12 md:justify-end">
                        {links.map((link) => <Link key={link.href} href={link.href} className={footerLink}>{link.label}</Link>)}
                        <a href="mailto:contact@youtick.net" className={footerLink}>{copy.footer.support}</a>
                    </nav>
                </div>
                <div className="mt-12 flex flex-wrap items-center justify-between gap-4 border-t border-white/10 pt-6 text-sm">
                    <p className="inline-flex items-center gap-2.5 rounded-full border border-white/15 px-4 py-2 leading-none text-zinc-300">
                        <span aria-hidden="true" className="size-2 rounded-full bg-link" />{copy.hero.badge}
                    </p>
                    <Link href={landingHomeHref(other)} hrefLang={other} lang={other} className={footerLink}>{copy.nav.language.label}</Link>
                </div>
            </div>
        </footer>
    );
}

export function LandingPage({ locale, stage = LAUNCH_STAGE, programme = OPENING_PROGRAMME, fontClassName }: Props) {
    const copy = getLandingCopy(locale, stage);
    const ctas = getLandingCtas(locale, stage);
    const programmeLink = heroProgrammeLink(copy, openingProgrammeMode(programme));

    return (
        <div lang={locale} dir="ltr" className={cn(fontClassName, 'bg-[#0b0b0c] font-landing text-white antialiased selection:bg-white selection:text-black')}>
            <Hero copy={copy} ctas={ctas} programmeLink={programmeLink} />
            <Works copy={copy.works} />
            <OpeningProgramme copy={copy.openingProgramme} entries={programme} locale={locale} />
            <ViewerSection block={copy.viewers} action={ctas.primary} />
            <ArtistSection block={copy.artists} action={ctas.secondary} />
            <LandingFooter copy={copy} locale={locale} />
        </div>
    );
}
