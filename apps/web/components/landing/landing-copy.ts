import type { LaunchStage } from '@/lib/constants';
import type { OpeningProgrammeMode, OpeningWorkType } from './opening-programme';

export type LandingLocale = 'en' | 'tr';

/** One answer in an audience panel: a short heading and one or two sentences. */
export type LandingFact = { title: string; text: string };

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
        /** Two sentences: what the artist does, then what the viewer does. */
        title: string;
        /** What is shown here and on what terms. */
        lead: string;
        /** One line under each hero button, saying who it is for or what follows. */
        hints: { notify: string; apply: string };
        /** The text link under the buttons while the opening programme is shown. */
        openingProgrammeLink: string;
        openingArtistsLink: string;
    };
    /**
     * The labelled template of a screening page beside the hero. It is decorative (aria-hidden); the
     * caption and the copy around it carry the meaning. Placeholders only: no work, artist or price.
     * Its player frame is where a promo video can later play.
     */
    template: {
        caption: string;
        url: string;
        account: string;
        kind: string;
        title: string;
        artist: string;
        code: string;
        time: string;
        terms: readonly string[];
        /** `pay` shows the checkout box (English); `owned` shows a ticket already on the account (interim Turkish page). */
        ticket: { mode: 'pay' | 'owned'; label: string; value: string; line: string; action: string; note: string };
        pins: { url: string; frame: string; ticket: string };
    };
    /** How a work gets from the artist to the viewer: three stops, each with a small template of the real screen. */
    how: {
        eyebrow: string;
        title: string;
        side: string;
        labels: { artist: string; viewer: string };
        /** Each caption is one sentence: `lead` is set in bold, `rest` follows it. */
        steps: readonly { who: 'artist' | 'viewer'; lead: string; rest: string }[];
        upload: {
            title: string;
            status: string;
            fields: readonly { label: string; value: string; tone: 'done' | 'text' | 'placeholder' }[];
            published: string;
            link: string;
        };
        share: {
            newsletter: { meta: string; subject: string; link: string };
            message: { meta: string; text: string; card: string };
            profile: { meta: string; button: string };
        };
        watch: { kind: string; title: string; code: string; time: string; note: string };
    };
    openingProgramme: {
        eyebrow: string;
        programme: { title: string; description: string };
        artists: { title: string; description: string };
        workTypes: Record<OpeningWorkType, string>;
        screeningPage: string;
    };
    /** The viewer panel: the returning visitor's questions, answered in order. */
    viewers: { eyebrow: string; title: string; lead: string; facts: readonly LandingFact[]; note: string };
    /** The artist panel: their situation, then what we do, what they keep and how to apply. */
    artists: { eyebrow: string; title: string; lead: string; facts: readonly LandingFact[]; note: string };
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
        /** The opening notice (viewers): hero, viewer panel and navbar. */
        notify: string;
        /** The artist application: hero and artist panel. */
        apply: string;
    };
};

/**
 * Landing copy (rewrite of 2026-11-28; the owner rejected the context, the telling and the design of the
 * previous page). The page tells one story for both readers: an artist shares the link to a finished
 * film or concert recording, a viewer watches it with a ticket. The hero says it in two sentences beside
 * a labelled template of a screening page; "How it works" follows the link from the artist to the viewer
 * with a template of each real screen; one panel answers the returning viewer, one answers the artist.
 * Every sentence speaks to one reader about their situation or a decision, never about mechanism. Facts
 * come from the FAQ, the terms and the owner's decisions; nothing is invented (no works, artists, prices,
 * counts or quotes). Public copy never names the card payment provider, a rehearsal, beta, test or
 * invitation phase, USDC or crypto, Livepeer or NEAR. The Turkish layer is the interim version: no payment,
 * price, refund, card or chain wording and no purchase call until the Turkish counsel opinion (K6, X4);
 * what cannot be said is left out, not paraphrased, and the Turkish template shows a ticket already on the
 * account instead of a checkout. `shared` is the copy every launch stage renders; the stage overrides stay
 * available but empty.
 */
export const landingCopyLayers = {
    shared: {
        en: {
            nav: {
                sections: [
                    { hash: 'how', label: 'How it works' },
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
                title: 'An artist shares a link to their film or concert recording. You buy a ticket and watch it at home.',
                lead: 'On youtick, independent films, documentaries and concert recordings are shown by ticket. Each work is released by the artist who made it, and there is no subscription.',
                hints: {
                    notify: 'We write to you once, when it opens.',
                    apply: 'For filmmakers, documentary makers and musicians.',
                },
                openingProgrammeLink: 'See the opening programme',
                openingArtistsLink: 'See the opening artists',
            },
            template: {
                caption: 'Template of a screening page',
                url: 'Screening link',
                account: 'Sign in',
                kind: 'Film',
                title: 'Your film’s title',
                artist: 'Artist name',
                code: 'youtick · ABCD-1234',
                time: '00:00:00',
                terms: ['Watch when you like', 'Up to three devices at a time', 'Valid while the work is on youtick'],
                ticket: {
                    mode: 'pay',
                    label: 'Ticket',
                    value: 'Ticket price',
                    line: 'I understand my 14-day right to cancel ends when I press play.',
                    action: 'Pay by card',
                    note: 'One ticket, for this work only.',
                },
                pins: { url: 'The link the artist shares', frame: 'The work plays here', ticket: 'Set by the artist' },
            },
            how: {
                eyebrow: 'How it works',
                title: 'How a work gets from the artist to you',
                side: 'You start from the artist’s link. There is no catalogue to browse first.',
                labels: { artist: 'Artist', viewer: 'Viewer' },
                steps: [
                    { who: 'artist', lead: 'The artist uploads the finished recording,', rest: 'sets the ticket price and gets the link to its screening page.' },
                    { who: 'artist', lead: 'The artist sends the link', rest: 'where their audience already follows them: a newsletter, a message, a profile.' },
                    { who: 'viewer', lead: 'You open the link,', rest: 'pay by card and watch in your browser, tonight or next month.' },
                ],
                upload: {
                    title: 'Upload a screening',
                    status: 'Published',
                    fields: [
                        { label: 'Video file', value: 'your-recording.mov', tone: 'done' },
                        { label: 'Title', value: 'Your film’s title', tone: 'text' },
                        { label: 'Ticket price', value: 'You set it', tone: 'placeholder' },
                    ],
                    published: 'Your screening is published',
                    link: 'Screening link',
                },
                share: {
                    newsletter: { meta: 'Newsletter · Artist name', subject: 'Your film’s title is out', link: 'Screening link' },
                    message: { meta: 'Message', text: 'It’s out. You can watch it here:', card: 'Your film’s title' },
                    profile: { meta: 'Profile link', button: 'Watch the film' },
                },
                watch: {
                    kind: 'Film',
                    title: 'Your film’s title',
                    code: 'youtick · ABCD-1234',
                    time: '00:12:48',
                    note: 'Your ticket code is shown over the video while it plays.',
                },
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
                title: 'You followed an artist’s link, or you heard the name youtick.',
                lead: 'You pay for one work, not a subscription, and the ticket stays on your account.',
                facts: [
                    {
                        title: 'What you find here',
                        text: 'Independent films, documentaries and concert recordings. You reach each one through its artist’s link, and we will list the opening programme here.',
                    },
                    { title: 'Paying', text: 'Pay by credit or debit card on the work’s screening page. The price includes VAT where it applies.' },
                    { title: 'Watching', text: 'Watch when you like, on up to three devices at a time. The ticket stays valid while the work is on youtick.' },
                    { title: 'Changing your mind', text: 'Cancel within 14 days if you have not pressed play. Technical problems are refunded.' },
                ],
                note: 'We use your email address for nothing else.',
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
                    { hash: 'how', label: 'Nasıl işler' },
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
                // Non-breaking spaces keep "ya da" and "Sen biletinle" together on one line.
                title: 'Sanatçı, filminin ya\u00a0da konser kaydının bağlantısını paylaşır. Sen\u00a0biletinle evinde izlersin.',
                lead: 'youtick’te bağımsız filmler, belgeseller ve konser kayıtları biletle izlenir. Her eseri onu yapan sanatçı yayınlar; abonelik yoktur.',
                hints: {
                    notify: 'Açıldığında sana bir kez yazarız.',
                    apply: 'Yönetmenler, belgeselciler ve müzisyenler için.',
                },
                openingProgrammeLink: 'Açılış programına göz at',
                openingArtistsLink: 'Açılış sanatçılarına göz at',
            },
            template: {
                caption: 'Gösterim sayfası şablonu',
                url: 'Gösterim bağlantısı',
                account: 'Giriş yapıldı',
                kind: 'Film',
                title: 'Filminin adı',
                artist: 'Sanatçı adı',
                code: 'youtick · ABCD-1234',
                time: '00:00:00',
                terms: ['Dilediğin zaman izle', 'Aynı anda üç cihaza kadar', 'Eser youtick’te kaldıkça geçerli'],
                ticket: {
                    mode: 'owned',
                    label: 'Bilet',
                    value: 'Hesabında',
                    line: 'Bilet sana özeldir; başkasına devredilemez.',
                    action: 'Oynat',
                    note: 'Giriş yaptığın her cihazda görünür.',
                },
                pins: { url: 'Sanatçının paylaştığı bağlantı', frame: 'Eser burada oynar', ticket: 'Hesabına bağlanır' },
            },
            how: {
                eyebrow: 'Nasıl işler',
                title: 'Bir eser sanatçıdan sana nasıl ulaşır',
                side: 'Sanatçının paylaştığı bağlantıdan başlarsın; önce bir katalogda gezinmen gerekmez.',
                labels: { artist: 'Sanatçı', viewer: 'İzleyici' },
                steps: [
                    { who: 'artist', lead: 'Sanatçı bitmiş kaydını yükler', rest: 've gösterim sayfasının bağlantısını alır.' },
                    { who: 'artist', lead: 'Sanatçı bağlantıyı paylaşır:', rest: 'izleyicileri onu nerede takip ediyorsa orada; bülteninde, bir mesajda ya da profilinde.' },
                    { who: 'viewer', lead: 'Bağlantıyı açıp giriş yaparsın;', rest: 'biletin hesabına bağlanır, tarayıcında dilediğin zaman izlersin.' },
                ],
                upload: {
                    title: 'Gösterim yükle',
                    status: 'Yayında',
                    fields: [
                        { label: 'Video dosyası', value: 'kaydin.mov', tone: 'done' },
                        { label: 'Başlık', value: 'Filminin adı', tone: 'text' },
                    ],
                    published: 'Gösterimin yayında',
                    link: 'Gösterim bağlantısı',
                },
                share: {
                    newsletter: { meta: 'Bülten · Sanatçı adı', subject: 'Filminin adı yayında', link: 'Gösterim bağlantısı' },
                    message: { meta: 'Mesaj', text: 'Yayında, buradan izleyebilirsin:', card: 'Filminin adı' },
                    profile: { meta: 'Profil bağlantısı', button: 'Filmi izle' },
                },
                watch: {
                    kind: 'Film',
                    title: 'Filminin adı',
                    code: 'youtick · ABCD-1234',
                    time: '00:12:48',
                    note: 'Video oynarken bilet kodun görüntünün üzerinde görünür.',
                },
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
                title: 'Bir sanatçının bağlantısından geldin ya da youtick adını bir yerde duydun.',
                lead: 'Burada abonelik yok. Bilet tek bir esere aittir ve hesabında durur.',
                facts: [
                    {
                        title: 'Burada ne var',
                        text: 'Bağımsız filmler, belgeseller ve konser kayıtları. Her esere sanatçısının paylaştığı bağlantıdan ulaşırsın; açılış programını burada duyuracağız.',
                    },
                    { title: 'Biletin', text: 'Biletin, eserin gösterim sayfasında hesabına bağlanır ve giriş yaptığın her cihazda görünür. Bilet sana özeldir; başkasına devredilemez.' },
                    { title: 'İzlemek', text: 'Dilediğin zaman, aynı anda üç cihaza kadar izlersin. Bilet, eser youtick’te kaldığı sürece geçerlidir.' },
                    { title: 'Kim işletiyor', text: 'youtick’i İngiltere ve Galler’de kayıtlı YOUTICK LTD işletir. Bir sorunda contact@youtick.net adresine yazabilirsin.' },
                ],
                note: 'E-posta adresini başka hiçbir amaçla kullanmayız.',
            },
            artists: {
                eyebrow: 'Sanatçılar için',
                title: 'Bir film, belgesel ya\u00a0da konser kaydını bitirdin ve seni takip eden bir kitlen var.',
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
