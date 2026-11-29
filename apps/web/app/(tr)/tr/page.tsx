import type { Metadata } from 'next';
import { Instrument_Sans } from 'next/font/google';
import { LandingPage } from '@/components/landing/LandingPage';

// The landing's type, loaded on this page only (latin-ext for ğ, ş, ı, İ).
// Labels use the system monospace face: a second downloaded font got mismatched class names between
// the server and client compilations of a CI build (2026-11-29), which left /tr without it.
const sans = Instrument_Sans({ subsets: ['latin', 'latin-ext'], axes: ['wdth'], variable: '--font-instrument-sans' });

export const metadata: Metadata = {
    title: 'Bağımsız filmler, belgeseller ve konser kayıtları, biletle',
    description: 'youtick, konser, film ve performans kayıtlarını biletle izlediğin dijital bir gösterim salonu. Şubat 2027’de açılıyor. Sanatçılar şimdiden başvurabilir.',
    alternates: {
        canonical: '/tr',
        languages: { en: '/', tr: '/tr', 'x-default': '/' },
    },
    openGraph: {
        type: 'website',
        url: '/tr',
        locale: 'tr_TR',
        alternateLocale: ['en_US'],
        title: 'youtick — Biletli dijital gösterimler',
        description: 'Şubat 2027’de açılıyor. Bağımsız filmler, belgeseller ve konser kayıtları, biletle.',
        images: [{ url: '/hero-concert.webp', width: 1024, height: 1024, alt: 'Canlı izleyiciye bakan bir konser sahnesi' }],
    },
};

export default function TurkishHome() {
    return <LandingPage locale="tr" fontClassName={sans.variable} />;
}
