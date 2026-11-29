import type { Metadata } from 'next';
import { Instrument_Sans } from 'next/font/google';
import { NotifyPage } from '@/components/notify/NotifyPage';

// The landing's type, loaded on this page only (latin-ext for ğ, ş, ı, İ), with the same options as the Turkish landing (app/(tr)/tr/page.tsx).
const sans = Instrument_Sans({ subsets: ['latin', 'latin-ext'], axes: ['wdth'], variable: '--font-instrument-sans' });

export const metadata: Metadata = {
    title: 'Açılış bildirimi',
    description: 'youtick Şubat 2027’de açılıyor. E-posta adresini bırak; açıldığında sana bir kez yazalım.',
    alternates: { canonical: '/tr/notify', languages: { en: '/notify', tr: '/tr/notify', 'x-default': '/notify' } },
};

export default function TurkishOpeningNoticePage() {
    return <NotifyPage locale="tr" fontClassName={sans.variable} />;
}
