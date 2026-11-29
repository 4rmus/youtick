import type { Metadata } from 'next';
import { Instrument_Sans } from 'next/font/google';
import { FaqPage } from '@/components/faq/FaqPage';

// The landing's type, loaded on this page only (latin-ext for ğ, ş, ı, İ), with the same options as the Turkish landing (app/(tr)/tr/page.tsx).
const sans = Instrument_Sans({ subsets: ['latin', 'latin-ext'], axes: ['wdth'], variable: '--font-instrument-sans' });

export const metadata: Metadata = {
    title: 'Sık sorulan sorular',
    description: 'youtick’te bilet, izleme ve sanatçı başvurusu hakkında kısa yanıtlar.',
    alternates: { canonical: '/tr/faq', languages: { en: '/faq', tr: '/tr/faq', 'x-default': '/faq' } },
};

export default function TurkishFaqRoute() {
    return <FaqPage locale="tr" fontClassName={sans.variable} />;
}
