import type { Metadata } from 'next';
import { LandingPage } from '@/components/landing/LandingPage';
import poster from '@/components/landing/media/hero-poster.jpg';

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
        title: 'YouTick — Sen neredeysen, gösterim orada.',
        description: 'Bağımsız filmler, belgeseller ve konser kayıtları. Her eser için tek bilet. Abonelik yok. Şubat 2027’de açılıyor.',
        images: [{ url: poster.src, width: poster.width, height: poster.height, alt: 'Bir şarkıcı mikrofonu seyircilere uzatıyor.' }],
    },
};

export default function TurkishHome() {
    return <LandingPage locale="tr" />;
}
