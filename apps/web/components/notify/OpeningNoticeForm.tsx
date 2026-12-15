'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { Check, Loader2 } from 'lucide-react';
import { useFormVerification } from '@/hooks/useFormVerification';
import { publicPage } from '@/components/PageShell';
import { OPENING_NOTICE_LIMITS, OPENING_NOTICE_TURNSTILE_ACTION, type OpeningNoticeError } from '@/lib/opening-notice';
import { notifyCopy, OPENING_NOTICE_CONTACT, type NotifyLocale } from './notify-copy';

const ERROR_CODES: readonly OpeningNoticeError[] = ['invalid_request', 'consent_required', 'verification_failed', 'rate_limited', 'unavailable'];

function errorCode(value: unknown): OpeningNoticeError {
    const code = value && typeof value === 'object' ? (value as { error?: unknown }).error : null;
    return ERROR_CODES.find((known) => known === code) ?? 'unavailable';
}

export function OpeningNoticeForm({ locale, siteKey }: { locale: NotifyLocale; siteKey: string | null }) {
    const copy = notifyCopy[locale];
    const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
    const [error, setError] = useState<OpeningNoticeError | null>(null);
    const { widgetElement, token, failed, reset } = useFormVerification(state === 'sent' ? null : siteKey, OPENING_NOTICE_TURNSTILE_ACTION, locale);
    const contact = <a className={publicPage.inlineLink} href={`mailto:${OPENING_NOTICE_CONTACT}`}>{OPENING_NOTICE_CONTACT}</a>;
    const fallback = (
        <p className="text-[15.5px] leading-relaxed text-zinc-300">
            {failed && <>{copy.verificationFailed} </>}{copy.unavailable}<br />{contact}
        </p>
    );

    if (!siteKey) return fallback;

    if (state === 'sent') {
        return (
            <div role="status">
                <span aria-hidden="true" className="mb-5 inline-flex size-11 items-center justify-center rounded-full bg-white text-black"><Check className="size-5" /></span>
                <h2 className="text-2xl font-semibold tracking-[-0.02em] text-white">{copy.sent.title}</h2>
                <p className="mt-2 text-[15.5px] leading-relaxed text-zinc-300">{copy.sent.body}</p>
            </div>
        );
    }

    async function onSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!token || state === 'sending') return;
        const form = new FormData(event.currentTarget);
        setState('sending');
        setError(null);
        try {
            const response = await fetch('/api/opening-notices', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    locale,
                    email: form.get('email'),
                    consent: form.get('consent') === 'on',
                    turnstileToken: token,
                }),
            });
            if (response.ok) {
                setState('sent');
                window.scrollTo({ top: 0, behavior: 'instant' });
                return;
            }
            setError(errorCode(await response.json().catch(() => null)));
        } catch {
            setError('unavailable');
        }
        reset();
        setState('idle');
    }

    const sending = state === 'sending';
    return (
        <form onSubmit={onSubmit} className="space-y-5">
            {failed && <div role="alert" className={publicPage.alert}>{fallback}</div>}
            <div hidden={failed}>
                <label htmlFor="notify-email" className={publicPage.label}>{copy.email}</label>
                <input disabled={failed} id="notify-email" name="email" type="email" required maxLength={OPENING_NOTICE_LIMITS.email} autoComplete="email" className={publicPage.field} />
            </div>
            <label hidden={failed} className={publicPage.consent}>
                <input type="checkbox" disabled={failed} name="consent" required className={publicPage.checkbox} />
                <span>{copy.consent} <Link href="/privacy#opening-notices" target="_blank" rel="noopener noreferrer" className={publicPage.inlineLink}>{copy.privacyLink}</Link></span>
            </label>
            <div ref={widgetElement} />
            {!failed && (
                <>
                    {error && <p role="alert" className={publicPage.alert}>{copy.errors[error]} {error === 'unavailable' && contact}</p>}
                    {!token && !sending && <p role="status" className={publicPage.hint}>{copy.errors.verification_pending} {contact}</p>}
                    <button type="submit" disabled={sending || !token} className={`${publicPage.primary} w-full`}>
                        {sending ? <><Loader2 aria-hidden="true" className="size-4 animate-spin" />{copy.sending}</> : copy.submit}
                    </button>
                </>
            )}
        </form>
    );
}
