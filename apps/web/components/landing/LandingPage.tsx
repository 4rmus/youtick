import Image, { type StaticImageData } from 'next/image';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import { display, focus, frame as wrap } from '@/components/ui/styles';
import { BrandWordmark } from '@/components/BrandWordmark';
import { LAUNCH_STAGE, type LaunchStage } from '@/lib/constants';
import { cn } from '@/lib/utils';
import { LandingHero } from './LandingHero';
import {
    faqHref,
    getLandingCopy,
    getLandingCtas,
    heroProgrammeLink,
    landingHomeHref,
    type LandingCopy,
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
};

const WORK_PHOTOS: Record<LandingWorkKind, StaticImageData> = { film: filmPhoto, documentary: documentaryPhoto, concert: concertPhoto };

// Keep the silver palette local to the two homepages and the photo treatment off the film player.
const palette = '[--background:#070707] [--foreground:#f7f7f5] [--muted-foreground:#c5c5c3] [--ring:#c4c5c4] [--primary:var(--foreground)] [--primary-foreground:var(--background)] [--accent:#242424]';
const photo = 'w-full object-cover saturate-[0.18] contrast-110 brightness-[0.91]';
const eyebrow = 'mb-4 text-sm font-medium uppercase tracking-[0.14em] text-zinc-400';
const primary = buttonVariants({ size: 'lg' });
const footerLink = cn('inline-flex min-h-11 items-center text-[15px] text-zinc-300 hover:text-white', focus);

function HowItWorks({ copy }: { copy: LandingCopy['steps'] }) {
    return (
        <section id="how-it-works" className={cn(wrap, 'pb-10 pt-6 lg:pb-16 lg:pt-10')}>
            <h2 className={cn(display, 'text-[clamp(1.75rem,2.6vw,2.5rem)] leading-tight text-white')}>{copy.title}</h2>
            <ol className="mt-6 grid gap-5 md:grid-cols-3">
                {copy.items.map((step, index) => (
                    <li key={step.title} className="flex gap-4 border-t border-white/20 pt-5 md:block lg:flex lg:gap-5">
                        <span aria-hidden="true" className="text-xl font-medium tabular-nums text-muted-foreground">0{index + 1}</span>
                        <div>
                            <h3 className="text-xl font-semibold tracking-tight text-white md:max-lg:mt-2">{step.title}</h3>
                            <p className="mt-2 text-pretty text-base leading-relaxed text-zinc-300">{step.text}</p>
                        </div>
                    </li>
                ))}
            </ol>
        </section>
    );
}

function Works({ copy }: { copy: LandingCopy['works'] }) {
    return (
        <section id="works" className="bg-background">
            <div className={cn(wrap, 'pb-16 pt-8 lg:pb-24 lg:pt-10')}>
                <div className="mb-6 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
                    <h2 className={cn(display, 'text-[clamp(1.75rem,2.6vw,2.5rem)] leading-tight text-white')}>{copy.title}</h2>
                    <p className="text-[15px] leading-relaxed text-zinc-400">{copy.lead}</p>
                </div>
                <ul className="grid gap-x-5 gap-y-8 md:grid-cols-3">
                    {copy.items.map((item) => (
                        <li key={item.kind}>
                            <div className="overflow-hidden rounded-2xl bg-zinc-900">
                                <Image
                                    src={WORK_PHOTOS[item.kind]}
                                    alt={item.alt}
                                    sizes="(min-width: 768px) 33vw, 100vw"
                                    className={cn(photo, 'aspect-[16/10] md:aspect-[4/3]')}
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
        <section id="opening-programme" className="border-t border-white/10 bg-background">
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
        <section id="viewers" className="border-t border-white/10 bg-background">
            <div className={cn(wrap, 'grid items-center gap-10 py-20 lg:grid-cols-2 lg:gap-16 lg:py-28')}>
                <div className="overflow-hidden rounded-2xl bg-zinc-900">
                    <Image src={homePhoto} alt={block.alt} sizes="(min-width: 1024px) 50vw, 100vw" className={cn(photo, 'aspect-[4/3] lg:aspect-[5/6]')} />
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
        <section id="artists" className="border-t border-white/10 bg-background">
            <div className={cn(wrap, 'py-20 lg:py-28')}>
                <div className="relative">
                    <div className="relative overflow-hidden rounded-2xl bg-zinc-900">
                        {/* Weighted left so the editor, not the monitor, holds the crop. */}
                        <Image src={artistPhoto} alt={block.alt} sizes="(min-width: 1280px) 1184px, 100vw" className={cn(photo, 'aspect-[4/3] object-[22%_40%] sm:aspect-[16/9] lg:aspect-[21/9]')} />
                        <div aria-hidden="true" className="absolute inset-0 hidden bg-[linear-gradient(180deg,transparent_15%,rgba(0,0,0,0.9)_100%)] sm:block" />
                    </div>
                    <div className="mt-8 sm:absolute sm:inset-x-0 sm:bottom-0 sm:mt-0 sm:p-10 lg:p-12">
                        <p className={cn(eyebrow, 'sm:text-zinc-100')}>{block.eyebrow}</p>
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
        { href: locale === 'tr' ? '/tr/report' : '/report', label: copy.footer.report },
    ];
    return (
        <footer className="border-t border-white/10 bg-black text-zinc-300">
            <div className={cn(wrap, 'pb-10 pt-16')}>
                <div className="grid gap-10 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
                    <div>
                        <Link href={landingHomeHref(locale)} className={cn('inline-flex min-h-11 items-center text-[26px] text-white', focus)}><BrandWordmark /></Link>
                        <p className="mt-3 max-w-[28em] text-[15px] leading-relaxed text-zinc-400">{copy.footer.description}</p>
                    </div>
                    <nav aria-label={locale === 'tr' ? 'Bilgi' : 'Information'} className="grid grid-cols-2 content-start gap-x-4 sm:grid-cols-[repeat(2,max-content)] sm:gap-x-12 md:justify-end">
                        {links.map((link) => <Link key={link.href} href={link.href} className={footerLink}>{link.label}</Link>)}
                        <a href="mailto:contact@youtick.net" className={cn(footerLink, 'max-[360px]:col-span-2')}>{copy.footer.support}</a>
                    </nav>
                </div>
                <div className="mt-12 flex flex-wrap items-center justify-between gap-4 border-t border-white/10 pt-6 text-sm">
                    <p className="inline-flex items-center gap-2.5 rounded-full border border-white/15 px-4 py-2 leading-none text-zinc-300">
                        <span aria-hidden="true" className="size-2 rounded-full bg-muted-foreground" />{copy.hero.badge}
                    </p>
                    <Link href={landingHomeHref(other)} hrefLang={other} lang={other} className={footerLink}>{copy.nav.language.label}</Link>
                </div>
            </div>
        </footer>
    );
}

export function LandingPage({ locale, stage = LAUNCH_STAGE, programme = OPENING_PROGRAMME }: Props) {
    const copy = getLandingCopy(locale, stage);
    const ctas = getLandingCtas(locale, stage);
    const programmeLink = heroProgrammeLink(copy, openingProgrammeMode(programme));

    return (
        <div lang={locale} dir="ltr" className={cn(palette, 'bg-background text-foreground')}>
            <LandingHero locale={locale} copy={copy.hero} ctas={ctas} programmeLink={programmeLink} />
            <HowItWorks copy={copy.steps} />
            <Works copy={copy.works} />
            <OpeningProgramme copy={copy.openingProgramme} entries={programme} locale={locale} />
            <ViewerSection block={copy.viewers} action={ctas.primary} />
            <ArtistSection block={copy.artists} action={ctas.secondary} />
            <LandingFooter copy={copy} locale={locale} />
        </div>
    );
}
