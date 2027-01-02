'use client';

import { useEffect, useRef, useState } from 'react';
import { CreditCard, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
    CLEENG_WIDGET_SCRIPT, openCardOrder, refreshCardCheckout, waitForCardTicket,
    type CardCheckoutDeps, type CardCheckoutSession, type CardOrder, type CardRail,
} from '@/lib/v2/card-checkout';
import type { V2Config } from '@/lib/v2/config';
import type { DeviceKey } from '@/lib/v2/device-key';
import { screeningUrl } from '@/lib/v2/screening-guide';
import type { MarketTicket } from '@/lib/v2/tickets';
import { CheckoutError } from '@/lib/v2/purchase';

declare global {
    interface Window {
        cleeng?: { setAuthTokens(tokens: { jwt: string; refreshToken: string }): Promise<void> | void };
    }
}

const SCRIPT_ID = 'cleeng-widgets';

/** Loads Cleeng's widget script once (CSP: lib/csp.ts) and resolves when `window.cleeng` exists. */
function loadCleeng(rail: CardRail): Promise<NonNullable<Window['cleeng']>> {
    return new Promise((resolve, reject) => {
        if (window.cleeng) return resolve(window.cleeng);
        let script = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
        if (!script) {
            script = document.createElement('script');
            script.id = SCRIPT_ID;
            script.type = 'module';
            script.src = CLEENG_WIDGET_SCRIPT[rail];
            document.head.appendChild(script);
        }
        let waited = 0;
        const timer = window.setInterval(() => {
            waited += 100;
            if (window.cleeng) {
                window.clearInterval(timer);
                resolve(window.cleeng);
            } else if (waited >= 15_000) {
                window.clearInterval(timer);
                script.remove();
                reject(new CheckoutError('checkout_unavailable'));
            }
        }, 100);
    });
}

/** The card provider's hosted checkout for one order: Cleeng renders it in its own iframe. */
export function CleengWidget({ session, rail, tr, paymentSuccessRedirectUrl }: {
    session: CardCheckoutSession; rail: CardRail; tr: boolean; paymentSuccessRedirectUrl?: string;
}) {
    // The session whose tokens Cleeng holds; a new session waits for its own tokens.
    const [readyFor, setReadyFor] = useState<CardCheckoutSession | null>(null);
    const [failedFor, setFailedFor] = useState<CardCheckoutSession | null>(null);
    useEffect(() => {
        let active = true;
        // Tokens are set before the widget mounts, as Cleeng documents.
        void loadCleeng(rail)
            .then((cleeng) => { if (active) return cleeng.setAuthTokens({ jwt: session.jwt, refreshToken: session.refreshToken }); })
            .then(() => { if (active) setReadyFor(session); }, () => { if (active) setFailedFor(session); });
        return () => { active = false; };
    }, [session, rail]);
    const ready = readyFor === session;
    if (failedFor === session) return <p className="text-sm text-red-300" role="alert">{tr ? 'Ödeme formu yüklenemedi. Aşağıdan formu yenile.' : 'Payment form unavailable. Reload the form below.'}</p>;
    if (!ready) return <p className="text-sm text-white/70" role="status">{tr ? 'Ödeme formu yükleniyor…' : 'Loading the payment form…'}</p>;
    return <div className="min-h-[480px] rounded-md bg-white" data-cleeng-widget="checkout" data-cleeng-publisher-id={session.publisherId}
        data-cleeng-offer-id={session.offerId} data-cleeng-props={JSON.stringify({ checkout: { mode: 'standard', paymentSuccessRedirectUrl } })} />;
}

export function CardCheckout(props: {
    config: V2Config;
    paymentServiceUrl: string;
    rail: CardRail;
    device: DeviceKey | null;
    publicationId: string;
    priceLabel: string;
    tr?: boolean;
    /** The instant-access consent version, or null while the buyer has not ticked it. */
    consentVersion: string | null;
    deps: CardCheckoutDeps;
    onBusyChange?: (busy: boolean) => void;
    onDone: (ticket: MarketTicket) => void;
    onFailure: (code: string) => void;
    onStep: (step: 'approval_started' | 'purchase_submitted') => void;
    ckdKey: Uint8Array;
    reserveIndex: () => Promise<number>;
}) {
    const [phase, setPhase] = useState<'idle' | 'opening' | 'paying' | 'returned'>('idle');
    const [session, setSession] = useState<CardCheckoutSession | null>(null);
    const [order, setOrder] = useState<CardOrder | null>(null);
    const [returnUrl, setReturnUrl] = useState('');
    const [status, setStatus] = useState<CardOrder['status'] | null>(null);
    const [reloadState, setReloadState] = useState<'idle' | 'busy' | 'failed'>('idle');
    const abort = useRef<AbortController | null>(null);
    useEffect(() => () => abort.current?.abort(), []);
    const { onDone, onFailure, onStep, tr = false } = props;

    async function start() {
        if (!props.device || !props.consentVersion || abort.current) return;
        const consentVersion = props.consentVersion;
        setStatus(null);
        setReloadState('idle');
        setPhase('opening');
        let checkoutOpened = false;
        props.onBusyChange?.(true);
        onStep('approval_started');
        try {
            const controller = new AbortController();
            abort.current = controller;
            const startIndex = await props.reserveIndex();
            controller.signal.throwIfAborted();
            // Cleeng navigates the top window after payment. A fragment on this exact document
            // keeps the in-memory session alive. Send only the public screening URL to the widget.
            const page = screeningUrl(window.location.origin, props.publicationId);
            if (window.location.href !== page) window.history.replaceState(window.history.state, '', page);
            const target = page + '#ticket-player';
            const opened = await openCardOrder({
                config: props.config, paymentServiceUrl: props.paymentServiceUrl, rail: props.rail, ckdKey: props.ckdKey, startIndex,
                expectedPrice: props.priceLabel, publicationId: props.publicationId, device: props.device, deps: { ...props.deps, signal: controller.signal }, consentVersion,
            });
            controller.signal.throwIfAborted();
            checkoutOpened = true;
            setStatus(opened.order.status);
            setOrder(opened.order);
            setSession(opened.checkout);
            setReturnUrl(target);
            setPhase('paying');
            // A return can hide the form, but only the matching final ticket can open the player.
            window.addEventListener('hashchange', () => {
                if (window.location.href === target) setPhase('returned');
            }, { signal: controller.signal });
            onStep('purchase_submitted');
            const ticket = await waitForCardTicket({
                config: props.config, paymentServiceUrl: props.paymentServiceUrl, order: opened.order, ticket: opened.ticket, device: props.device,
                deps: { ...props.deps, signal: controller.signal }, signal: controller.signal, onStatus: setStatus,
            });
            controller.signal.throwIfAborted();
            onDone(ticket);
        } catch (failure) {
            const code = failure instanceof Error ? failure.message : '';
            if (code === 'checkout_left' || abort.current?.signal.aborted) return;
            setPhase('idle');
            setSession(null);
            onFailure(checkoutOpened && code !== 'card_payment_cancelled' && code !== 'card_void_pending' ? 'card_payment_timeout' : code);
        } finally {
            abort.current?.abort();
            abort.current = null;
            props.onBusyChange?.(false);
        }
    }

    async function reload() {
        if (!order || reloadState === 'busy') return;
        setReloadState('busy');
        try {
            setSession(await refreshCardCheckout({ paymentServiceUrl: props.paymentServiceUrl, rail: props.rail, order, deps: props.deps }));
            setReloadState('idle');
        } catch {
            // The same order may have been paid while the form was refreshing. Keep tracking it.
            setReloadState('failed');
        }
    }

    if ((phase === 'paying' || phase === 'returned') && session) {
        const confirming = status === 'paid' || status === 'issued';
        if (phase === 'returned' || confirming) {
            return <p className="flex items-center gap-2 text-sm text-zinc-200" role="status">
                <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden="true" />
                {confirming ? (tr ? 'Ödeme alındı. Biletin hazırlanıyor…' : 'Payment received. Your ticket is being issued…')
                    : (tr ? 'Ödemen kontrol ediliyor. Tekrar ödeme yapma.' : 'Checking your payment. Please don’t pay again.')}
            </p>;
        }
        return <div className="space-y-3">
            <p className="text-sm text-white/70" role="status">
                {tr ? 'Ödemeyi aşağıdaki formda tamamla. Biletin doğrulanınca oynatıcı açılacak.'
                    : 'Pay in the form below. The player will open once your ticket is confirmed.'}
            </p>
            <CleengWidget session={session} rail={props.rail} tr={tr} paymentSuccessRedirectUrl={returnUrl} />
            {reloadState === 'failed' && <p role="status" className="text-sm text-amber-200">{tr
                ? 'Form yenilenemedi. Ödeme yaptıysan tekrar ödeme. Durumu kontrol ediyoruz.'
                : 'The form could not be refreshed. If you paid, do not pay again. We are still checking.'}</p>}
            <Button variant="outline" className="min-h-11" disabled={reloadState === 'busy'} onClick={() => void reload()}>{tr ? 'Ödeme formunu yenile' : 'Reload the payment form'}</Button>
        </div>;
    }

    return <Button className="min-h-12 w-full gap-2 whitespace-normal rounded-full" disabled={phase === 'opening' || !props.device || !props.consentVersion} onClick={() => void start()}>
        {phase === 'opening' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <CreditCard className="h-4 w-4" aria-hidden="true" />}
        {phase === 'opening' ? (tr ? 'Ödeme hazırlanıyor…' : 'Preparing the payment…')
            : tr ? 'Kartla ödemeye geç' : 'Continue to card payment'}
    </Button>;
}
