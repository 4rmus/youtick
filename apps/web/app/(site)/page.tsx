import type { Metadata } from 'next';
import { LandingPage } from '@/components/landing/LandingPage';
import poster from '@/components/landing/media/hero-poster.jpg';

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
        title: 'YouTick — Wherever you are, it’s showtime.',
        description: 'Independent films, documentaries and concert recordings. One ticket per title. No subscription. Opening February 2027.',
        images: [{ url: poster.src, width: poster.width, height: poster.height, alt: 'A singer holds a microphone out to the crowd.' }],
    },
};

export default function Home() {
    return <LandingPage locale="en" />;
}
