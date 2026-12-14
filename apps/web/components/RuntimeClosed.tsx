'use client';

import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { Lock } from 'lucide-react';
import { PageShell } from './PageShell';
import { ScreenState } from './ScreenState';

export function RuntimeClosed() {
    const { turkish: tr } = useBrowserLanguages();
    return (
        <PageShell className="flex items-center justify-center">
            <ScreenState
                icon={<Lock className="h-7 w-7" />}
                title={tr ? 'Şubat 2027’de açılıyor' : 'Opening February 2027'}
                description={tr ? 'Sanatçılar, eserlerini youtick’te göstermek için youtick.net/tr/apply adresinden başvurabilir.'
                    : 'youtick opens in February 2027. Artists can apply to show their work at youtick.net/apply.'}
            />
        </PageShell>
    );
}
