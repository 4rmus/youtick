import type { Metadata } from 'next';
import { Instrument_Sans } from 'next/font/google';
import { LandingPage } from '@/components/landing/LandingPage';

// The landing's type, loaded on this page only.
// Labels use the system monospace face: a second downloaded font got mismatched class names between
// the server and client compilations of a CI build (2026-11-29), which left /tr without it.
const sans = Instrument_Sans({ subsets: ['latin'], axes: ['wdth'], variable: '--font-instrument-sans' });

export const metadata: Metadata = {
    title: 'Independent films, documentaries and concert recordings, by ticket',
    description: 'youtick is a ticketed screening room for recorded concerts, films and performances. Opening February 2027. Artists can apply now.',
    alternates: {
        canonical: '/',
        languages: { en: '/', tr: '/tr', 'x-default': '/' },
    },
    openGraph: {
        type: 'website',
        url: '/',
        locale: 'en_US',
        alternateLocale: ['tr_TR'],
        title: 'youtick — Ticketed digital screenings',
        description: 'Opening February 2027. Independent films, documentaries and concert recordings, by ticket.',
        images: [{ url: '/hero-concert.webp', width: 1024, height: 1024, alt: 'A concert stage facing a live audience' }],
    },
};

export default function Home() {
    return <LandingPage locale="en" fontClassName={sans.variable} />;
}
