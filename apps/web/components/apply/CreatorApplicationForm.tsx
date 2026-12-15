'use client';

import { useState, type FormEvent } from 'react';
import Link from 'next/link';
import { Check, ChevronDown, Loader2 } from 'lucide-react';
import { useFormVerification } from '@/hooks/useFormVerification';
import { publicPage } from '@/components/PageShell';
import {
    CREATOR_APPLICATION_LIMITS,
    CREATOR_APPLICATION_TURNSTILE_ACTION,
    CREATOR_WORK_TYPES,
    type CreatorApplicationError,
} from '@/lib/creator-application';
import { applyCopy, CREATOR_APPLICATION_CONTACT, type ApplyLocale } from './apply-copy';

const ERROR_CODES: readonly CreatorApplicationError[] = ['invalid_request', 'consent_required', 'verification_failed', 'rate_limited', 'unavailable'];

function errorCode(value: unknown): CreatorApplicationError {
    const code = value && typeof value === 'object' ? (value as { error?: unknown }).error : null;
    return ERROR_CODES.find((known) => known === code) ?? 'unavailable';
}

/** The site key is a build-time public value; without it the page shows the e-mail fallback instead of the form. */
export function CreatorApplicationForm({ locale, siteKey }: { locale: ApplyLocale; siteKey: string | null }) {
    const copy = applyCopy[locale];
    const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
    const [error, setError] = useState<CreatorApplicationError | null>(null);
    const { widgetElement, token, failed, reset } = useFormVerification(state === 'sent' ? null : siteKey, CREATOR_APPLICATION_TURNSTILE_ACTION, locale);
    const contact = <a className={publicPage.inlineLink} href={`mailto:${CREATOR_APPLICATION_CONTACT}`}>{CREATOR_APPLICATION_CONTACT}</a>;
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
            const response = await fetch('/api/creator-applications', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    locale,
                    name: form.get('name'),
                    email: form.get('email'),
                    country: form.get('country'),
                    workLink: form.get('workLink'),
                    workType: form.get('workType'),
                    plannedRelease: form.get('plannedRelease'),
                    message: form.get('message'),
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
            <fieldset hidden={failed} disabled={failed} className="grid min-w-0 gap-4 sm:grid-cols-2">
                <legend className={publicPage.legend}>{copy.fields.contact}</legend>
                <div>
                    <label htmlFor="apply-name" className={publicPage.label}>{copy.fields.name}</label>
                    <input id="apply-name" name="name" required maxLength={CREATOR_APPLICATION_LIMITS.name} autoComplete="name" className={publicPage.field} />
                </div>
                <div>
                    <label htmlFor="apply-country" className={publicPage.label}>{copy.fields.country}</label>
                    <input id="apply-country" name="country" required maxLength={CREATOR_APPLICATION_LIMITS.country} autoComplete="country-name" className={publicPage.field} />
                </div>
                <div className="sm:col-span-2">
                    <label htmlFor="apply-email" className={publicPage.label}>{copy.fields.email}</label>
                    <input id="apply-email" name="email" type="email" required maxLength={CREATOR_APPLICATION_LIMITS.email} autoComplete="email" className={publicPage.field} />
                </div>
            </fieldset>
            <div hidden={failed} className="border-t border-white/10 pt-5">
                <fieldset disabled={failed} className="grid min-w-0 gap-4">
                    <legend className={publicPage.legend}>{copy.fields.work}</legend>
                    <div>
                        <label htmlFor="apply-work-type" className={publicPage.label}>{copy.fields.workType}</label>
                        <div className="relative">
                            <select
                                id="apply-work-type"
                                name="workType"
                                required
                                defaultValue=""
                                className={`${publicPage.field} cursor-pointer appearance-none pr-11`}
                            >
                                <option value="" disabled>{copy.fields.chooseType}</option>
                                {CREATOR_WORK_TYPES.map((type) => <option key={type} value={type} className="bg-zinc-900 text-white">{copy.workTypes[type]}</option>)}
                            </select>
                            <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-4 top-1/2 size-4 -translate-y-1/2 text-zinc-300" />
                        </div>
                    </div>
                    <div>
                        <label htmlFor="apply-work-link" className={publicPage.label}>{copy.fields.workLink}</label>
                        <input id="apply-work-link" name="workLink" type="url" required pattern="https://.*" maxLength={CREATOR_APPLICATION_LIMITS.workLink} placeholder="https://" className={publicPage.field} aria-describedby="apply-work-link-hint" />
                        <p id="apply-work-link-hint" className={publicPage.hint}>{copy.fields.workLinkHint}</p>
                    </div>
                </fieldset>
            </div>
            <details hidden={failed} className="group border-y border-white/10 py-1">
                <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-2 text-[15px] font-medium text-zinc-100">
                    <span>{copy.fields.extras} <span className="font-normal text-zinc-400">({copy.fields.optional})</span></span>
                    <ChevronDown aria-hidden="true" className="size-4 shrink-0 group-open:rotate-180" />
                </summary>
                <div className="space-y-4 pb-4 pt-2">
                    <div>
                        <label htmlFor="apply-planned" className={publicPage.label}>{copy.fields.plannedRelease}</label>
                        <input id="apply-planned" name="plannedRelease" maxLength={CREATOR_APPLICATION_LIMITS.plannedRelease} className={publicPage.field} aria-describedby="apply-planned-hint" />
                        <p id="apply-planned-hint" className={publicPage.hint}>{copy.fields.plannedReleaseHint}</p>
                    </div>
                    <div>
                        <label htmlFor="apply-message" className={publicPage.label}>{copy.fields.message}</label>
                        <textarea
                            id="apply-message"
                            name="message"
                            rows={3}
                            maxLength={CREATOR_APPLICATION_LIMITS.message}
                            aria-describedby="apply-message-hint"
                            className={`${publicPage.field} resize-y`}
                        />
                        <p id="apply-message-hint" className={publicPage.hint}>{copy.fields.messageHint}</p>
                    </div>
                </div>
            </details>
            <label hidden={failed} className={publicPage.consent}>
                <input type="checkbox" disabled={failed} name="consent" required className={publicPage.checkbox} />
                <span>{copy.consent} <Link href="/privacy#creator-applications" target="_blank" rel="noopener noreferrer" className={publicPage.inlineLink}>{copy.privacyLink}</Link></span>
            </label>
            <div ref={widgetElement} />
            {!failed && (
                <>
                    {error && <p role="alert" className={publicPage.alert}>{copy.errors[error]} {error === 'unavailable' && contact}</p>}
                    {!token && !sending && <p role="status" className={publicPage.hint}>{copy.errors.verification_pending} {contact}</p>}
                    <button type="submit" disabled={sending || !token} className={`${publicPage.primary} w-full`}>
                        {sending ? <><Loader2 aria-hidden="true" className="size-4 animate-spin" />{copy.sending}</> : copy.submit}
                    </button>
                    <p className="text-center text-sm text-zinc-400">{copy.assurance}</p>
                </>
            )}
        </form>
    );
}
