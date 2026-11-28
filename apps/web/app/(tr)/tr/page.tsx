import type { Metadata } from 'next';
import { Geist_Mono, Instrument_Sans } from 'next/font/google';
import { LandingPage } from '@/components/landing/LandingPage';

// The landing's type, loaded on this page only (latin-ext for ğ, ş, ı, İ).
const sans = Instrument_Sans({ subsets: ['latin', 'latin-ext'], axes: ['wdth'], variable: '--font-instrument-sans' });
const mono = Geist_Mono({ subsets: ['latin', 'latin-ext'], weight: ['400', '500'], variable: '--font-geist-mono-landing' });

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
    return <LandingPage locale="tr" fontClassName={`${sans.variable} ${mono.variable}`} />;
}
