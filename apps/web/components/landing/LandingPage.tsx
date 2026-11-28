import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { BrandWordmark } from '@/components/BrandWordmark';
import { LAUNCH_STAGE, type LaunchStage } from '@/lib/constants';
import { cn } from '@/lib/utils';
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
} from './landing-copy';
import { ScreeningTemplate, ShareScreen, UploadScreen, WatchScreen } from './landing-screens';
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
 * Design (2026-11-28): a light page that shows the product instead of a metaphor. The hero sets the
 * two-sentence story beside a labelled template of a screening page; "How it works" follows the link
 * through three templates of the real screens; two panels answer the viewer and the artist; one black
 * footer closes the page. Type is Instrument Sans (width axis) with Geist Mono for system data; the one
 * accent, link blue, marks the link and the template notes. Every animation sits behind
 * prefers-reduced-motion: no-preference and the page is complete without it.
 */

const wrap = 'mx-auto w-full max-w-[1280px] px-4 sm:px-8 lg:px-12';
const display = 'font-semibold tracking-[-0.03em] [font-stretch:90%] text-balance';
const eyebrow = 'mb-4 flex items-center gap-2.5 font-landing-mono text-[13px] before:size-2 before:rounded-[2px] before:bg-current';
const focus = 'focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-link';
const button = cn('inline-flex min-h-13 items-center justify-center gap-2.5 rounded-[11px] px-6 text-base font-semibold transition-colors', focus);
const primaryOnLight = cn(button, 'bg-ink text-white hover:bg-[#26262b]');
const secondaryOnLight = cn(button, 'border-[1.5px] border-ink text-ink hover:bg-ink hover:text-white');
const primaryOnDark = cn(button, 'bg-white text-ink hover:bg-zinc-200');
const footerLink = cn('inline-flex min-h-11 items-center text-[15px] text-zinc-300 hover:text-white', focus);

function Hero({ copy, ctas, programmeLink }: { copy: LandingCopy; ctas: LandingCtas; programmeLink: ReturnType<typeof heroProgrammeLink> }) {
    return (
        <section className="bg-white">
            <div className={cn(wrap, 'grid items-center gap-x-16 gap-y-14 pb-20 pt-10 sm:pt-16 lg:grid-cols-[minmax(0,11fr)_minmax(0,13fr)] lg:pb-28 lg:pt-20')}>
                <div>
                    <p className="mb-7 inline-flex items-center gap-2.5 rounded-full border border-hairline bg-white py-2 pl-3 pr-3.5 font-landing-mono text-[13px] leading-none text-ink-2">
                        <span aria-hidden="true" className="size-2 rounded-full bg-link" />
                        {copy.hero.badge}
                    </p>
                    <h1 className={cn(display, 'text-[clamp(2.25rem,3.6vw,3.3rem)] leading-[1.03] text-ink')}>{copy.hero.title}</h1>
                    <p className="mt-6 max-w-[34em] text-lg leading-relaxed text-ink-2 sm:text-xl">{copy.hero.lead}</p>
                    {/* Each button keeps its own one-line hint; on wider screens the hint wraps under its button. */}
                    <div className="mt-9 grid gap-5 sm:grid-cols-[repeat(2,max-content)] sm:gap-x-4">
                        <div className="grid content-start gap-2 sm:justify-items-start">
                            <Link href={ctas.primary.href} className={primaryOnLight}>{ctas.primary.label}<ArrowRight aria-hidden="true" className="size-4" /></Link>
                            <p className="text-sm leading-snug text-ink-3 sm:max-w-[15rem]">{copy.hero.hints.notify}</p>
                        </div>
                        <div className="grid content-start gap-2 sm:justify-items-start">
                            <Link href={ctas.secondary.href} className={secondaryOnLight}>{ctas.secondary.label}</Link>
                            <p className="text-sm leading-snug text-ink-3 sm:max-w-[15rem]">{copy.hero.hints.apply}</p>
                        </div>
                    </div>
                    {programmeLink && (
                        <Link href={`#${programmeLink.hash}`} className={cn('mt-6 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-ink underline-offset-4 hover:underline', focus)}>
                            {programmeLink.label}<ArrowRight aria-hidden="true" className="size-4" />
                        </Link>
                    )}
                </div>
                <ScreeningTemplate copy={copy.template} />
            </div>
        </section>
    );
}

function HowItWorks({ copy }: { copy: LandingCopy['how'] }) {
    const screens = [<UploadScreen key="upload" copy={copy.upload} />, <ShareScreen key="share" copy={copy.share} />, <WatchScreen key="watch" copy={copy.watch} />];
    return (
        <section id="how" className="scroll-mt-16 border-t border-hairline bg-white">
            <div className={cn(wrap, 'py-20 lg:py-28')}>
                <div className="mb-14 grid gap-5 lg:mb-16 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:items-end lg:gap-16">
                    <div>
                        <p className={cn(eyebrow, 'text-ink-3')}>{copy.eyebrow}</p>
                        <h2 className={cn(display, 'text-[clamp(1.9rem,3.2vw,2.9rem)] leading-[1.04] text-ink')}>{copy.title}</h2>
                    </div>
                    <p className="max-w-[32em] text-lg leading-relaxed text-ink-2">{copy.side}</p>
                </div>
                <ol className="lp-journey relative grid gap-11 pl-[34px] lg:grid-cols-3 lg:gap-7 lg:pl-0">
                    {copy.steps.map((step, index) => (
                        <li key={step.lead} className="relative flex min-w-0 flex-col">
                            <p className="lp-stop -ml-[34px] mb-7 flex h-8 items-center gap-3 lg:ml-0">
                                <span className={cn('relative z-10 rounded-full border px-3 py-2 font-landing-mono text-[12.5px] leading-none', step.who === 'viewer' ? 'border-ink bg-ink text-white' : 'border-hairline bg-white text-ink')}>
                                    {copy.labels[step.who]}
                                </span>
                            </p>
                            <div className="max-w-[520px] lg:h-[340px] lg:max-w-none">{screens[index]}</div>
                            <p className="mt-5 max-w-[24em] text-[17px] leading-normal text-ink-2"><b className="font-semibold text-ink">{step.lead}</b> {step.rest}</p>
                        </li>
                    ))}
                </ol>
            </div>
        </section>
    );
}

function OpeningProgramme({ copy, entries, locale }: { copy: LandingCopy['openingProgramme']; entries: readonly OpeningProgrammeEntry[]; locale: LandingLocale }) {
    const mode = openingProgrammeMode(entries);
    if (mode === 'hidden') return null;
    const intro = mode === 'programme' ? copy.programme : copy.artists;
    return (
        <section id="opening-programme" className="scroll-mt-16 border-t border-hairline bg-white">
            <div className={cn(wrap, 'py-20 lg:py-28')}>
                <div className="mb-12 max-w-3xl">
                    <p className={cn(eyebrow, 'text-ink-3')}>{copy.eyebrow}</p>
                    <h2 className={cn(display, 'mb-5 text-[clamp(1.9rem,3.2vw,2.9rem)] leading-[1.04] text-ink')}>{intro.title}</h2>
                    <p className="text-lg leading-relaxed text-ink-2">{intro.description}</p>
                </div>
                <div className="grid gap-x-8 sm:grid-cols-2 lg:grid-cols-4">
                    {entries.map((entry) => {
                        const work = mode === 'programme' ? entry.work : undefined;
                        return (
                            <article key={`${entry.artist}-${work?.title ?? ''}`} className="border-t border-ink/20 py-6">
                                {work && <p className="mb-3 font-landing-mono text-xs text-ink-3">{copy.workTypes[work.type]}</p>}
                                <h3 className="text-xl font-semibold leading-tight tracking-[-0.02em] text-ink">{work?.title ?? entry.artist}</h3>
                                {work && <p className="mt-1.5 text-[15px] text-ink-2">{entry.artist}</p>}
                                {work?.note && <p className="mt-3 text-[15px] leading-relaxed text-ink-2">{work.note[locale]}</p>}
                                {work?.href && (
                                    <Link href={work.href} className={cn('mt-3 inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-ink underline-offset-4 hover:underline', focus)}>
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

/** One reader's panel: the heading speaks to their situation, four short answers, then their button. */
function AudiencePanel({ id, tone, block, action }: {
    id: string; tone: 'light' | 'dark'; block: { eyebrow: string; title: string; lead: string; facts: readonly LandingFact[]; note: string }; action: { label: string; href: string };
}) {
    const dark = tone === 'dark';
    return (
        <article id={id} className={cn('flex min-w-0 scroll-mt-20 flex-col rounded-[22px] px-6 pb-8 pt-9 sm:px-12 sm:pb-12 sm:pt-[52px]', dark ? 'bg-ink text-zinc-100' : 'bg-band text-ink')}>
            <p className={cn(eyebrow, dark ? 'text-screen-mute' : 'text-ink-3')}>{block.eyebrow}</p>
            <h2 className={cn(display, 'mb-4 text-[clamp(1.65rem,2.3vw,2.15rem)] leading-[1.06]')}>{block.title}</h2>
            <p className={cn('max-w-[30em] text-lg leading-relaxed', dark ? 'text-zinc-300' : 'text-ink-2')}>{block.lead}</p>
            <dl className="my-9 grid gap-x-8 gap-y-6 sm:my-11 sm:grid-cols-2 sm:gap-y-8">
                {block.facts.map((fact) => (
                    <div key={fact.title} className={cn('border-t pt-4', dark ? 'border-[#2e2e33]' : 'border-[#d6d6da]')}>
                        <dt className="mb-1.5 text-base font-semibold tracking-[-0.01em]">{fact.title}</dt>
                        <dd className={cn('text-[15.5px] leading-relaxed', dark ? 'text-zinc-300' : 'text-ink-2')}>{fact.text}</dd>
                    </div>
                ))}
            </dl>
            <div className="mt-auto flex flex-wrap items-center gap-x-5 gap-y-3.5">
                <Link href={action.href} className={cn(dark ? primaryOnDark : primaryOnLight, 'w-full sm:w-auto')}>{action.label}<ArrowRight aria-hidden="true" className="size-4" /></Link>
                <p className={cn('max-w-[22em] text-[14.5px] leading-snug', dark ? 'text-screen-mute' : 'text-ink-3')}>{block.note}</p>
            </div>
        </article>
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
        <footer className="bg-black text-zinc-300">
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
                <div className="mt-12 flex flex-wrap items-center justify-between gap-4 border-t border-[#1f1f23] pt-6 font-landing-mono text-[13px]">
                    <p className="inline-flex items-center gap-2.5 rounded-full border border-[#2a2a2f] py-2 pl-3 pr-3.5 leading-none text-zinc-300">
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
        <div lang={locale} dir="ltr" className={cn(fontClassName, 'bg-white font-landing text-ink antialiased selection:bg-link selection:text-white')}>
            <Hero copy={copy} ctas={ctas} programmeLink={programmeLink} />
            <HowItWorks copy={copy.how} />
            <OpeningProgramme copy={copy.openingProgramme} entries={programme} locale={locale} />
            <section className="bg-white pb-20 lg:pb-28">
                <div className={cn(wrap, 'grid gap-5 lg:grid-cols-2')}>
                    <AudiencePanel id="viewers" tone="light" block={copy.viewers} action={ctas.primary} />
                    <AudiencePanel id="artists" tone="dark" block={copy.artists} action={ctas.secondary} />
                </div>
            </section>
            <LandingFooter copy={copy} locale={locale} />
        </div>
    );
}
