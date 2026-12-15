import type { OpeningNoticeError } from '@/lib/opening-notice';

export type NotifyLocale = 'en' | 'tr';

export const OPENING_NOTICE_CONTACT = 'contact@youtick.net';

export type NotifyCopy = {
    eyebrow: string;
    title: string;
    intro: string;
    email: string;
    consent: string;
    privacyLink: string;
    submit: string;
    sending: string;
    sent: { title: string; body: string };
    unavailable: string;
    verificationFailed: string;
    errors: Record<OpeningNoticeError, string> & { verification_pending: string };
    back: string;
};

export const notifyCopy = {
    en: {
        eyebrow: 'February 2027',
        title: 'Get an email when youtick opens',
        intro: 'We’ll email you once when we open. We use your address only for this notice and we delete it 30 days after the opening.',
        email: 'Email',
        consent: 'Email me once when youtick opens. I can withdraw this at any time by writing to contact@youtick.net.',
        privacyLink: 'Privacy notice (new tab)',
        submit: 'Notify me',
        sending: 'Sending…',
        sent: {
            title: 'Thank you',
            body: 'We will write to you once, when youtick opens.',
        },
        unavailable: 'Email us “Notify me when youtick opens” and we’ll write to you once.',
        verificationFailed: 'Verification failed.',
        errors: {
            invalid_request: 'Please enter a valid email address.',
            consent_required: 'Please tick the box so we can write to you.',
            verification_failed: 'The security check did not pass. Please try again.',
            verification_pending: 'Checking the form. If this takes too long, email us at',
            rate_limited: 'Too many attempts. Please wait a minute and try again.',
            unavailable: 'Your request could not be sent. Try again or email us at',
        },
        back: 'Back home',
    },
    tr: {
        eyebrow: 'Şubat 2027',
        title: 'Açılıştan haberdar ol',
        intro: 'youtick açıldığında sana tek bir e-posta göndeririz. Adresini başka amaçla kullanmayız ve açılıştan 30 gün sonra sileriz.',
        email: 'E-posta',
        consent: 'youtick açıldığında bana bir kez e-posta gönderilsin. Bu onayı contact@youtick.net adresine yazarak istediğim zaman geri alabilirim.',
        privacyLink: 'Gizlilik bildirimi (İngilizce, yeni sekme)',
        submit: 'Bana haber ver',
        sending: 'Gönderiliyor…',
        sent: {
            title: 'Teşekkürler',
            body: 'youtick açıldığında sana bir kez yazacağız.',
        },
        unavailable: 'Açılıştan haberdar olmak için bize “Açılışta bana haber ver” yazabilirsin.',
        verificationFailed: 'Doğrulama tamamlanamadı.',
        errors: {
            invalid_request: 'Lütfen geçerli bir e-posta adresi gir.',
            consent_required: 'Sana yazabilmemiz için lütfen kutuyu işaretle.',
            verification_failed: 'Güvenlik kontrolü tamamlanamadı. Lütfen tekrar dene.',
            verification_pending: 'Form doğrulanıyor. Uzun sürerse bize e-postayla ulaşabilirsin.',
            rate_limited: 'Çok fazla deneme yapıldı. Bir dakika bekleyip tekrar dene.',
            unavailable: 'İstek gönderilemedi. Tekrar deneyebilir veya bize yazabilirsin.',
        },
        back: 'Ana sayfaya dön',
    },
} as const satisfies Record<NotifyLocale, NotifyCopy>;
