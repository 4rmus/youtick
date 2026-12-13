'use client';

import { useEffect, useRef, useState } from 'react';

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

export function useFormVerification(siteKey: string | null, action: string, locale: 'en' | 'tr') {
    const widgetElement = useRef<HTMLDivElement>(null);
    const widgetId = useRef<string | null>(null);
    const [token, setToken] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        if (!siteKey) return;
        let cancelled = false;
        const unavailable = () => {
            if (cancelled) return;
            setToken(null);
            setFailed(true);
        };
        loadTurnstile().then((turnstile) => {
            const element = widgetElement.current;
            if (cancelled || !element) return;
            widgetId.current = turnstile.render(element, {
                sitekey: siteKey,
                action,
                language: locale,
                theme: 'dark',
                size: element.clientWidth < 300 ? 'compact' : 'normal',
                callback: (value: string) => {
                    if (cancelled) return;
                    setFailed(false);
                    setToken(value);
                },
                'expired-callback': () => setToken(null),
                'error-callback': unavailable,
            });
        }).catch(unavailable);
        return () => {
            cancelled = true;
            if (widgetId.current) window.turnstile?.remove(widgetId.current);
            widgetId.current = null;
        };
    }, [siteKey, action, locale]);

    // A token is single-use. Reset the existing widget only after a failed submission.
    function reset() {
        setToken(null);
        try {
            if (widgetId.current) window.turnstile?.reset(widgetId.current);
        } catch {
            setFailed(true);
        }
    }

    return { widgetElement, token, failed, reset };
}
