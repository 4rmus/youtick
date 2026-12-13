'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Loader2, Ticket } from 'lucide-react';
import { ScreenState } from '@/components/ScreenState';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NEAR_CONFIG } from '@/lib/constants';
import { formatUsdc } from '@/lib/livepeer-publication';
import { cardPriceLabel, cardRailFromEnv } from '@/lib/v2/card-checkout';
import { loadDeviceKey, type DeviceKey } from '@/lib/v2/device-key';
import { cryptoRailEnabled, fundingAvailable } from '@/lib/v2/funding';
import { trackFunnelStep, type FunnelStep } from '@/lib/v2/funnel';
import { readAccessKey } from '@/lib/v2/near-reads';
import { buyTicket, CheckoutError } from '@/lib/v2/purchase';
import { findOwnedTickets, type TicketPublication } from '@/lib/v2/tickets';
import { CardCheckout } from './CardCheckout';
import { InstantAccessConsent } from './InstantAccessConsent';
import { INSTANT_ACCESS_CONSENT_VERSION } from './instant-access-consent';
import { FundBalance } from './FundBalance';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { ScreeningCover, screeningTitle } from './ScreeningCover';
import { SignedInBar, SignInPanel } from './SignInPanel';

const ERRORS: Record<string, string> = {
    publication_not_available: 'This screening is not on sale right now.',
    price_below_minimum: 'This screening cannot be sold at its current price.',
    insufficient_balance: 'Your youtick balance is too low for this ticket.',
    near_auth_login_cancelled: 'The purchase was not approved.',
    near_auth_access_denied: 'The purchase was not approved.',
    delegate_stale: 'The approval expired. Please try again.',
    identity_limit_reached: 'You have reached today’s purchase limit.',
    daily_limit_reached: 'Purchases are paused for today. Please try again tomorrow.',
    rate_limited: 'Too many attempts. Please wait a minute and try again.',
    purchase_not_confirmed: 'The payment was returned, so no ticket was issued. Please try again.',
    publication_unavailable: 'This screening is not on sale right now.',
    price_mismatch: 'The price of this screening changed. Please reload the page.',
    ticket_exists: 'Something went wrong preparing your ticket. Please try again.',
    signature_expired: 'The purchase took too long. Please try again.',
    approval_rejected: 'The purchase was not approved. Please try again.',
    approval_expired: 'The approval expired. Please try again.',
    account_not_ready: 'Your youtick account is still being set up. Please try again in a minute.',
    purchase_pending: 'Your purchase is still being processed. Check My tickets in a few minutes before trying again.',
    buyer_country_unknown: 'Card payment is not available from your connection (for example through a VPN). Please try again without it.',
    provider_unavailable: 'The card payment service is not reachable right now. Please try again in a few minutes.',
    checkout_unavailable: 'The card payment service is not reachable right now. Please try again in a few minutes.',
    card_order_closed: 'This payment was closed. Please start again.',
    card_payment_cancelled: 'The card payment was refunded or cancelled, so no ticket was issued.',
    card_payment_timeout: 'We have not seen your card payment yet. If you paid, your ticket will appear in My tickets once it is confirmed.',
};

/** NEXT_PUBLIC_V2_CARD_RAIL, fixed at build time; null keeps the card option hidden. */
const CARD_RAIL = cardRailFromEnv();

interface PublicationView extends TicketPublication {
    price_usdc: string;
}

function TicketPanel({ item, children }: { item: PublicationView; children: ReactNode }) {
    return <Card className="mx-auto grid max-w-4xl overflow-hidden rounded-2xl md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="relative isolate flex min-h-40 items-end min-[360px]:min-h-52 md:min-h-96">
            <ScreeningCover item={item} />
            <h1 className="relative w-full bg-gradient-to-t from-black via-black/75 to-transparent px-4 pb-4 pt-16 text-balance text-3xl font-semibold tracking-tight text-white [overflow-wrap:anywhere] sm:px-8 sm:pb-8">
                {screeningTitle(item, item.publication_id)}
            </h1>
        </div>
        <div className="min-w-0 space-y-4 self-center p-4 sm:space-y-5 sm:p-8">{children}</div>
    </Card>;
}

function subscribeBrowserLanguages(onChange: () => void): () => void {
    window.addEventListener('languagechange', onChange);
    return () => window.removeEventListener('languagechange', onChange);
}

function browserCryptoRail(): boolean {
    return cryptoRailEnabled(navigator.languages?.length ? navigator.languages : [navigator.language]);
}

function serverCryptoRail(): null {
    return null;
}

export function BuyTicket({ publicationId }: { publicationId: string | null }) {
    const { config, session, view } = useNearAuthV2();
    const signedIn = session.status === 'signed_in';
    const [device, setDevice] = useState<DeviceKey | null>(null);
    const [deviceError, setDeviceError] = useState(false);
    const [state, setState] = useState<'idle' | 'buying' | 'done' | 'error'>('idle');
    const [paidBy, setPaidBy] = useState<'crypto' | 'card'>('crypto');
    const [error, setError] = useState('');
    // Unticked by default; every purchase button stays disabled until the buyer ticks it.
    const [consented, setConsented] = useState(false);
    const reserved = useRef(new Set<number>());
    // Read from the browser, never on the server: the server snapshot is null, so the server render never guesses the language.
    const cryptoRail = useSyncExternalStore(subscribeBrowserLanguages, browserCryptoRail, serverCryptoRail);
    const valid = Boolean(publicationId && /^[A-Za-z0-9._:-]{1,128}$/.test(publicationId));

    useEffect(() => {
        if (!signedIn) return;
        let active = true;
        void loadDeviceKey({ network: config.auth.network, contractId: config.marketContractId, origin: window.location.origin })
            .then((key) => { if (active) { setDevice(key); setDeviceError(false); } }, () => { if (active) setDeviceError(true); });
        return () => { active = false; };
    }, [signedIn, config]);

    const publication = useQuery({
        queryKey: ['v2Publication', config.marketContractId, publicationId],
        queryFn: () => view<PublicationView | null>(config.marketContractId, 'get_publication', { publication_id: publicationId }),
        enabled: valid,
    });
    const balance = useQuery({
        queryKey: ['v2UsdcBalance', signedIn ? session.accountId : null],
        queryFn: () => view<string>(NEAR_CONFIG.usdcContractId, 'ft_balance_of', { account_id: (session as { accountId: string }).accountId }),
        enabled: signedIn,
    });
    const refetchBalance = balance.refetch;
    const refreshBalance = useCallback(() => { void refetchBalance(); }, [refetchBalance]);

    // Each view step is counted once per page load; nothing identifies the user or the screening.
    const counted = useRef(new Set<FunnelStep>());
    const track = useCallback((step: FunnelStep, code?: string, rail: 'crypto' | 'card' = 'crypto') => {
        if (step !== 'purchase_failed' && step !== 'approval_started' && step !== 'ticket_confirmed' && step !== 'purchase_submitted') {
            if (counted.current.has(step)) return;
            counted.current.add(step);
        }
        trackFunnelStep(config.paymentServiceUrl, step, code, undefined, rail);
    }, [config.paymentServiceUrl]);
    const onSale = config.paymentServiceUrl && publication.data?.publication_id === publicationId && publication.data?.availability === 'ACTIVE' && (cryptoRail === true || (cryptoRail !== null && CARD_RAIL !== null));
    const balanceLow = signedIn && publication.data != null && balance.data !== undefined
        && BigInt(balance.data) < BigInt(publication.data.price_usdc);
    useEffect(() => {
        if (!onSale) return;
        track('checkout_view');
        if (!signedIn) track('sign_in_prompt');
        if (balanceLow && cryptoRail) track('balance_low');
    }, [onSale, signedIn, balanceLow, cryptoRail, track]);

    if (!valid) return <ScreenState icon={<Ticket className="h-7 w-7" />} title="Screening not found" />;
    if (cryptoRail === null || publication.isLoading) return <p className="text-center text-white/70" role="status">Loading screening…</p>;
    if (publication.isError) {
        return <ScreenState title="We couldn’t load this screening" actions={
            <Button className="min-h-11" disabled={publication.isFetching} onClick={() => void publication.refetch()}>Try again</Button>
        } />;
    }
    const item = publication.data;
    if (!item || item.publication_id !== publicationId) return <ScreenState icon={<Ticket className="size-7" />} title="Screening not found" />;
    const cardPrice = CARD_RAIL ? cardPriceLabel(item.price_usdc) : null;
    if (!onSale || (!cryptoRail && !cardPrice)) {
        return <TicketPanel item={item}>
            <h2 className="text-2xl font-semibold">Tickets are unavailable</h2>
            <p className="text-zinc-300">Already have a ticket? Check your library.</p>
            <Button asChild className="min-h-12 w-full rounded-full"><Link href="/tickets">My tickets</Link></Button>
            <a className="inline-flex min-h-11 items-center text-sm text-zinc-300 underline" href="mailto:contact@youtick.net">contact@youtick.net</a>
        </TicketPanel>;
    }

    const price = <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/15 pb-5">
        <span className="flex items-center gap-2 text-zinc-300"><Ticket className="size-5 text-indigo-300" aria-hidden="true" />Ticket price{signedIn && cryptoRail && ' (VAT included)'}</span>
        <strong className="text-2xl tracking-tight">{cryptoRail ? `${formatUsdc(item.price_usdc)} USDC` : cardPrice}</strong>
    </div>;

    if (!signedIn) {
        return <TicketPanel item={item}>
            {price}
            <h2 className="text-xl font-semibold tracking-tight min-[360px]:text-2xl">Sign in to get your ticket</h2>
            <p className="leading-normal text-zinc-300">Review the details before you pay. Your ticket stays with your account.</p>
            <SignInPanel />
        </TicketPanel>;
    }

    const enough = balance.data !== undefined && BigInt(balance.data) >= BigInt(item.price_usdc);

    /** The next unused ticket index of the current gate; this page never hands out one twice. */
    async function reserveIndex(): Promise<number> {
        if (!signedIn) throw new Error('checkout_failed');
        // The index comes from the current gate's scan; purchases never use a retired gate.
        const scan = await findOwnedTickets(view, config.marketContractId, session.gateKeys.slice(0, 1));
        let index = scan.nextIndex;
        while (reserved.current.has(index)) index += 1;
        // A card order may skip a few keys an unpaid order holds; keep them out of later purchases.
        for (let held = index; held < index + 5; held += 1) reserved.current.add(held);
        return index;
    }

    async function buy() {
        if (!signedIn || !device || !item || !consented) return;
        // Opened in the click handler so the browser does not block the approval window.
        const popup = window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!popup) {
            track('purchase_failed', 'popup_blocked');
            setState('error');
            setError('Your browser blocked the approval window. Allow pop-ups for this site and try again.');
            return;
        }
        setState('buying');
        setError('');
        track('approval_started');
        try {
            const index = await reserveIndex();
            await buyTicket({
                config, paymentServiceUrl: config.paymentServiceUrl!, usdcContractId: NEAR_CONFIG.usdcContractId,
                session: { accountId: session.accountId, publicKey: session.publicKey, ckdKey: session.ckdKey },
                publicationId: item.publication_id, ticketIndex: index, device, popup, redirectUri: window.location.origin,
                deps: { view, accessKey: readAccessKey },
            });
            track('ticket_confirmed');
            setPaidBy('crypto');
            setState('done');
            void balance.refetch();
        } catch (failure) {
            setState('error');
            const code = failure instanceof CheckoutError || failure instanceof Error ? failure.message : '';
            track('purchase_failed', ERRORS[code] ? code : 'other');
            setError(ERRORS[code] ?? 'The purchase did not complete. No ticket was issued; please try again.');
        }
    }

    if (state === 'done') {
        return <TicketPanel item={item}>
            <CheckCircle2 className="size-8 text-emerald-300" aria-hidden="true" />
            <h2 role="status" className="text-2xl font-semibold">Your ticket is ready</h2>
            <p className="leading-relaxed text-zinc-300">{paidBy === 'card'
                ? 'It is linked to this device. If the video does not play properly, write to contact@youtick.net with your ticket code.'
                : 'It is linked to this device. If the video does not play properly, you can request a refund within 27 days.'}</p>
            <Button asChild className="min-h-12 w-full rounded-full"><Link href="/tickets">Go to My tickets</Link></Button>
        </TicketPanel>;
    }

    if (deviceError) {
        return <TicketPanel item={item}>
            <SignedInBar />
            <p role="alert">This browser could not prepare this device for playback. Try another browser to get your ticket.</p>
        </TicketPanel>;
    }

    const card = CARD_RAIL && cardPrice && session.ckdKey && <div className="space-y-2 border-t border-white/10 pt-4">
        <CardCheckout config={config} paymentServiceUrl={config.paymentServiceUrl!} rail={CARD_RAIL} ckdKey={session.ckdKey} device={device}
            publicationId={item.publication_id} priceLabel={cardPrice} consentVersion={consented ? INSTANT_ACCESS_CONSENT_VERSION : null} reserveIndex={reserveIndex} deps={{ view }}
            onStep={(step) => track(step, undefined, 'card')}
            onDone={() => { track('ticket_confirmed', undefined, 'card'); setPaidBy('card'); setState('done'); }}
            onFailure={(code) => {
                track('purchase_failed', ERRORS[code] ? code : 'other', 'card');
                setState('error');
                setError(ERRORS[code] ?? 'The card payment did not complete. No ticket was issued; please try again.');
            }} />
        <p className="text-sm leading-relaxed text-zinc-400">Your card payment is processed by our card payment provider, which may add tax for your country.</p>
    </div>;

    if (!cryptoRail) {
        return <TicketPanel item={item}>
            <SignedInBar busy={state === 'buying'} />
            {price}
            {card && <InstantAccessConsent checked={consented} onChange={setConsented} disabled={state === 'buying'} />}
            {card || <p className="text-sm text-white/70">Card payment is not available for this screening.</p>}
            {state === 'error' && <p className="text-sm text-red-300" role="alert">{error}</p>}
        </TicketPanel>;
    }

    return <TicketPanel item={item}>
        <SignedInBar busy={state === 'buying'} />
        {price}
        {balance.isError ? <p role="alert" className="text-sm text-amber-200">Balance unavailable.{' '}
            <button className="min-h-11 underline" onClick={refreshBalance}>Try again</button>
        </p> : <p className="text-sm text-zinc-300">
            Your youtick balance: {balance.data === undefined ? '…' : `${formatUsdc(balance.data)} USDC`}
        </p>}
        {!enough && balance.data !== undefined && (fundingAvailable()
            ? <FundBalance accountId={session.accountId} publicationId={item.publication_id} balanceCoversPrice={enough} refreshBalance={refreshBalance} onStep={track} />
            : <p className="text-sm text-amber-200">
                Your balance is too low for this ticket. On testnet, send test USDC to your account <code className="break-all">{session.accountId}</code>.
            </p>)}
        <InstantAccessConsent checked={consented} onChange={setConsented} disabled={state === 'buying'} />
        <Button className="min-h-12 w-full gap-2 whitespace-normal rounded-full" disabled={state === 'buying' || !enough || !device || !consented} onClick={() => void buy()}>
            {state === 'buying' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {state === 'buying' ? 'Waiting for your approval…' : `Buy for ${formatUsdc(item.price_usdc)} USDC`}
        </Button>
        <p className="text-sm leading-relaxed text-zinc-400">A ticket you have not played can be refunded. After playback starts, refunds are for technical problems (the video does not play or is not as described). Ask from My tickets within 27 days of purchase.</p>
        {card}
        {state === 'error' && <p className="text-sm text-red-300" role="alert">{error}</p>}
    </TicketPanel>;
}
