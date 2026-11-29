import type { Metadata } from 'next';
import { Instrument_Sans } from 'next/font/google';
import { NotifyPage } from '@/components/notify/NotifyPage';

// The landing's type, loaded on this page only, with the same options as the English landing (app/(site)/page.tsx).
const sans = Instrument_Sans({ subsets: ['latin'], axes: ['wdth'], variable: '--font-instrument-sans' });

export const metadata: Metadata = {
    title: 'Opening notice',
    description: 'youtick opens in February 2027. Leave your email and we will write to you once, when it opens.',
    alternates: { canonical: '/notify', languages: { en: '/notify', tr: '/tr/notify', 'x-default': '/notify' } },
};

export default function OpeningNoticePage() {
    return <NotifyPage locale="en" fontClassName={sans.variable} />;
}
