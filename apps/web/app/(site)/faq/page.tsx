import type { Metadata } from 'next';
import { Instrument_Sans } from 'next/font/google';
import { FaqPage } from '@/components/faq/FaqPage';

// The landing's type, loaded on this page only, with the same options as the English landing (app/(site)/page.tsx).
const sans = Instrument_Sans({ subsets: ['latin'], axes: ['wdth'], variable: '--font-instrument-sans' });

export const metadata: Metadata = {
    title: 'FAQ',
    description: 'Short answers on youtick tickets, playback, refunds and artist applications.',
    alternates: { canonical: '/faq', languages: { en: '/faq', tr: '/tr/faq', 'x-default': '/faq' } },
};

export default function FaqRoute() {
    return <FaqPage locale="en" fontClassName={sans.variable} />;
}
