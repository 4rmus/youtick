'use client';

import { useEffect, useRef, useState } from 'react';
import { CreditCard, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
    CLEENG_WIDGET_SCRIPT, openCardOrder, refreshCardCheckout, waitForCardTicket,
    type CardCheckoutDeps, type CardCheckoutSession, type CardOrder, type CardRail,
} from '@/lib/v2/card-checkout';
import { displayPrice } from '@/lib/v2/ticket-offer';
import type { V2Config } from '@/lib/v2/config';
import type { DeviceKey } from '@/lib/v2/device-key';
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
function CleengWidget({ session, rail, tr }: { session: CardCheckoutSession; rail: CardRail; tr: boolean }) {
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
        data-cleeng-offer-id={session.offerId} data-cleeng-props={JSON.stringify({ checkout: { mode: 'standard' } })} />;
}

export function CardCheckout(props: {
    config: V2Config;
    paymentServiceUrl: string;
    rail: CardRail;
    ckdKey: Uint8Array;
    device: DeviceKey | null;
    publicationId: string;
    priceLabel: string;
    tr?: boolean;
    /** The instant-access consent version, or null while the buyer has not ticked it. */
    consentVersion: string | null;
    /** The first unused ticket index for this purchase (recovery scan plus this page's reservations). */
    reserveIndex: () => Promise<number>;
    deps: CardCheckoutDeps;
    onBusyChange?: (busy: boolean) => void;
    onDone: () => void;
    onFailure: (code: string) => void;
    onStep: (step: 'approval_started' | 'purchase_submitted') => void;
}) {
    const [phase, setPhase] = useState<'idle' | 'opening' | 'paying'>('idle');
    const [session, setSession] = useState<CardCheckoutSession | null>(null);
    const [order, setOrder] = useState<CardOrder | null>(null);
    const [status, setStatus] = useState<CardOrder['status'] | null>(null);
    const [reloadState, setReloadState] = useState<'idle' | 'busy' | 'failed'>('idle');
    const abort = useRef<AbortController | null>(null);
    useEffect(() => () => abort.current?.abort(), []);
    const { onDone, onFailure, onStep, tr = false } = props;

    async function start() {
        if (!props.device || !props.consentVersion) return;
        const consentVersion = props.consentVersion;
        setStatus(null);
        setReloadState('idle');
        setPhase('opening');
        let checkoutOpened = false;
        props.onBusyChange?.(true);
        onStep('approval_started');
        try {
            const opened = await openCardOrder({
                config: props.config, paymentServiceUrl: props.paymentServiceUrl, rail: props.rail, ckdKey: props.ckdKey,
                startIndex: await props.reserveIndex(), expectedPrice: props.priceLabel, publicationId: props.publicationId, device: props.device, deps: props.deps, consentVersion,
            });
            checkoutOpened = true;
            setStatus(opened.order.status);
            setOrder(opened.order);
            setSession(opened.checkout);
            setPhase('paying');
            onStep('purchase_submitted');
            abort.current = new AbortController();
            await waitForCardTicket({
                config: props.config, paymentServiceUrl: props.paymentServiceUrl, order: opened.order, ticket: opened.ticket, device: props.device,
                deps: props.deps, signal: abort.current.signal, onStatus: setStatus,
            });
            onDone();
        } catch (failure) {
            const code = failure instanceof Error ? failure.message : '';
            if (code === 'checkout_left') return;
            setPhase('idle');
            setSession(null);
            onFailure(checkoutOpened && code !== 'card_payment_cancelled' && code !== 'card_void_pending' ? 'card_payment_timeout' : code);
        } finally {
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

    if (phase === 'paying' && session) {
        const confirming = status === 'paid' || status === 'issued';
        return <div className="space-y-3">
            <p className="text-sm text-white/70" role="status">
                {confirming ? (tr ? 'Ödeme alındı. Biletin hazırlanıyor…' : 'Payment received. Your ticket is being issued…')
                    : (tr ? 'Ödemeyi aşağıdaki formda tamamla. Biletin doğrulandığında burada görünecek.' : 'Pay in the form below. Your ticket appears here once confirmed.')}
            </p>
            {!confirming && <CleengWidget session={session} rail={props.rail} tr={tr} />}
            {!confirming && reloadState === 'failed' && <p role="status" className="text-sm text-amber-200">{tr
                ? 'Form yenilenemedi. Ödeme yaptıysan tekrar ödeme. Durumu kontrol ediyoruz.'
                : 'The form could not be refreshed. If you paid, do not pay again. We are still checking.'}</p>}
            {!confirming && <Button variant="outline" className="min-h-11" disabled={reloadState === 'busy'} onClick={() => void reload()}>{tr ? 'Ödeme formunu yenile' : 'Reload the payment form'}</Button>}
        </div>;
    }

    return <Button className="min-h-12 w-full gap-2 whitespace-normal rounded-full" disabled={phase === 'opening' || !props.device || !props.consentVersion} onClick={() => void start()}>
        {phase === 'opening' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <CreditCard className="h-4 w-4" aria-hidden="true" />}
        {phase === 'opening' ? (tr ? 'Ödeme hazırlanıyor…' : 'Preparing the payment…')
            : tr ? `Kartla öde · ${displayPrice(props.priceLabel, true)}` : `Pay ${props.priceLabel} by card`}
    </Button>;
}
