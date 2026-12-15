'use client';

import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { Lock } from 'lucide-react';
import Link from 'next/link';
import { Button } from './ui/button';
import { getLandingCtas } from './landing/landing-copy';
import { PageShell } from './PageShell';
import { ScreenState } from './ScreenState';

export function RuntimeClosed() {
    const { turkish: tr } = useBrowserLanguages();
    const locale = tr ? 'tr' : 'en';
    const { primary, secondary } = getLandingCtas(locale);
    return (
        <PageShell className="flex items-center justify-center">
            <div lang={locale}>
                <ScreenState
                    icon={<Lock className="h-7 w-7" />}
                    title={tr ? 'Gösterimler Şubat 2027’de başlıyor' : 'Screenings start in February 2027'}
                    description={tr ? 'Açıldığımızda sana bir kez e-posta gönderelim.' : 'Get a single email when we open.'}
                    actions={<>
                        <Button asChild><Link href={primary.href}>{primary.label}</Link></Button>
                        <Button asChild variant="outline"><Link href={secondary.href}>{secondary.label}</Link></Button>
                    </>}
                />
            </div>
        </PageShell>
    );
}
