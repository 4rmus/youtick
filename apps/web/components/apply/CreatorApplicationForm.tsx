'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { Check, ChevronDown, Loader2 } from 'lucide-react';
import { publicPage } from '@/components/PageShell';
import {
    CREATOR_APPLICATION_LIMITS,
    CREATOR_APPLICATION_TURNSTILE_ACTION,
    CREATOR_WORK_TYPES,
    type CreatorApplicationError,
    type CreatorWorkType,
} from '@/lib/creator-application';
import { applyCopy, CREATOR_APPLICATION_CONTACT, type ApplyLocale } from './apply-copy';

const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

type Turnstile = {
    render(element: HTMLElement, options: Record<string, unknown>): string;
    reset(widgetId: string): void;
    remove(widgetId: string): void;
};

declare global {
    interface Window { turnstile?: Turnstile }
}

let turnstileScript: Promise<Turnstile> | null = null;

function loadTurnstile(): Promise<Turnstile> {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    turnstileScript ??= new Promise<Turnstile>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = TURNSTILE_SCRIPT;
        script.async = true;
        script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error('turnstile_missing')));
        script.onerror = () => { turnstileScript = null; reject(new Error('turnstile_load_failed')); };
        document.head.appendChild(script);
    });
    return turnstileScript;
}

const ERROR_CODES: readonly CreatorApplicationError[] = ['invalid_request', 'consent_required', 'verification_failed', 'rate_limited', 'unavailable'];

function errorCode(value: unknown): CreatorApplicationError {
    const code = value && typeof value === 'object' ? (value as { error?: unknown }).error : null;
    return ERROR_CODES.find((known) => known === code) ?? 'unavailable';
}

/** The site key is a build-time public value; without it the page shows the e-mail fallback instead of the form. */
export function CreatorApplicationForm({ locale, siteKey }: { locale: ApplyLocale; siteKey: string | null }) {
    const copy = applyCopy[locale];
    const widgetElement = useRef<HTMLDivElement>(null);
    const widgetId = useRef<string | null>(null);
    const [token, setToken] = useState<string | null>(null);
    const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
    const [error, setError] = useState<CreatorApplicationError | 'verification_pending' | null>(null);
    const [workType, setWorkType] = useState<CreatorWorkType>('concert');

    useEffect(() => {
        if (!siteKey || state === 'sent') return;
        let cancelled = false;
        loadTurnstile().then((turnstile) => {
            if (cancelled || !widgetElement.current || widgetId.current) return;
            widgetId.current = turnstile.render(widgetElement.current, {
                sitekey: siteKey,
                action: CREATOR_APPLICATION_TURNSTILE_ACTION,
                language: locale,
                theme: 'dark',
                callback: (value: string) => setToken(value),
                'expired-callback': () => setToken(null),
                'error-callback': () => setToken(null),
            });
        }).catch(() => { if (!cancelled) setError('unavailable'); });
        return () => {
            cancelled = true;
            if (widgetId.current) window.turnstile?.remove(widgetId.current);
            widgetId.current = null;
        };
    }, [siteKey, locale, state]);

    if (!siteKey) {
        return (
            <p className="text-[15.5px] leading-relaxed text-zinc-300">
                {copy.unavailable} <a className={publicPage.inlineLink} href={`mailto:${CREATOR_APPLICATION_CONTACT}`}>{CREATOR_APPLICATION_CONTACT}</a>
            </p>
        );
    }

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
        if (!token) { setError('verification_pending'); return; }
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
                    workType,
                    plannedRelease: form.get('plannedRelease'),
                    message: form.get('message'),
                    consent: form.get('consent') === 'on',
                    turnstileToken: token,
                }),
            });
            if (response.ok) { setState('sent'); return; }
            setError(errorCode(await response.json().catch(() => null)));
        } catch {
            setError('unavailable');
        }
        // A Turnstile token is single-use: get a fresh one before the next attempt.
        setToken(null);
        if (widgetId.current) window.turnstile?.reset(widgetId.current);
        setState('idle');
    }

    const sending = state === 'sending';
    const optional = <span className="font-normal text-zinc-400">({copy.fields.optional})</span>;
    return (
        <form onSubmit={onSubmit} className="space-y-7">
            <div className="grid gap-7 sm:grid-cols-2 sm:gap-x-5">
                <div>
                    <label htmlFor="apply-name" className={publicPage.label}>{copy.fields.name}</label>
                    <input id="apply-name" name="name" required maxLength={CREATOR_APPLICATION_LIMITS.name} autoComplete="name" className={publicPage.field} />
                </div>
                <div>
                    <label htmlFor="apply-email" className={publicPage.label}>{copy.fields.email}</label>
                    <input id="apply-email" name="email" type="email" required maxLength={CREATOR_APPLICATION_LIMITS.email} autoComplete="email" className={publicPage.field} />
                </div>
                <div>
                    <label htmlFor="apply-country" className={publicPage.label}>{copy.fields.country}</label>
                    <input id="apply-country" name="country" required maxLength={CREATOR_APPLICATION_LIMITS.country} autoComplete="country-name" className={publicPage.field} />
                </div>
                <div>
                    <label htmlFor="apply-work-type" className={publicPage.label}>{copy.fields.workType}</label>
                    <div className="relative">
                        <select
                            id="apply-work-type"
                            value={workType}
                            onChange={(event) => setWorkType(event.target.value as CreatorWorkType)}
                            className={`${publicPage.field} cursor-pointer appearance-none pr-11`}
                        >
                            {CREATOR_WORK_TYPES.map((type) => <option key={type} value={type} className="bg-zinc-900 text-white">{copy.workTypes[type]}</option>)}
                        </select>
                        <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-4 top-1/2 size-4 -translate-y-1/2 text-zinc-300" />
                    </div>
                </div>
            </div>
            <div>
                <label htmlFor="apply-work-link" className={publicPage.label}>{copy.fields.workLink}</label>
                <input id="apply-work-link" name="workLink" type="url" required pattern="https://.*" maxLength={CREATOR_APPLICATION_LIMITS.workLink} placeholder="https://" className={publicPage.field} aria-describedby="apply-work-link-hint" />
                <p id="apply-work-link-hint" className={publicPage.hint}>{copy.fields.workLinkHint}</p>
            </div>
            <div>
                <label htmlFor="apply-planned" className={publicPage.label}>{copy.fields.plannedRelease} {optional}</label>
                <input id="apply-planned" name="plannedRelease" maxLength={CREATOR_APPLICATION_LIMITS.plannedRelease} className={publicPage.field} aria-describedby="apply-planned-hint" />
                <p id="apply-planned-hint" className={publicPage.hint}>{copy.fields.plannedReleaseHint}</p>
            </div>
            <div>
                <label htmlFor="apply-message" className={publicPage.label}>{copy.fields.message} {optional}</label>
                <textarea
                    id="apply-message"
                    name="message"
                    rows={5}
                    maxLength={CREATOR_APPLICATION_LIMITS.message}
                    aria-describedby="apply-message-hint"
                    className={`${publicPage.field} resize-y`}
                />
                <p id="apply-message-hint" className={publicPage.hint}>{copy.fields.messageHint}</p>
            </div>
            <label className={publicPage.consent}>
                <input type="checkbox" name="consent" required className={publicPage.checkbox} />
                <span>{copy.consent} <Link href="/privacy#creator-applications" className={publicPage.inlineLink}>{copy.privacyLink}</Link></span>
            </label>
            <div ref={widgetElement} />
            {error && <p role="alert" className={publicPage.alert}>{copy.errors[error]}</p>}
            <button type="submit" disabled={sending} className={`${publicPage.primary} w-full sm:w-auto`}>
                {sending ? <><Loader2 aria-hidden="true" className="size-4 animate-spin" />{copy.sending}</> : copy.submit}
            </button>
        </form>
    );
}
