import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { PublicPageShell, publicPage } from '@/components/PageShell';
import { cn } from '@/lib/utils';
import { notifyCopy, type NotifyLocale } from './notify-copy';
import { OpeningNoticeForm } from './OpeningNoticeForm';
import { openingNoticeSiteKey } from './site-key';

/** The opening notice: the heading beside the form on wide screens, in the landing's dark page and type. */
export function NotifyPage({ locale, fontClassName }: { locale: NotifyLocale; fontClassName?: string }) {
    const copy = notifyCopy[locale];
    return (
        <PublicPageShell locale={locale} fontClassName={fontClassName}>
            <div className="grid gap-10 lg:grid-cols-12 lg:gap-16">
                <header className="lg:col-span-6">
                    <p className={publicPage.eyebrow}>{copy.eyebrow}</p>
                    <h1 className={cn(publicPage.display, 'text-[clamp(2.2rem,4.4vw,3.75rem)] leading-[1.04]')}>{copy.title}</h1>
                    <p className={cn(publicPage.lead, 'mt-6 max-w-[34em]')}>{copy.intro}</p>
                </header>
                <div className="lg:col-span-6">
                    <div className={publicPage.panel}>
                        <OpeningNoticeForm locale={locale} siteKey={openingNoticeSiteKey()} />
                    </div>
                    <Link href={locale === 'tr' ? '/tr' : '/'} className={cn(publicPage.link, 'mt-8')}>
                        <ArrowLeft aria-hidden="true" className="size-4" />{copy.back}
                    </Link>
                </div>
            </div>
        </PublicPageShell>
    );
}
