import type { CreatorApplicationError, CreatorWorkType } from '@/lib/creator-application';

export type ApplyLocale = 'en' | 'tr';

export const CREATOR_APPLICATION_CONTACT = 'contact@youtick.net';

export type ApplyCopy = {
    eyebrow: string;
    title: string;
    intro: string;
    fields: {
        contact: string;
        work: string;
        chooseType: string;
        extras: string;
        name: string;
        email: string;
        country: string;
        workLink: string;
        workLinkHint: string;
        workType: string;
        plannedRelease: string;
        plannedReleaseHint: string;
        message: string;
        messageHint: string;
        optional: string;
    };
    workTypes: Record<CreatorWorkType, string>;
    consent: string;
    privacyLink: string;
    assurance: string;
    submit: string;
    sending: string;
    sent: { title: string; body: string };
    unavailable: string;
    errors: Record<CreatorApplicationError, string> & { verification_pending: string };
    back: string;
};

export const applyCopy = {
    en: {
        eyebrow: 'Artist applications',
        title: 'Show your work on youtick',
        intro: 'We open in February 2027. Our team reads every application and replies by email within a few working days.',
        fields: {
            contact: 'Your details',
            work: 'Your work',
            chooseType: 'Choose a type',
            extras: 'Screening plans and notes',
            name: 'Name or artist name',
            email: 'Email',
            country: 'Country',
            workLink: 'Link to your work',
            workLinkHint: 'Use an https:// link to a trailer, portfolio, channel or press page.',
            workType: 'What would you show?',
            plannedRelease: 'Planned first screening',
            plannedReleaseHint: 'For example, a concert film this winter.',
            message: 'Anything else we should know',
            messageHint: 'Up to 2,000 characters.',
            optional: 'optional',
        },
        workTypes: {
            concert: 'Concert recording',
            film: 'Independent film',
            documentary: 'Documentary',
            festival: 'Festival selection',
            other: 'Something else',
        },
        consent: 'youtick may email me about this application. My details are handled as described in the privacy notice.',
        privacyLink: 'Privacy notice (new tab)',
        assurance: 'Applying creates no account and commits you to nothing.',
        submit: 'Send application',
        sending: 'Sending…',
        sent: {
            title: 'Application received',
            body: 'Thank you. Look for our reply by email within a few working days.',
        },
        unavailable: 'The application form is not available at the moment. Instead, email your name, country and a link to your work to',
        errors: {
            invalid_request: 'Please check the fields: every required field must be filled in, and the link must start with https://.',
            consent_required: 'Please tick the box so we can reply to you.',
            verification_failed: 'The security check did not pass. Please try again.',
            verification_pending: 'Waiting for verification. If it stalls, email us at',
            rate_limited: 'Too many attempts. Please wait a minute and try again.',
            unavailable: 'Your application could not be sent. Try again or email us at',
        },
        back: 'Back home',
    },
    tr: {
        eyebrow: 'Sanatçı başvuruları',
        title: 'Eserini youtick’te göster',
        intro: 'Şubat 2027’de açılıyoruz. Ekibimiz her başvuruyu okur ve birkaç iş günü içinde e-postayla dönüş yapar.',
        fields: {
            contact: 'İletişim bilgilerin',
            work: 'Eserin',
            chooseType: 'Eser türünü seç',
            extras: 'Gösterim planı ve notlar',
            name: 'Ad veya sanatçı adı',
            email: 'E-posta',
            country: 'Ülke',
            workLink: 'Eserinin bağlantısı',
            workLinkHint: 'Fragman, portfolyo, kanal veya basın sayfası olabilir. Bağlantı https:// ile başlamalı.',
            workType: 'Ne göstermek istiyorsun?',
            plannedRelease: 'Planladığın ilk gösterim',
            plannedReleaseHint: 'Örneğin, bu kış bir konser filmi.',
            message: 'Eklemek istediğin başka bir şey',
            messageHint: 'En fazla 2.000 karakter.',
            optional: 'isteğe bağlı',
        },
        workTypes: {
            concert: 'Konser kaydı',
            film: 'Bağımsız film',
            documentary: 'Belgesel',
            festival: 'Festival seçkisi',
            other: 'Başka bir şey',
        },
        consent: 'youtick bu başvuruyla ilgili bana e-posta gönderebilir. Bilgilerim gizlilik bildiriminde anlatıldığı şekilde işlenir.',
        privacyLink: 'Gizlilik bildirimi (İngilizce, yeni sekme)',
        assurance: 'Başvuru hesap açmaz ve seni hiçbir şeye bağlamaz.',
        submit: 'Başvuruyu gönder',
        sending: 'Gönderiliyor…',
        sent: {
            title: 'Başvurun alındı',
            body: 'Teşekkürler. Birkaç iş günü içinde e-postanı kontrol et.',
        },
        unavailable: 'Başvuru formu şu anda kullanılamıyor. Bunun yerine adını, ülkeni ve eserine bir bağlantıyı şu adrese gönder:',
        errors: {
            invalid_request: 'Lütfen alanları kontrol et: zorunlu alanların hepsi dolu olmalı ve bağlantı https:// ile başlamalı.',
            consent_required: 'Sana dönebilmemiz için lütfen kutuyu işaretle.',
            verification_failed: 'Güvenlik kontrolü tamamlanamadı. Lütfen tekrar dene.',
            verification_pending: 'Doğrulama bekleniyor. Uzun sürerse bize yazabilirsin.',
            rate_limited: 'Çok fazla deneme yapıldı. Bir dakika bekleyip tekrar dene.',
            unavailable: 'Başvuru gönderilemedi. Tekrar deneyebilir veya bize yazabilirsin.',
        },
        back: 'Ana sayfaya dön',
    },
} as const satisfies Record<ApplyLocale, ApplyCopy>;
