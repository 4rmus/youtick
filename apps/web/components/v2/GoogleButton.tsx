'use client';

import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { V2Config } from '@/lib/v2/config';
import { beginDirectLogin, type Challenge } from '@/lib/v2/direct-login';

interface GoogleId {
    initialize(options: { client_id: string; nonce: string; ux_mode: 'popup'; auto_select: false;
        callback: (response: { credential: string }) => void }): void;
    renderButton(target: HTMLElement, options: Record<string, unknown>): void;
}

let library: Promise<GoogleId> | undefined;
function googleId() {
    if (library) return library;
    library = new Promise<GoogleId>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        script.referrerPolicy = 'strict-origin-when-cross-origin';
        const fail = () => {
            script.remove();
            library = undefined;
            reject(new Error('google_unavailable'));
        };
        const timer = window.setTimeout(fail, 15_000);
        script.onerror = () => { window.clearTimeout(timer); fail(); };
        script.onload = () => {
            window.clearTimeout(timer);
            const id = (window as Window & { google?: { accounts?: { id?: GoogleId } } }).google?.accounts?.id;
            if (id) resolve(id);
            else fail();
        };
        document.head.appendChild(script);
    });
    return library;
}

// GIS keeps its last callback. Drop references to the challenge and React session on unmount.
function googleCallback(signal: AbortSignal, handle: (token: string) => void) {
    let callback: typeof handle | undefined = handle;
    signal.addEventListener('abort', () => { callback = undefined; }, { once: true });
    return ({ credential }: { credential: string }) => {
        const active = callback;
        callback = undefined;
        active?.(credential);
    };
}

export function GooglePrompt({ tr, config, onCredential, step: pending, onExpired }: {
    tr: boolean; onCredential: (step: Challenge, token: string) => void;
    config: V2Config; step?: Challenge; onExpired?: () => void;
}) {
    const host = useRef<HTMLDivElement>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    // An unrelated render must not reinitialize GIS or restart the nonce timeout.
    const expired = useEffectEvent(() => onExpired?.());
    const received = useEffectEvent((step: Challenge, token: string) => onCredential(step, token));
    useEffect(() => {
        const node = host.current;
        if (!node || !config.direct) return;
        const { googleClientId } = config.direct;
        const controller = new AbortController();
        const { signal } = controller;
        const expire = () => {
            if (signal.aborted) return;
            controller.abort();
            node.replaceChildren();
            if (pending) expired();
            else setFailed(true);
        };
        const timer = window.setTimeout(expire, 150_000);
        void Promise.all([googleId(), pending ?? beginDirectLogin(config, 'google', signal)]).then(([id, step]) => {
            if (signal.aborted) return;
            id.initialize({ client_id: googleClientId, nonce: step.challenge, ux_mode: 'popup', auto_select: false,
                callback: googleCallback(signal, token => received(step, token)) });
            id.renderButton(node, { type: 'standard', shape: 'pill', size: 'large', text: 'continue_with',
                width: Math.min(node.clientWidth, 400), locale: tr ? 'tr' : 'en' });
        }).catch(expire);
        return () => {
            controller.abort();
            window.clearTimeout(timer);
            node.replaceChildren();
        };
    }, [config, tr, attempt, pending]);
    return <>
        <div ref={host} className={failed ? 'hidden' : 'flex min-h-11 w-full justify-center'} />
        {failed && <Button className="w-full" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>
            {tr ? 'Google girişini yeniden yükle' : 'Reload Google sign-in'}
        </Button>}
    </>;
}
