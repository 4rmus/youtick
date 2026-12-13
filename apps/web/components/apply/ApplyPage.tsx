import Image from 'next/image';
import artistPhoto from '@/components/landing/media/artist.jpg';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { PublicPageShell, publicPage } from '@/components/PageShell';
import { cn } from '@/lib/utils';
import { CreatorApplicationForm } from './CreatorApplicationForm';
import { applyCopy, type ApplyLocale } from './apply-copy';

export function creatorApplicationSiteKey(raw = process.env.NEXT_PUBLIC_CREATOR_APPLICATION_TURNSTILE_SITE_KEY): string | null {
    return raw?.trim() || null;
}

/** The artist application: the heading beside the form on wide screens, in the landing's dark page and type. */
export function ApplyPage({ locale, fontClassName }: { locale: ApplyLocale; fontClassName?: string }) {
    const copy = applyCopy[locale];
    return (
        <PublicPageShell locale={locale} fontClassName={fontClassName}>
            <div className="grid gap-6 lg:grid-cols-12 lg:gap-16">
                <header className="lg:sticky lg:top-24 lg:col-span-5 lg:self-start">
                    <p className={publicPage.eyebrow}>{copy.eyebrow}</p>
                    <h1 className={cn(publicPage.display, 'text-[clamp(2rem,4.4vw,3.75rem)] leading-[1.04]')}>{copy.title}</h1>
                    <p className={cn(publicPage.lead, 'mt-4 max-w-[34em] text-base sm:text-lg')}>{copy.intro}</p>
                    <Image src={artistPhoto} alt="" className="mt-8 hidden aspect-video w-full rounded-2xl object-cover lg:block" />
                </header>
                <div className="lg:col-span-7">
                    <div className={publicPage.panel}>
                        <CreatorApplicationForm locale={locale} siteKey={creatorApplicationSiteKey()} />
                    </div>
                    <Link href={locale === 'tr' ? '/tr' : '/'} className={cn(publicPage.link, 'mt-4')}>
                        <ArrowLeft aria-hidden="true" className="size-4" />{copy.back}
                    </Link>
                </div>
            </div>
        </PublicPageShell>
    );
}
