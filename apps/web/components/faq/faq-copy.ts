import type { LandingLocale } from '@/components/landing/landing-copy';

export type FaqLocale = LandingLocale;

export type FaqEntry = {
    id: string;
    question: string;
    /** One paragraph per string. */
    answers: readonly string[];
    details?: { title: string; paragraphs: readonly string[] };
    /** An optional link under the answer. */
    link?: { href: string; label: string };
};

export type RevenueExampleCopy = {
    title: string;
    price: string;
    vat: string;
    card: string;
    youtick: string;
    artist: string;
    note: string;
};

export type FaqCopy = {
    title: string;
    intro: string;
    entries: readonly FaqEntry[];
    /** The worked revenue example, rendered under the entry `artist-share`; `null` on the Turkish page (no figures before counsel, K6). */
    revenue: RevenueExampleCopy | null;
    back: string;
};

export const FAQ_CONTACT = 'contact@youtick.net';

/**
 * The FAQ takes what the landing no longer says (short-copy rewrite, 2026-10-20): the programme, the
 * ticket and its limits, cancelling and refunds, what happens at playback, the artist share and the
 * application. The English page is the full version. The Turkish page is the interim version: no
 * payment, price, refund, card or chain wording until the Turkish counsel opinion (K6, X4), so it has
 * no refund, payment or artist-share entry and names no card or chain.
 */
export const faqCopy: Record<FaqLocale, FaqCopy> = {
    en: {
        title: 'FAQ',
        intro: 'Short answers on tickets, playback and artist applications. The terms and the refund policy are the full rules.',
        entries: [
            {
                id: 'programme',
                question: 'What can I watch?',
                answers: [
                    'Concert recordings, independent films, documentaries, festival selections and special editions. Each work has its own screening page, reached through the link the artist shares. The opening programme will be listed on the home page.',
                ],
            },
            {
                id: 'buying',
                question: 'How do I buy a ticket?',
                answers: [
                    'Open the screening page, sign in and pay by credit or debit card. Check the total, including any VAT, before you pay. Once your ticket is ready, open My tickets and choose Watch.',
                ],
            },
            {
                id: 'ticket',
                question: 'What does a ticket let me do?',
                answers: [
                    'Watch as often as you like while the title is on youtick. Your ticket appears on every device you sign in on. You can watch on up to three devices at a time.',
                    'The ticket is for you alone. It cannot be resold, lent or transferred, and it gives no right to copy, download or show the work in public.',
                ],
                link: { href: '/terms', label: 'Terms' },
            },
            {
                id: 'refunds',
                question: 'Can I cancel or get a refund?',
                answers: [
                    'You can cancel within 14 days of purchase if playback hasn’t started. After playback starts, you can’t cancel because you changed your mind. Technical problems are still covered and your statutory rights are not affected.',
                    'If the video won’t play, email contact@youtick.net with your ticket code and describe the problem to request a refund. If a work is taken down, tickets that were never played are refunded. Refunds go back to the card you paid with.',
                ],
                link: { href: '/refund-policy', label: 'Refund policy' },
            },
            {
                id: 'playback',
                question: 'What happens when I press play?',
                answers: [
                    'We check your ticket. A short ticket code appears on screen while the video plays. If your viewing session ends, you can start again with the same ticket.',
                ],
                details: {
                    title: 'How video and ticket checks work',
                    paragraphs: [
                        'Cloudflare Stream processes, stores and delivers the video. Screen recording cannot be blocked.',
                        'Screenings and tickets are recorded on the NEAR blockchain so we can check each ticket. The record contains no name or email. You can’t trade the ticket.',
                    ],
                },
            },
            {
                id: 'artist-share',
                question: 'How much does an artist receive?',
                answers: [
                    'You set the ticket price for each work. From each ticket, VAT, the card payment cost and a 5% youtick fee on the price before VAT are deducted. The rest is your share, paid out monthly. The rates for your work are confirmed with you in writing before it goes on sale.',
                ],
            },
            {
                id: 'rights',
                question: 'Who holds the rights to a work?',
                answers: [
                    'The artist. You grant YOUTICK LTD a licence to make your work available to ticket holders; the terms describe the licence. We sell the tickets, take card payments through our card payment provider and answer refund requests.',
                ],
                link: { href: '/terms', label: 'Terms' },
            },
            {
                id: 'applying',
                question: 'How do I apply as an artist?',
                answers: [
                    'Enter your name, country, email and type of work. Add a link to a trailer, portfolio, channel or press page. Our team reads every application and replies by email within a few working days.',
                    'Applying doesn’t create an account or commit you to anything. If we decide to work together, you can upload your work, set the price and share your screening page.',
                ],
                link: { href: '/apply', label: 'Apply as an artist' },
            },
            {
                id: 'contact',
                question: 'How do I reach you?',
                answers: [
                    'Write to contact@youtick.net. To report a work, use the report page.',
                ],
                link: { href: '/report', label: 'Report content' },
            },
        ],
        revenue: {
            title: 'Example: one ticket',
            price: 'Ticket price, VAT included',
            vat: 'VAT (25%)',
            card: 'Card payment cost (4% + $0.40)',
            youtick: 'youtick fee (5% of the price before VAT)',
            artist: 'Your share',
            note: 'Approximate costs, for illustration. VAT depends on the viewer’s country and the card cost on the card used.',
        },
        back: 'Back home',
    },
    tr: {
        title: 'Sık sorulan sorular',
        intro: 'Bilet, izleme ve sanatçı başvurusu hakkında kısa yanıtlar.',
        entries: [
            {
                id: 'programme',
                question: 'Neler izleyebilirim?',
                answers: [
                    'Konser kayıtları, bağımsız filmler, belgeseller, festival seçkileri ve özel sürümler. Her eserin kendi gösterim sayfası var; ona sanatçının paylaştığı bağlantıyla ulaşırsın. Açılış programı ana sayfada duyurulacak.',
                ],
            },
            {
                id: 'watching',
                question: 'Nasıl izlerim?',
                answers: [
                    'Biletinin bağlı olduğu hesapla giriş yap. Biletlerim’de eseri bul ve İzle’yi seç. Ardından Oynat’a bas.',
                ],
            },
            {
                id: 'ticket',
                question: 'Biletimle neler yapabilirim?',
                answers: [
                    'Eser youtick’te kaldığı sürece aynı biletle istediğin kadar izleyebilirsin. Biletin, giriş yaptığın her cihazda görünür. Aynı anda en fazla üç cihazda izleyebilirsin.',
                    'Bilet yalnız senindir. Başkasına devredilemez; eseri kopyalama, indirme ya da herkese açık gösterme hakkı vermez.',
                ],
            },
            {
                id: 'playback',
                question: 'Oynat’a bastığımda ne olur?',
                answers: [
                    'Önce biletini kontrol ederiz. Video oynarken ekranda kısa bir bilet kodu görünür. İzleme oturumun sona ererse aynı biletle yeniden oynatabilirsin.',
                ],
                details: {
                    title: 'Video nasıl iletilir ve bilet nasıl doğrulanır?',
                    paragraphs: [
                        'Videoyu Cloudflare Stream işler, saklar ve ekranına ulaştırır. Ekran kaydı engellenemez.',
                        'Biletini doğrulayabilmek için kaydını tutarız. Kayıtta adın veya e-posta adresin yer almaz.',
                    ],
                },
            },
            {
                id: 'rights',
                question: 'Eserimin hakları kimde kalır?',
                answers: [
                    'Sende. Eserini bilet sahiplerine sunması için YOUTICK LTD şirketine lisans verirsin.',
                ],
            },
            {
                id: 'applying',
                question: 'Sanatçı olarak nasıl başvururum?',
                answers: [
                    'Adını, ülkeni, e-posta adresini ve eserin türünü yaz. Fragman, portfolyo, kanal veya basın sayfası bağlantısı ekle. Ekibimiz her başvuruyu okur ve birkaç iş günü içinde e-postayla yanıt verir.',
                    'Başvurunca hesap açılmaz. Herhangi bir taahhütte bulunmazsın. Birlikte çalışmaya karar verirsek eserini yükleyip gösterim sayfanı paylaşabilirsin.',
                ],
                link: { href: '/tr/apply', label: 'Sanatçı olarak başvur' },
            },
            {
                id: 'contact',
                question: 'Size nasıl ulaşırım?',
                answers: [
                    'contact@youtick.net adresine yaz. Bir eserle ilgili bildirim için “İçerik bildir” sayfasını kullan.',
                ],
                link: { href: '/tr/report', label: 'İçerik bildir' },
            },
        ],
        revenue: null,
        back: 'Ana sayfaya dön',
    },
};
