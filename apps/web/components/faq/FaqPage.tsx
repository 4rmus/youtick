import Link from 'next/link';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { PublicPageShell, publicPage } from '@/components/PageShell';
import { cn } from '@/lib/utils';
import { faqCopy, type FaqLocale, type RevenueExampleCopy } from './faq-copy';
import { formatDollars, REVENUE_EXAMPLE_PRICE_CENTS, revenueSplit } from './revenue';

function RevenueExample({ copy }: { copy: RevenueExampleCopy }) {
    const split = revenueSplit(REVENUE_EXAMPLE_PRICE_CENTS);
    const rows = [
        { label: copy.price, value: formatDollars(split.priceCents) },
        { label: copy.vat, value: formatDollars(-split.vatCents) },
        { label: copy.card, value: formatDollars(-split.cardCents) },
        { label: copy.youtick, value: formatDollars(-split.youtickCents) },
    ];
    return (
        <div className="rounded-2xl border border-white/10 bg-white/[0.035] p-5 sm:p-7">
            <h3 className="mb-3 text-base font-semibold text-white">{copy.title}</h3>
            <dl className="divide-y divide-white/10 text-[15px]">
                {rows.map((row) => (
                    <div key={row.label} className="flex items-baseline justify-between gap-4 py-3">
                        <dt className="text-zinc-300">{row.label}</dt>
                        <dd className="font-medium tabular-nums text-zinc-100">{row.value}</dd>
                    </div>
                ))}
                <div className="flex items-baseline justify-between gap-4 pt-4">
                    <dt className="font-semibold text-white">{copy.artist}</dt>
                    <dd className="text-2xl font-semibold tabular-nums tracking-[-0.02em] text-white">{formatDollars(split.artistCents)}</dd>
                </div>
            </dl>
            <p className="mt-4 text-sm leading-relaxed text-zinc-400">{copy.note}</p>
        </div>
    );
}

/** The bilingual FAQ: the detail the landing links to instead of carrying. Each question sits beside its answer on wide screens. */
export function FaqPage({ locale }: { locale: FaqLocale }) {
    const copy = faqCopy[locale];
    return (
        <PublicPageShell locale={locale}>
            <header className="max-w-3xl">
                <h1 className={cn(publicPage.display, 'text-[clamp(2.4rem,5vw,4.25rem)] leading-[1.02]')}>{copy.title}</h1>
                <p className={cn(publicPage.lead, 'mt-6 max-w-[40em]')}>{copy.intro}</p>
            </header>
            <div className="mt-14 border-b border-white/15 lg:mt-20">
                {copy.entries.map((entry) => (
                    <section key={entry.id} id={entry.id} className="grid gap-4 border-t border-white/15 py-8 lg:grid-cols-12 lg:gap-16 lg:py-10">
                        <h2 className="text-xl font-semibold leading-snug tracking-[-0.015em] text-white sm:text-2xl lg:col-span-5">{entry.question}</h2>
                        <div className="space-y-4 text-[16.5px] leading-relaxed text-zinc-300 lg:col-span-7">
                            {entry.answers.map((answer) => <p key={answer}>{answer}</p>)}
                            {entry.details && (
                                <details className="space-y-3">
                                    <summary className="min-h-11 cursor-pointer py-2 font-medium text-white">{entry.details.title}</summary>
                                    {entry.details.paragraphs.map((text) => <p key={text}>{text}</p>)}
                                </details>
                            )}
                            {entry.id === 'artist-share' && copy.revenue && <RevenueExample copy={copy.revenue} />}
                            {entry.link && (
                                <Link href={entry.link.href} className={publicPage.link}>
                                    {entry.link.label}<ArrowRight aria-hidden="true" className="size-4" />
                                </Link>
                            )}
                        </div>
                    </section>
                ))}
            </div>
            <Link href={locale === 'tr' ? '/tr' : '/'} className={cn(publicPage.link, 'mt-8')}>
                <ArrowLeft aria-hidden="true" className="size-4" />{copy.back}
            </Link>
        </PublicPageShell>
    );
}
