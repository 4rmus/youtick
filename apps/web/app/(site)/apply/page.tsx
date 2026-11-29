import type { Metadata } from 'next';
import { Instrument_Sans } from 'next/font/google';
import { ApplyPage } from '@/components/apply/ApplyPage';

// The landing's type, loaded on this page only, with the same options as the English landing (app/(site)/page.tsx).
const sans = Instrument_Sans({ subsets: ['latin'], axes: ['wdth'], variable: '--font-instrument-sans' });

export const metadata: Metadata = {
    title: 'Apply as an artist',
    description: 'Musicians, filmmakers and performers can apply to show their work on youtick.',
    alternates: { canonical: '/apply', languages: { en: '/apply', tr: '/tr/apply', 'x-default': '/apply' } },
};

export default function CreatorApplyPage() {
    return <ApplyPage locale="en" fontClassName={sans.variable} />;
}
