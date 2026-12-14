'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight } from 'lucide-react';
import { fetchDiscoverPage } from '@/hooks/useAllVideos';
import { useCurrentCatalog } from '@/hooks/useCurrentCatalog';
import { FEATURE_FLAGS, NEAR_CONFIG, NEAR_NETWORK } from '@/lib/constants';
import { readMarketCreatorPublicationPage } from '@/lib/market-read-model';
import { otherScreenings, type Screening } from '@/lib/v2/screening-guide';
import { PublishedCover, screeningTitle } from './ScreeningCover';

type Props = { item: Screening; tr: boolean };

export function MoreScreenings(props: Props) {
    if (FEATURE_FLAGS.enableCurrentCatalog) return <CurrentWorks {...props} />;
    return <RecentWorks {...props} />;
}

function CurrentWorks(props: Props) {
    const { publications, warning } = useCurrentCatalog(props.item.creator_id);
    return warning ? null : <Works {...props} entries={publications} />;
}

function RecentWorks(props: Props) {
    // Only the public-testnet read model verifies its network and market. Elsewhere
    // request one recent Market page, shared across artists, without polling Discover.
    const creator = FEATURE_FLAGS.enableDerivedReadModel && FEATURE_FLAGS.publicTestnetVideoV1 ? props.item.creator_id : null;
    const { data } = useQuery({
        queryKey: ['screeningSuggestions', NEAR_NETWORK, NEAR_CONFIG.marketContractId, creator],
        queryFn: async () => creator
            ? (await readMarketCreatorPublicationPage(creator, null, 6)).items
            : (await fetchDiscoverPage({ source: 'near', cursor: null })).publications,
        staleTime: 15_000, retry: false,
    });
    return <Works {...props} entries={data ?? []} />;
}

function Works({ item, entries, tr }: Props & { entries: readonly Screening[] }) {
    const works = otherScreenings(item, entries);
    if (!works.length) return null;
    return <section className="border-t border-white/15 py-9">
        <h2 className="mb-5 text-2xl font-semibold tracking-tight">{tr ? 'Aynı sanatçıdan' : 'More from this artist'}</h2>
        <div className="grid gap-6 sm:grid-cols-3">
            {works.map(work => <Link key={work.publication_id} href={`/tickets/buy?publication=${encodeURIComponent(work.publication_id)}`}
                className="group min-w-0 rounded-xl focus-visible:outline-2 focus-visible:outline-offset-4">
                <div className="relative aspect-video overflow-hidden rounded-xl"><PublishedCover item={work} /></div>
                <div className="mt-3 flex items-start justify-between gap-2 text-lg font-semibold tracking-tight group-hover:text-indigo-200">
                    <span className="[overflow-wrap:anywhere]">{screeningTitle(work, work.publication_id, tr)}</span>
                    <ArrowUpRight className="mt-1 size-5 shrink-0" aria-hidden="true" />
                </div>
            </Link>)}
        </div>
    </section>;
}
