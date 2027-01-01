'use client';

import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { frame, surface } from '@/components/ui/styles';
import { usePlaybackStudio } from '@/components/v2/NearAuthV2Provider';
import { VideoCard } from '@/components/VideoCard';
import { useAllVideos } from '@/hooks/useAllVideos';
import { useCurrentCatalog } from '@/hooks/useCurrentCatalog';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import type { ComponentProps } from 'react';
import { useScreeningDetails } from '@/lib/v2/screening-editor';
import { v2Config } from '@/lib/v2/config';
import { FEATURE_FLAGS, NEAR_CONFIG } from '@/lib/constants';

export function DiscoverView() {
    return FEATURE_FLAGS.enableCurrentCatalog ? <CurrentDiscover /> : <MarketDiscover />;
}

function MarketDiscover() { return <DiscoverResults query={useAllVideos()} />; }
function CurrentDiscover() { return <DiscoverResults query={useCurrentCatalog()} />; }

function DiscoverCard(props: ComponentProps<typeof VideoCard>) {
    const config = v2Config();
    const details = useScreeningDetails(config?.marketContractId === NEAR_CONFIG.marketContractId ? config : null, props.publication);
    return <VideoCard {...props} artistName={details.data?.name} cover={details.cover} />;
}

function DiscoverResults({ query }: { query: (ReturnType<typeof useAllVideos> | ReturnType<typeof useCurrentCatalog>) & { warning?: string } }) {
    const { languages, turkish } = useBrowserLanguages();
    const tr = turkish;
    const { studio } = usePlaybackStudio();
    return (
        <div lang={tr ? 'tr' : 'en'} className={`${frame} min-h-[calc(100svh-4rem)] py-7 sm:py-10 lg:py-12`}>
            <div className="mb-6 flex flex-wrap items-baseline gap-x-6 gap-y-2 sm:mb-8">
                <h1 className="page-heading">{tr ? 'Keşfet' : 'Discover'}</h1>
                <p className="text-pretty text-muted-foreground sm:text-lg">{tr ? 'Bağımsız filmler, belgeseller ve konser kayıtları.' : 'Films and concert recordings, available directly from their creators.'}</p>
            </div>

            {query.warning && !query.error && <p role="status" className="mb-6 text-amber-300">{tr ? 'Katalog güncelleniyor. Son doğrulanan gösterimler listeleniyor.' : query.warning}</p>}
            {query.error && (
                <div role="alert" className="mb-6 rounded-lg border border-red-500/30 bg-red-500/10 p-6">
                    <p>{query.publications.length > 0
                        ? (tr ? 'Liste güncellenemedi. Önceki gösterimler listeleniyor.' : 'Releases could not be updated. Showing previously loaded releases.')
                        : (tr ? 'Gösterimler yüklenemedi.' : 'Releases could not be loaded.')}</p>
                    <Button className="mt-4" variant="outline" onClick={() => void query.refetch()}>{tr ? 'Tekrar dene' : 'Try again'}</Button>
                </div>
            )}
            {query.loading ? (
                <div role="status" className="flex items-center gap-3 text-zinc-300"><Loader2 className="h-5 w-5 animate-spin" /> {tr ? 'Gösterimler yükleniyor…' : 'Loading releases…'}</div>
            ) : query.publications.length === 0 ? (
                !query.error && <p className={`${surface} p-10 text-center text-muted-foreground`}>
                    {query.hasNextPage
                        ? (tr ? 'Bu sayfada gösterim yok. Önceki gösterimlere göz at.' : 'No releases on this page. Check earlier releases below.')
                        : (tr ? 'Henüz gösterim yok.' : 'No releases are available yet.')}
                </p>
            ) : (
                <div className="grid gap-x-5 gap-y-7 sm:grid-cols-2 sm:gap-y-9 lg:grid-cols-3 lg:gap-x-6">
                    {query.publications.map((publication, index) => <DiscoverCard key={publication.publication_id} publication={publication} ownWork={!!studio && studio.creatorId === publication.creator_id} languages={languages} lead={index === 0} />)}
                </div>
            )}
            {!query.loading && query.hasNextPage && (
                <div className="mt-8 text-center">
                    <Button variant="outline" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                        {query.isFetchingNextPage ? (tr ? 'Yükleniyor…' : 'Loading…') : (tr ? 'Daha fazla göster' : 'Show more')}
                    </Button>
                </div>
            )}
        </div>
    );
}
