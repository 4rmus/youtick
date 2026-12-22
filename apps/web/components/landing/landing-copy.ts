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
        /** Closing line of the film, with a preferred line break. */
        title: string;
        /** The terms in the viewer's words: one ticket, one work, at home, no subscription. */
        lead: string;
        promo: { watch: string; title: string; close: string; language: string; note: string; error: string; retry: string };
        /** Labels of the button that pauses and resumes the background video. */
        video: { pause: string; play: string };
        /** The text link under the buttons while the opening programme is shown. */
        openingProgrammeLink: string;
        openingArtistsLink: string;
    };
    steps: { title: string; items: readonly LandingFact[] };
    /** What you will find on youtick: one card per kind of work, each with a stock photo and its description. */
    works: {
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
        /** The opening notice (viewers): hero, viewer section and information pages. */
        notify: string;
        /** The artist application: hero and artist section. */
        apply: string;
    };
};

/**
 * The hero and the three steps explain the ticket model before the audience sections. The film
 * illustrates the experience. Only the opening programme can announce actual screenings.
 * Media sources are in media/SOURCES.md. Public copy never names the card payment provider, a rehearsal,
 * beta, test or invitation phase, USDC or crypto, video providers or NEAR. The Turkish layer is the interim version:
 * no payment, price, refund, card or chain wording and no purchase call until the Turkish counsel opinion
 * (K6, X4); what cannot be said is left out, not paraphrased. `shared` is the copy every launch stage renders;
 * the stage overrides stay available but empty.
 */
export const landingCopyLayers = {
    shared: {
        en: {
            nav: {
                sections: [
                    { hash: 'how-it-works', label: 'How it works' },
                    { hash: 'works', label: 'The works' },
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
                title: 'Wherever you are,\nit’s showtime.',
                lead: 'Watch independent films, documentaries and concert recordings directly from the artists.\nOne ticket per title. No subscription.',
                promo: {
                    watch: 'Watch the intro',
                    title: 'Introducing YouTick',
                    close: 'Close film',
                    language: 'English',
                    note: 'The screening in this film is an example. YouTick opens in February 2027.',
                    error: 'The film couldn’t load.',
                    retry: 'Try again',
                },
                video: { pause: 'Pause the background video', play: 'Play the background video' },
                openingProgrammeLink: 'See the opening programme',
                openingArtistsLink: 'See the opening artists',
            },
            steps: {
                title: 'How it works',
                items: [
                    { title: 'Discover a screening', text: 'Follow the artist’s link to explore their film, documentary or concert recording.' },
                    { title: 'Get your ticket', text: 'Your ticket is saved to your account and covers just the title you chose.' },
                    { title: 'Press play', text: 'Watch on your phone, tablet or computer, at home or on the go.' },
                ],
            },
            works: {
                title: 'What you can watch here',
                lead: 'We will list the opening programme on this page.',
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
                        text: 'Stories filmed in the field, from short documentaries to feature length.',
                        alt: 'A camera operator and a second filmmaker work on a riverbank below the mountains.',
                    },
                    {
                        kind: 'concert',
                        title: 'Concert recordings',
                        text: 'Full concerts and live sets, recorded on stage.',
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
                title: 'How many times can I watch?',
                lead: 'Watch the same title as often as you like while it’s on youtick.',
                facts: [
                    { title: 'Paying', text: 'Pay by credit or debit card on the work’s screening page. Check the total, including any VAT, before you pay.' },
                    { title: 'Your devices', text: 'Your ticket appears on every device you sign in on. Watch on up to three devices at a time.' },
                    { title: 'Changing your mind', text: 'You can cancel within 14 days of purchase if playback hasn’t started.' },
                    { title: 'Playback problems', text: 'If the video won’t play, email contact@youtick.net with your ticket code to request a refund.' },
                ],
                note: 'We use your email address for nothing else.',
                alt: 'Friends on a sofa watch a film in a dim living room.',
            },
            artists: {
                eyebrow: 'For artists',
                title: '“Where can we watch it?”',
                lead: 'Give your audience an answer even after the festival or tour ends. Apply now to bring your work to YouTick’s opening programme.',
                facts: [
                    { title: 'Our part', text: 'We take the card payment, handle VAT and answer refund requests.' },
                    {
                        title: 'Your share',
                        text: 'Your share is paid monthly. From each ticket we deduct VAT, the card cost and a 5% youtick fee on the pre-VAT price.',
                    },
                    { title: 'Your rights', text: 'You keep the rights to your work.' },
                    { title: 'Applying', text: 'Send your name, country, email, type of work and a link to it. We reply by email within a few working days.' },
                ],
                note: 'Applying doesn’t create an account or commit you to anything.',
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
                    { hash: 'how-it-works', label: 'Nasıl çalışır?' },
                    { hash: 'works', label: 'Eserler' },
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
                title: 'Sen neredeysen,\ngösterim orada.',
                lead: 'Bağımsız filmler, belgeseller ve konser kayıtları doğrudan sanatçıdan sana geliyor.\nHer eser için tek bilet. Abonelik yok.',
                promo: {
                    watch: 'Tanıtım filmini izle',
                    title: 'YouTick tanıtım filmi',
                    close: 'Filmi kapat',
                    language: 'Türkçe',
                    note: 'Filmdeki gösterim bir örnektir. YouTick Şubat 2027’de açılıyor.',
                    error: 'Film yüklenemedi.',
                    retry: 'Tekrar dene',
                },
                video: { pause: 'Arka plan videosunu durdur', play: 'Arka plan videosunu oynat' },
                openingProgrammeLink: 'Açılış programına göz at',
                openingArtistsLink: 'Açılış sanatçılarına göz at',
            },
            steps: {
                title: 'Nasıl çalışır?',
                items: [
                    { title: 'Gösterimi keşfet', text: 'Sanatçının paylaştığı sayfada filmi, belgeseli veya konser kaydını incele.' },
                    { title: 'Biletin hesabında', text: 'Seçtiğin eserin bileti hesabına eklenir. Her izleyişinde aynı bileti kullanırsın.' },
                    { title: 'İstediğin yerde izle', text: 'Evde ya da yolda, telefonundan, tabletinden veya bilgisayarından izle.' },
                ],
            },
            works: {
                title: 'Neler izleyebilirsin?',
                lead: 'Açılış programını bu sayfada duyuracağız.',
                items: [
                    {
                        kind: 'film',
                        title: 'Bağımsız filmler',
                        text: 'Bağımsız yönetmenlerin kısa ve uzun metrajlı filmleri. Festival gösterimlerini tamamlayanlar da burada.',
                        alt: 'Bir film ekibi üyesi, kameranın önünde klaket tutuyor.',
                    },
                    {
                        kind: 'documentary',
                        title: 'Belgeseller',
                        text: 'Kısa ve uzun metrajlı belgesellerle sahadan hikâyeler.',
                        alt: 'Bir kameraman ve bir ekip arkadaşı, dağların eteğinde bir nehir kıyısında çalışıyor.',
                    },
                    {
                        kind: 'concert',
                        title: 'Konser kayıtları',
                        text: 'Sahnede kaydedilmiş konserler ve canlı setler.',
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
                title: 'Biletimle kaç kez izleyebilirim?',
                lead: 'Eser yayındayken aynı biletle istediğin kadar izleyebilirsin.',
                facts: [
                    { title: 'Cihazların', text: 'Biletin, giriş yaptığın her cihazda görünür. Aynı anda en fazla üç cihazda izleyebilirsin.' },
                    { title: 'İzlemeye başlamak için', text: 'Gösterim sayfasını aç ve biletinin bağlı olduğu hesapla giriş yap.' },
                    { title: 'Sana özel', text: 'Biletini başkasına devredemezsin. Video oynarken ekranda kısa bir bilet kodu görünür.' },
                    { title: 'Yardım', text: 'Sorun yaşarsan contact@youtick.net adresine yazabilirsin.' },
                ],
                note: 'E-posta adresini başka hiçbir amaçla kullanmayız.',
                alt: 'Arkadaşlar loş bir oturma odasında kanepede film izliyor.',
            },
            artists: {
                eyebrow: 'Sanatçılar için',
                title: '“Nereden izleyebiliriz?”',
                lead: 'Festival ya da turne bittiğinde de bu soruya bir yanıtın olsun. YouTick’in açılış programı için şimdiden başvurabilirsin.',
                facts: [
                    { title: 'Kimler için', text: 'Bağımsız film yönetmenleri, belgeselciler ve konserini kaydetmiş müzisyenler ya da gruplar.' },
                    { title: 'Hakların', text: 'Eserinin hakları sende kalır.' },
                    {
                        title: 'Başvuru',
                        text: 'Adını, ülkeni, e-posta adresini, eserin türünü ve bağlantısını gönder. Birkaç iş günü içinde e-postayla yanıt veririz.',
                    },
                    { title: 'Sonrası', text: 'Birlikte çalışmaya karar verirsek eserini yükleyebilirsin.' },
                ],
                note: 'Başvurunca hesap açılmaz. Herhangi bir taahhütte bulunmazsın.',
                alt: 'Bir kurgucu, masaüstü bilgisayarda bir film üzerinde çalışıyor.',
            },
            footer: {
                description: 'youtick’i İngiltere ve Galler’de kayıtlı YOUTICK LTD işletir (şirket numarası 17290900).',
                faq: 'Sık sorulan sorular',
                terms: 'Koşullar (İngilizce)',
                refund: null,
                privacy: 'Gizlilik (İngilizce)',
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
