'use client';

import { lazy, Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { Video } from 'lucide-react';
import { PageShell } from '@/components/PageShell';
import { RuntimeClosed } from '@/components/RuntimeClosed';
import { ScreenState } from '@/components/ScreenState';
import { FEATURE_FLAGS } from '@/lib/constants';

const LivepeerWatch = lazy(() => import('@/components/LivepeerWatch').then(({ LivepeerWatch }) => ({ default: LivepeerWatch })));

export default function WatchPage() {
    if (!FEATURE_FLAGS.enablePaidMediaLivepeerV1) return <RuntimeClosed />;
    return <Suspense><WatchContent /></Suspense>;
}

function WatchContent() {
    const jobId = useSearchParams().get('job');
    if (!jobId) {
        return (
            <PageShell className="flex items-center justify-center">
                <ScreenState
                    icon={<Video className="h-7 w-7" />}
                    title="Choose a video"
                    description="Open a release from Discover to start watching."
                />
            </PageShell>
        );
    }
    return <LivepeerWatch jobId={jobId} />;
}
