'use client';

import type { ReactNode } from 'react';
import { frame } from '@/components/ui/styles';
import { ChevronDown, Clock3, MonitorPlay, Repeat2, Ticket } from 'lucide-react';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { FEATURE_FLAGS, NEAR_CONFIG } from '@/lib/constants';
import { parseTrailer, useScreeningDetails } from '@/lib/v2/screening-editor';
import { screeningInfo, type Screening } from '@/lib/v2/screening-guide';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { ScreeningCover, screeningTitle } from './ScreeningCover';
import { ScreeningActions } from './ScreeningActions';
import { MoreScreenings } from './MoreScreenings';

function TicketTerms({ tr }: { tr: boolean }) {
    return <details className="ticket-rule group mt-5 pt-2 text-sm text-zinc-300">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 font-medium text-white">
            {tr ? 'Bilet nasıl işler?' : 'How your ticket works'}
            <ChevronDown aria-hidden="true" className="size-4 group-open:rotate-180" />
        </summary>
        <ul className="space-y-3 pb-3 leading-relaxed [&_svg]:mt-1 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-indigo-300 [&_li]:flex [&_li]:gap-3">
            <li><Ticket aria-hidden="true" />{tr ? 'Bilet bu eser için geçerlidir ve hesabına bağlıdır.' : 'Your ticket is tied to your account and covers this work.'}</li>
            <li><Repeat2 aria-hidden="true" />{tr ? 'Eser youtick’te kaldıkça istediğin kadar izle.' : 'Watch as often as you like while the work is on youtick.'}</li>
            <li><MonitorPlay aria-hidden="true" />{tr ? 'Aynı anda en fazla üç cihazda izleyebilirsin.' : 'Watch on up to three devices at a time.'}</li>
        </ul>
    </details>;
}

export function ScreeningPage({ item, children, busy = false, owner = false }: { item: Screening; children: ReactNode; busy?: boolean; owner?: boolean }) {
    const { config } = useNearAuthV2();
    const { turkish: tr } = useBrowserLanguages();
    const lang = tr ? 'tr' : 'en';
    const info = screeningInfo(item, config.marketContractId);
    const work = info?.work;
    const details = useScreeningDetails(config, item);
    const bio = details.data ? details.data.bio : info?.artist.bio?.[lang];
    const synopsis = details.data ? details.data.synopsis : work?.synopsis?.[lang];
    const trailer = parseTrailer(details.data ? details.data.trailer : work?.trailer);
    const title = screeningTitle(item, item.publication_id, tr);
    const creator = details.data?.name ?? info?.artist.name ?? (item.creator_id && !/^[0-9a-f]{64}$/.test(item.creator_id) ? item.creator_id : null);
    const published = item.published_at_ms && Number.isSafeInteger(item.published_at_ms) && item.published_at_ms > 0 && item.published_at_ms < 8.64e15
        ? new Date(item.published_at_ms).toLocaleDateString(lang === 'tr' ? 'tr-TR' : 'en-GB', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
        : null;
    const discover = FEATURE_FLAGS.enableStream || FEATURE_FLAGS.enableDerivedReadModel;

    if (item.availability === 'TAKEDOWN') {
        return <div lang={lang} className="mx-auto max-w-lg space-y-6 px-5 py-16">
            <h1 className="text-3xl font-semibold [overflow-wrap:anywhere]">{title}</h1>
            {children}
        </div>;
    }

    return <article lang={lang} className="bg-background text-white">
        <div className="relative isolate">
            <div className="absolute inset-x-0 top-0 -z-10 h-[clamp(21rem,75vw,32rem)] lg:h-full">
                <ScreeningCover item={item} backdrop cover={details.cover} />
                <div className="absolute inset-0 bg-[linear-gradient(0deg,var(--background)_0%,#0b0b0ee8_27%,#0b0b0e80_55%,transparent_85%)] lg:bg-[linear-gradient(0deg,var(--background)_0%,transparent_75%),linear-gradient(90deg,#060608c9_0%,#06060866_43%,transparent_80%)]" />
            </div>
            <div className={`${frame} grid items-end gap-6 pb-9 pt-[clamp(8rem,41vw,18rem)] sm:gap-8 lg:min-h-[min(75svh,50rem)] lg:grid-cols-[minmax(0,1fr)_25rem] lg:gap-14 lg:pb-16 lg:pt-10`}>
                <header className="min-w-0">
                    <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm font-medium text-white">
                        <span className="inline-flex min-w-0 items-center gap-2.5 [overflow-wrap:anywhere] text-xs font-semibold uppercase tracking-[0.14em]">
                            <span aria-hidden="true" className="size-2 rounded-full bg-link shadow-[0_0_12px_#809dff]" />{work?.genre?.[lang] ?? (tr ? 'Gösterim' : 'Screening')}
                        </span>
                        {work?.year && <span>{work.year}</span>}
                        {work?.durationMinutes && <span className="inline-flex items-center gap-1.5"><Clock3 className="size-4" aria-hidden="true" />{work.durationMinutes} {tr ? 'dk' : 'min'}</span>}
                    </div>
                    <h1 className="text-[clamp(2.1rem,10.7vw,3.6rem)] font-semibold leading-[0.99] tracking-[-0.045em] text-balance [overflow-wrap:anywhere] sm:text-[clamp(3.6rem,6.4vw,6.5rem)]">{title}</h1>
                    {creator && <p className="mt-4 text-base font-medium [overflow-wrap:anywhere] sm:text-lg">
                        <span className="text-zinc-300">{work?.role?.[lang] ?? (tr ? 'Yayıncı' : 'Presented by')}</span>{' '}
                        {bio ? <a className="underline decoration-white/40 underline-offset-4" href="#artist">{creator}</a> : creator}
                    </p>}
                    {synopsis && <p className="mt-3 max-w-[53ch] text-base leading-normal text-pretty text-zinc-200 [overflow-wrap:anywhere] sm:mt-4 sm:text-lg sm:leading-relaxed">{synopsis}</p>}
                    {!work && published && <p className="mt-3 text-sm text-zinc-300">{tr ? 'Yayın tarihi' : 'Published'} · {published}</p>}
                    <div className="mt-5 sm:mt-6"><ScreeningActions key={trailer?.url ?? item.publication_id} publication={item.publication_id} title={title} trailer={trailer} tr={tr} /></div>
                </header>
                <aside className="min-w-0 overflow-hidden rounded-2xl border border-white/15 bg-card/95 px-5 pb-3 pt-5 shadow-2xl backdrop-blur-xl [--ticket-inset:1.25rem] sm:px-7 sm:pt-7 sm:[--ticket-inset:1.75rem]">
                    <div className="space-y-3">{children}</div>
                    {!owner && <TicketTerms tr={tr} />}
                </aside>
            </div>
        </div>
        <div className={frame}>
            {bio && <section id="artist" className="grid gap-4 border-t border-white/15 py-9 sm:grid-cols-[1fr_2fr] [overflow-wrap:anywhere]">
                <h2 className="text-2xl font-semibold tracking-tight">{creator}</h2>
                <p className="max-w-prose leading-relaxed text-zinc-300">{bio}</p>
            </section>}
            {!busy && discover && config.marketContractId === NEAR_CONFIG.marketContractId && item.creator_id && <MoreScreenings item={item} tr={tr} />}
        </div>
    </article>;
}
