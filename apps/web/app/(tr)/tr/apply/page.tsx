import type { Metadata } from 'next';
import { Instrument_Sans } from 'next/font/google';
import { ApplyPage } from '@/components/apply/ApplyPage';

// The landing's type, loaded on this page only (latin-ext for ğ, ş, ı, İ), with the same options as the Turkish landing (app/(tr)/tr/page.tsx).
const sans = Instrument_Sans({ subsets: ['latin', 'latin-ext'], axes: ['wdth'], variable: '--font-instrument-sans' });

export const metadata: Metadata = {
    title: 'Sanatçı olarak başvur',
    description: 'Müzisyenler, yönetmenler ve sahne sanatçıları eserlerini youtick’te göstermek için başvurabilir.',
    alternates: { canonical: '/tr/apply', languages: { en: '/apply', tr: '/tr/apply', 'x-default': '/apply' } },
};

export default function TurkishCreatorApplyPage() {
    return <ApplyPage locale="tr" fontClassName={sans.variable} />;
}
