import type { LaunchStage } from '@/lib/constants';
import type { OpeningProgrammeMode, OpeningWorkType } from './opening-programme';

export type LandingLocale = 'en' | 'tr';

/** One answer in an audience section: a short heading and one or two sentences. */
export type LandingFact = { title: string; text: string };

/** The kinds of work the landing shows with a photo each; the photos illustrate, they are not works on youtick. */
export type LandingWorkKind = 'film' | 'documentary' | 'concert';

export type LandingCopy = {
    nav: {
        /** In-page anchors of the landing navigation, in display order. */
        sections: readonly { hash: string; label: string }[];
        /** Added in front of the sections while the opening programme is shown. */
        openingProgramme: string;
        openingArtists: string;
        /** The navbar link to the same page in the other language: full label, and the short one for phones. */
        language: { label: string; short: string };
        connect: string;
    };
    hero: {
        badge: string;
        /** One sentence: what you watch here and where it comes from. */
        title: string;
        /** The terms in the viewer's words: one ticket, one work, at home, no subscription. */
        lead: string;
        /** One line under each hero button, saying who it is for or what follows. */
        hints: { notify: string; apply: string };
        /** Labels of the button that pauses and resumes the background video. */
        video: { pause: string; play: string };
        /** The text link under the buttons while the opening programme is shown. */
        openingProgrammeLink: string;
        openingArtistsLink: string;
    };
    /** What you will find on youtick: one card per kind of work, each with a stock photo and its description. */
    works: {
        eyebrow: string;
        title: string;
        lead: string;
        items: readonly { kind: LandingWorkKind; title: string; text: string; alt: string }[];
    };
    openingProgramme: {
        eyebrow: string;
        programme: { title: string; description: string };
        artists: { title: string; description: string };
        workTypes: Record<OpeningWorkType, string>;
        screeningPage: string;
    };
    /** The viewer section: how watching works, answered for the visitor who comes back to the root page. */
    viewers: { eyebrow: string; title: string; lead: string; facts: readonly LandingFact[]; note: string; alt: string };
    /** The artist section: their situation, then what we do, what they keep and how to apply. */
    artists: { eyebrow: string; title: string; lead: string; facts: readonly LandingFact[]; note: string; alt: string };
    footer: {
        description: string;
        faq: string;
        terms: string;
        /** `null` on the Turkish page until the Turkish refund wording clears counsel. */
        refund: string | null;
        privacy: string;
        report: string;
        support: string;
    };
    ctas: {
        /** The opening notice (viewers): hero, viewer section and navbar. */
        notify: string;
        /** The artist application: hero and artist section. */
        apply: string;
    };
};

/**
 * Landing copy (third telling, 2026-11-29). The owner rejected a page built on link mechanics ("an artist
 * shares a link": every app does that) and placeholder templates, and asked for real imagery. The page now
 * says what youtick is for in one sentence: independent films, documentaries and concert recordings, straight
 * from the people who made them, one ticket for one work, watched at home. A muted stock concert video sits
 * behind the hero; three photo cards show the kinds of work; one section answers the viewer and one the
 * artist, each beside a photo. The photos and video are licensed stock that illustrate (components/landing/
 * media/SOURCES.md); no caption presents them as works on youtick. Every fact comes from the FAQ, the terms or
 * an owner decision; nothing is invented. Public copy never names the card payment provider, a rehearsal,
 * beta, test or invitation phase, USDC or crypto, Livepeer or NEAR. The Turkish layer is the interim version:
 * no payment, price, refund, card or chain wording and no purchase call until the Turkish counsel opinion
 * (K6, X4); what cannot be said is left out, not paraphrased. `shared` is the copy every launch stage renders;
 * the stage overrides stay available but empty.
 */
export const landingCopyLayers = {
    shared: {
        en: {
            nav: {
                sections: [
                    { hash: 'works', label: 'What’s on youtick' },
                    { hash: 'viewers', label: 'For viewers' },
                    { hash: 'artists', label: 'For artists' },
                ],
                openingProgramme: 'Opening programme',
                openingArtists: 'Opening artists',
                language: { label: 'Türkçe', short: 'TR' },
                connect: 'Connect',
            },
            hero: {
                badge: 'Opening February 2027',
                title: 'Independent films, documentaries and concert recordings, straight from the people who made them.',
                lead: 'One ticket for one work. Watch it at home when you like, with no subscription.',
                hints: {
                    notify: 'We write to you once, when it opens.',
                    apply: 'For filmmakers, documentary makers and musicians.',
                },
                video: { pause: 'Pause the background video', play: 'Play the background video' },
                openingProgrammeLink: 'See the opening programme',
                openingArtistsLink: 'See the opening artists',
            },
            works: {
                eyebrow: 'What’s on youtick',
                title: 'Work that independent artists release themselves',
                lead: 'Each work is put on youtick by the people who made it. You choose the one you want to see.',
                items: [
                    {
                        kind: 'film',
                        title: 'Independent films',
                        text: 'Features and shorts by independent directors, including films after their festival run.',
                        alt: 'A crew member holds a clapperboard in front of a film camera.',
                    },
                    {
                        kind: 'documentary',
                        title: 'Documentaries',
                        text: 'Stories filmed in the field and released by the people who shot them.',
                        alt: 'A camera operator films beside a lake below the mountains.',
                    },
                    {
                        kind: 'concert',
                        title: 'Concert recordings',
                        text: 'Concerts and live sets, recorded and released by the musicians themselves.',
                        alt: 'A band plays on a lit stage in front of a crowd at night.',
                    },
                ],
            },
            openingProgramme: {
                eyebrow: 'February 2027',
                programme: {
                    title: 'Opening programme',
                    description: 'youtick opens in February 2027 with these works.',
                },
                artists: {
                    title: 'Opening artists',
                    description: 'youtick opens with work by these artists.',
                },
                workTypes: {
                    concert: 'Concert recording',
                    film: 'Film',
                    documentary: 'Documentary',
                    festival: 'Festival selection',
                    special: 'Special edition',
                },
                screeningPage: 'Screening page',
            },
            viewers: {
                eyebrow: 'For viewers',
                title: 'Watch at home, when you like',
                lead: 'You pay for one work, not a subscription, and the ticket stays on your account.',
                facts: [
                    { title: 'Paying', text: 'Pay by credit or debit card on the work’s screening page. The price includes VAT where it applies.' },
                    { title: 'Watching', text: 'Watch when you like, on up to three devices at a time. The ticket stays valid while the work is on youtick.' },
                    { title: 'Changing your mind', text: 'Cancel within 14 days if you have not pressed play. Technical problems are refunded.' },
                    { title: 'Finding a work', text: 'Artists announce their works to their own audience, and we will list the opening programme here.' },
                ],
                note: 'We use your email address for nothing else.',
                alt: 'Friends on a sofa watch a film in a dim living room.',
            },
            artists: {
                eyebrow: 'For artists',
                title: 'You finished a film, a documentary or a concert recording, and people follow your work.',
                lead: 'Your festival run is over or your tour has ended, and people ask where they can see it. Show it to them by ticket, without building a shop or asking anyone to subscribe.',
                facts: [
                    { title: 'Our part', text: 'We take the card payment, handle VAT and answer refund requests.' },
                    {
                        title: 'Your share',
                        text: 'Your share is paid monthly. From each ticket we deduct VAT, the card cost and a 5% youtick fee on the pre-VAT price.',
                    },
                    { title: 'Your rights', text: 'You keep the rights to your work.' },
                    { title: 'Applying', text: 'Send your name, email, country, a link to the work and its kind. We reply by email within a few working days.' },
                ],
                note: 'Applying opens no account and commits you to nothing.',
                alt: 'A video editor works on a film at a desktop computer.',
            },
            footer: {
                description: 'youtick is run by YOUTICK LTD, registered in England and Wales, company number 17290900.',
                faq: 'FAQ',
                terms: 'Terms',
                refund: 'Refund policy',
                privacy: 'Privacy',
                report: 'Report content',
                support: 'contact@youtick.net',
            },
            ctas: {
                notify: 'Notify me when it opens',
                apply: 'Apply as an artist',
            },
        },
        tr: {
            nav: {
                sections: [
                    { hash: 'works', label: 'youtick’te neler var' },
                    { hash: 'viewers', label: 'İzleyiciler için' },
                    { hash: 'artists', label: 'Sanatçılar için' },
                ],
                openingProgramme: 'Açılış programı',
                openingArtists: 'Açılış sanatçıları',
                language: { label: 'English', short: 'EN' },
                connect: 'Bağlan',
            },
            hero: {
                badge: 'Şubat 2027’de açılıyor',
                // The non-breaking space keeps "onları yapanlardan" on one line.
                title: 'Bağımsız filmler, belgeseller ve konser kayıtları, doğrudan onları yapanlardan.',
                lead: 'Her eser için tek bilet. Evinde, dilediğin zaman izle; abonelik yok.',
                hints: {
                    notify: 'Açıldığında sana bir kez yazarız.',
                    apply: 'Yönetmenler, belgeselciler ve müzisyenler için.',
                },
                video: { pause: 'Arka plan videosunu durdur', play: 'Arka plan videosunu oynat' },
                openingProgrammeLink: 'Açılış programına göz at',
                openingArtistsLink: 'Açılış sanatçılarına göz at',
            },
            works: {
                eyebrow: 'youtick’te neler var',
                title: 'Bağımsız sanatçıların kendi yayınladığı eserler',
                lead: 'Her eseri youtick’e onu yapanlar koyar. Sen izlemek istediğini seçersin.',
                items: [
                    {
                        kind: 'film',
                        title: 'Bağımsız filmler',
                        text: 'Bağımsız yönetmenlerin uzun ve kısa filmleri; festival yolculuğunu tamamlamış filmler de dahil.',
                        alt: 'Bir film ekibi üyesi, kameranın önünde klaket tutuyor.',
                    },
                    {
                        kind: 'documentary',
                        title: 'Belgeseller',
                        text: 'Sahada çekilmiş, onları çekenlerin yayınladığı hikâyeler.',
                        alt: 'Bir kameraman, dağların eteğindeki bir göl kıyısında çekim yapıyor.',
                    },
                    {
                        kind: 'concert',
                        title: 'Konser kayıtları',
                        text: 'Müzisyenlerin kendi kaydedip yayınladığı konserler ve sahne performansları.',
                        alt: 'Bir grup, gece ışıklı bir sahnede kalabalığa çalıyor.',
                    },
                ],
            },
            openingProgramme: {
                eyebrow: 'Şubat 2027',
                programme: {
                    title: 'Açılış programı',
                    description: 'youtick Şubat 2027’de bu eserlerle açılıyor.',
                },
                artists: {
                    title: 'Açılış sanatçıları',
                    description: 'youtick bu sanatçıların eserleriyle açılıyor.',
                },
                workTypes: {
                    concert: 'Konser kaydı',
                    film: 'Film',
                    documentary: 'Belgesel',
                    festival: 'Festival seçkisi',
                    special: 'Özel sürüm',
                },
                screeningPage: 'Gösterim sayfası',
            },
            viewers: {
                eyebrow: 'İzleyiciler için',
                title: 'Evinde, dilediğin zaman izle',
                lead: 'Burada abonelik yok. Bilet tek bir esere aittir ve hesabında durur.',
                facts: [
                    { title: 'Eserleri bulmak', text: 'Sanatçılar eserlerini kendi izleyicilerine duyurur; açılış programını burada duyuracağız.' },
                    { title: 'Biletin', text: 'Biletin, eserin gösterim sayfasında hesabına bağlanır ve giriş yaptığın her cihazda görünür. Bilet sana özeldir; başkasına devredilemez.' },
                    { title: 'İzlemek', text: 'Dilediğin zaman, aynı anda üç cihaza kadar izlersin. Bilet, eser youtick’te kaldığı sürece geçerlidir.' },
                    { title: 'Kim işletiyor', text: 'youtick’i İngiltere ve Galler’de kayıtlı YOUTICK LTD işletir. Bir sorunda contact@youtick.net adresine yazabilirsin.' },
                ],
                note: 'E-posta adresini başka hiçbir amaçla kullanmayız.',
                alt: 'Arkadaşlar loş bir oturma odasında kanepede film izliyor.',
            },
            artists: {
                eyebrow: 'Sanatçılar için',
                title: 'Bir film, belgesel ya da konser kaydını bitirdin ve seni takip eden bir kitlen var.',
                lead: 'Festival gösterimlerin bitti ya da turnen sona erdi; insanlar hâlâ nerede izleyebileceklerini soruyor. Eserini burada biletli bir gösterim olarak yayınla; mağaza kurman da abonelik açman da gerekmez.',
                facts: [
                    { title: 'Kimler için', text: 'Bağımsız film yönetmenleri, belgeselciler ve konserini kaydetmiş müzisyenler ya da gruplar.' },
                    { title: 'Hakların', text: 'Eserinin hakları sende kalır.' },
                    {
                        title: 'Başvuru',
                        text: 'Adını, e-postanı, ülkeni, eserine bir bağlantıyı ve eserin türünü gönder. Birkaç iş günü içinde e-postayla dönüş yaparız.',
                    },
                    { title: 'Sonrası', text: 'Birlikte çalışmaya karar verirsek hesabını yüklemeye açarız.' },
                ],
                note: 'Başvuru hesap açmaz ve seni hiçbir şeye bağlamaz.',
                alt: 'Bir kurgucu, masaüstü bilgisayarda bir film üzerinde çalışıyor.',
            },
            footer: {
                description: 'youtick’i İngiltere ve Galler’de kayıtlı YOUTICK LTD işletir (şirket numarası 17290900).',
                faq: 'Sık sorulan sorular',
                terms: 'Koşullar',
                refund: null,
                privacy: 'Gizlilik',
                report: 'İçerik bildir',
                support: 'contact@youtick.net',
            },
            ctas: {
                notify: 'Açılıştan haberdar ol',
                apply: 'Sanatçı olarak başvur',
            },
        },
    } as const satisfies Record<LandingLocale, LandingCopy>,
    // Stage overrides stay available but empty: no stage wording or stage-specific claim is public.
    gala: { en: {}, tr: {} } as const satisfies Record<LandingLocale, LandingCopyOverride>,
    vizyon: { en: {}, tr: {} } as const satisfies Record<LandingLocale, LandingCopyOverride>,
};

type DeepPartial<T> = T extends readonly (infer U)[]
    ? readonly U[]
    : T extends object
        ? { [K in keyof T]?: DeepPartial<T[K]> }
        : T;

/** A stage layer: any subset of the copy; arrays replace the shared value whole. */
export type LandingCopyOverride = DeepPartial<LandingCopy>;

function mergeCopy<T>(base: T, override: DeepPartial<T> | undefined): T {
    if (override === undefined) return base;
    if (override === null || typeof override !== 'object' || Array.isArray(override)) return override as T;
    if (base === null || typeof base !== 'object' || Array.isArray(base)) return override as T;
    const merged: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
        merged[key] = mergeCopy((base as Record<string, unknown>)[key], value as never);
    }
    return merged as T;
}

/** The complete copy of one locale at one launch stage; `prova` is the shared layer itself. */
export function getLandingCopy(locale: LandingLocale, stage: LaunchStage = 'prova'): LandingCopy {
    const shared: LandingCopy = landingCopyLayers.shared[locale];
    if (stage === 'prova') return shared;
    return mergeCopy(shared, landingCopyLayers[stage][locale]);
}

/** The shared layer. Stage-aware callers use `getLandingCopy` with `LAUNCH_STAGE`. */
export const landingCopy: Record<LandingLocale, LandingCopy> = landingCopyLayers.shared;

/** The creator application page for each landing locale. */
export function creatorApplyHref(locale: LandingLocale): string {
    return locale === 'tr' ? '/tr/apply' : '/apply';
}

/** The opening-notice sign-up page for each landing locale. */
export function openingNoticeHref(locale: LandingLocale): string {
    return locale === 'tr' ? '/tr/notify' : '/notify';
}

/** The FAQ page for each landing locale. */
export function faqHref(locale: LandingLocale): string {
    return locale === 'tr' ? '/tr/faq' : '/faq';
}

export function landingHomeHref(locale: LandingLocale): string {
    return locale === 'tr' ? '/tr' : '/';
}

export type LandingCtas = {
    primary: { label: string; href: string };
    secondary: { label: string; href: string };
};

/** The hero calls to action: the opening notice for viewers, the application for artists. */
export function getLandingCtas(locale: LandingLocale, stage: LaunchStage = 'prova'): LandingCtas {
    const copy = getLandingCopy(locale, stage).ctas;
    return {
        primary: { label: copy.notify, href: openingNoticeHref(locale) },
        secondary: { label: copy.apply, href: creatorApplyHref(locale) },
    };
}

/** The navigation links: the opening programme comes first while it is shown. */
export function landingNavSections(copy: LandingCopy, mode: OpeningProgrammeMode): readonly { hash: string; label: string }[] {
    if (mode === 'hidden') return copy.nav.sections;
    const label = mode === 'programme' ? copy.nav.openingProgramme : copy.nav.openingArtists;
    return [{ hash: 'opening-programme', label }, ...copy.nav.sections];
}

/** The hero text link under the buttons; `null` while the opening programme is hidden. */
export function heroProgrammeLink(copy: LandingCopy, mode: OpeningProgrammeMode): { label: string; hash: string } | null {
    if (mode === 'programme') return { label: copy.hero.openingProgrammeLink, hash: 'opening-programme' };
    if (mode === 'artists') return { label: copy.hero.openingArtistsLink, hash: 'opening-programme' };
    return null;
}
