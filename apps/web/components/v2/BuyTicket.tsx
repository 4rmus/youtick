'use client';

import { isStreamPublication } from '../../../../protocol/paid-media-v1/stream';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Clock3, CreditCard, Loader2, Ticket, Wallet } from 'lucide-react';
import { ScreenState } from '@/components/ScreenState';
import { Button } from '@/components/ui/button';
import { NEAR_CONFIG } from '@/lib/constants';
import { formatUsdc } from '@/lib/media-publication';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { RECOVERY_GAP } from '@/lib/ticket-keys/recovery';
import { MAX_KEY_ATTEMPTS } from '@/lib/v2/card-checkout';
import { CARD_RAIL, displayPrice, ticketOffer } from '@/lib/v2/ticket-offer';
import { loadDeviceKey, type DeviceKey } from '@/lib/v2/device-key';
import { cryptoRailEnabled, fundingAvailable } from '@/lib/v2/funding';
import { trackFunnelStep, type FunnelStep } from '@/lib/v2/funnel';
import { readAccessKey } from '@/lib/v2/near-reads';
import { buyTicket, buyWalletTicket, hasCreatorWallet, CheckoutError } from '@/lib/v2/purchase';
import { checkoutTickets, ticketScanView } from '@/lib/v2/tickets';
import type { Screening } from '@/lib/v2/screening-guide';
import { DEVICE_LINK_ENABLED } from '@/lib/v2/devices';
import { CardCheckout } from './CardCheckout';
import { InstantAccessConsent } from './InstantAccessConsent';
import { INSTANT_ACCESS_CONSENT_VERSION, INSTANT_ACCESS_CONSENT_VERSION_TR } from './instant-access-consent';
import { FundBalance } from './FundBalance';
import { ownsScreening, StudioWatch } from './StudioWatch';
import { useNearAuthV2, usePlaybackStudio } from './NearAuthV2Provider';
import { DirectWalletButton } from './DirectWalletButton';
import { AccountSetup } from './AccountSetup';
import { ScreeningPage } from './ScreeningPage';
import { SignedInBar, SignInPanel } from './SignInPanel';

const ERRORS: Record<string, string> = {
    wallet_changed: 'Reconnect the same NEAR wallet and review the amount before paying.',
    publication_not_available: 'This screening is not on sale right now.',
    price_below_minimum: 'This screening cannot be sold at its current price.',
    insufficient_balance: 'Your youtick balance is too low for this ticket.',
    near_auth_login_cancelled: 'The purchase was not approved.',
    near_auth_access_denied: 'The purchase was not approved.',
    delegate_stale: 'The approval expired. Please try again.',
    identity_limit_reached: 'You have reached today’s purchase limit.',
    daily_limit_reached: 'Purchases are paused for today. Please try again tomorrow.',
    rate_limited: 'Too many attempts. Please wait a minute and try again.',
    purchase_not_confirmed: 'The ticket has not been confirmed yet.',
    publication_unavailable: 'This screening is not on sale right now.',
    price_mismatch: 'The order did not match the screening or price. Check the updated details before paying.',
    ticket_check_interrupted: 'No payment was started. Review your ticket and try again.',
    ticket_exists: 'Check My tickets before starting another purchase.',
    signature_expired: 'The purchase took too long. Please try again.',
    approval_rejected: 'The purchase was not approved. Please try again.',
    approval_expired: 'The approval expired. Please try again.',
    account_not_ready: 'Your youtick account is still being set up. Please try again in a minute.',
    purchase_pending: 'Your purchase is still being processed. Check My tickets in a few minutes before trying again.',
    buyer_country_unknown: 'Card payment is not available from your connection (for example through a VPN). Please try again without it.',
    card_check_unavailable: 'We couldn’t verify the screening or ticket. No order was created. Please try again in a minute.',
    provider_unavailable: 'The card payment service is not reachable right now. Please try again in a few minutes.',
    checkout_unavailable: 'The card payment service is not reachable right now. Please try again in a few minutes.',
    card_order_closed: 'The payment form closed. If you paid, check My tickets before trying again.',
    card_payment_cancelled: 'This card order was cancelled. Contact support if you were charged.',
    card_payment_timeout: 'Card payment status could not be confirmed.',
    card_void_pending: 'A card reversal is in progress.',
    popup_blocked: 'Allow pop-ups for this site and try again.',
};

const ERRORS_TR: Record<string, string> = {
    wallet_changed: 'Aynı NEAR cüzdanını tekrar bağla ve ödemeden önce tutarı kontrol et.',
    publication_not_available: 'Bu gösterimin satışı kapalı.',
    publication_unavailable: 'Bu gösterimin satışı kapalı.',
    price_below_minimum: 'Bu gösterim mevcut fiyatla satılamıyor.',
    insufficient_balance: 'Bilet için bakiyen yetersiz.',
    near_auth_login_cancelled: 'Ödemeyi iptal ettin.',
    near_auth_access_denied: 'Ödeme onaylanmadı.',
    approval_rejected: 'Ödeme onaylanmadı.',
    delegate_stale: 'Onay süresi doldu. Tekrar dene.',
    approval_expired: 'Onay süresi doldu. Tekrar dene.',
    signature_expired: 'İşlem süresi doldu. Tekrar dene.',
    identity_limit_reached: 'Bugünkü satın alma sınırına ulaştın.',
    daily_limit_reached: 'Bugün için satışlar durdu. Yarın tekrar dene.',
    rate_limited: 'Çok fazla deneme yapıldı. Bir dakika sonra tekrar dene.',
    price_mismatch: 'Sipariş, gösterim veya fiyatla eşleşmedi. Ödemeden önce güncel bilgileri kontrol et.',
    ticket_check_interrupted: 'Ödeme başlatılmadı. Biletini kontrol edip tekrar dene.',
    ticket_exists: 'Önce Biletlerim bölümünü kontrol et.',
    account_not_ready: 'Hesabın hazırlanıyor. Bir dakika sonra tekrar dene.',
    buyer_country_unknown: 'Bu bağlantıyla kart ödemesi yapılamıyor. VPN kullanıyorsan kapatıp tekrar dene.',
    card_check_unavailable: 'Gösterim veya bilet bilgileri doğrulanamadı. Sipariş oluşturulmadı. Bir dakika sonra tekrar dene.',
    provider_unavailable: 'Kart hizmetine ulaşılamıyor. Birkaç dakika sonra tekrar dene.',
    checkout_unavailable: 'Ödeme hizmetine ulaşılamıyor. Birkaç dakika sonra tekrar dene.',
    card_order_closed: 'Ödeme formu kapandı. Ödeme yaptıysan Biletlerim bölümünü kontrol et.',
    card_payment_cancelled: 'Kart siparişi iptal edildi. Ücret kesildiyse destek ekibine yaz.',
    popup_blocked: 'Bu site için açılır pencerelere izin verip tekrar dene.',
};

interface PublicationView extends Screening {
    price_usdc: string;
}

export function BuyTicket({ publicationId }: { publicationId: string | null }) {
    const { config, session } = useNearAuthV2();
    // Each view step is counted once per page load; nothing identifies the user or the screening.
    const counted = useRef(new Set<FunnelStep>());
    const track = useCallback((step: FunnelStep, code?: string, rail: 'crypto' | 'card' = 'crypto') => {
        if (step !== 'purchase_failed' && step !== 'approval_started' && step !== 'ticket_confirmed' && step !== 'purchase_submitted') {
            if (counted.current.has(step)) return;
            counted.current.add(step);
        }
        trackFunnelStep(config.paymentServiceUrl, step, code, undefined, rail);
    }, [config.paymentServiceUrl]);

    // Keep analytics scoped to the page, and consent and order state to the signed-in account.
    return <Checkout key={session.status === 'signed_in' ? session.accountId : null} publicationId={publicationId} track={track} />;
}

function Checkout({ publicationId, track }: {
    publicationId: string | null;
    track: (step: FunnelStep, code?: string, rail?: 'crypto' | 'card') => void;
}) {
    const { config, session, view } = useNearAuthV2();
    const signedIn = session.status === 'signed_in';
    const [device, setDevice] = useState<DeviceKey | null>(null);
    const [deviceError, setDeviceError] = useState(false);
    const [state, setState] = useState<'idle' | 'buying' | 'done' | 'pending' | 'error'>('idle');
    const [cardBusy, setCardBusy] = useState(false);
    const busy = state === 'buying' || cardBusy;
    const [paidBy, setPaidBy] = useState<'crypto' | 'card'>('crypto');
    const [error, setError] = useState('');
    // Unticked by default; every purchase button stays disabled until the buyer ticks it.
    const [accepted, setAccepted] = useState<string | null>(null);
    const [preferCard, setPreferCard] = useState(!!config.direct);
    const reserved = useRef(new Set<number>());
    const { languages, turkish } = useBrowserLanguages();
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
        enabled: valid, refetchOnWindowFocus: !busy, refetchOnReconnect: !busy,
    });
    const { studio, checking } = usePlaybackStudio();
    const owner = ownsScreening(studio, publication.data);
    const checkTickets = !checking && !owner && signedIn && valid && publication.data?.publication_id === publicationId
        && publication.data.availability !== 'TAKEDOWN' && state !== 'pending' && state !== 'done';
    // A cancelled refetch may resolve with the previous result. Never pay from that result.
    const walletIntent = useRef<AbortController | null>(null);
    const purchaseCheck = useRef<{ popup?: Window } | null>(null);
    const cancelCheck = useCallback(() => {
        walletIntent.current?.abort();
        purchaseCheck.current?.popup?.close();
        purchaseCheck.current = null;
    }, []);
    const [readLimited, setReadLimited] = useState(false);
    const limitNotice = turkish ? 'Çok fazla sorgu yapıldı. Bilet kontrolü bir dakika içinde devam edecek.'
        : 'Too many requests. Your ticket check will resume in one minute.';
    const offer = ticketOffer(publication.data, languages, config.paymentServiceUrl);
    const { cardPrice } = offer;
    const wallet = signedIn ? session.wallet : undefined;
    const walletAllowed = !!config.direct?.walletEnabled && !!languages && cryptoRailEnabled(languages);
    const payout = useQuery({
        queryKey: ['v2CreatorWallet', config.marketContractId, publicationId, publication.data?.creator_id],
        enabled: !checking && !owner && walletAllowed && !!publication.data?.creator_id && valid,
        queryFn: () => hasCreatorWallet(config, view, publicationId!, publication.data?.creator_id),
        retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
    });
    const cryptoRail = config.direct ? walletAllowed && payout.data === true && !payout.isError : offer.cryptoRail;
    const byCard = !cryptoRail || (Boolean(cardPrice) && preferCard);
    const priceLabel = config.direct && !cryptoRail ? (offer.price && cardPrice) : offer.price;
    // Scan the entire signed-in library for existing purchases, reserving only the selected rail's index.
    const keys = signedIn ? session.gateKeys : [];
    const purchaseKeys = config.direct && !byCard && wallet
        ? [{ gateAccountId: 'wallet:' + wallet.accountId + ':' + wallet.publicKey, ckdKey: wallet.ckdKey },
            ...keys.filter(key => !key.gateAccountId.startsWith('wallet:'))] : keys;
    const ownership = useQuery({
        queryKey: ['v2CheckoutTickets', config.marketContractId, publicationId, signedIn ? session.accountId : null,
            purchaseKeys.map(key => key.gateAccountId)],
        queryFn: ({ signal }) => checkoutTickets(ticketScanView(view, signal, limited => {
            if (limited) cancelCheck();
            setReadLimited(limited);
        }), config.marketContractId, purchaseKeys, publicationId!),
        enabled: checkTickets, gcTime: 0, staleTime: 0, retry: false,
        // A background scan would unmount an in-progress balance top-up. Recheck on purchase instead.
        refetchOnWindowFocus: false, refetchOnReconnect: false,
    });
    const payer = config.direct ? wallet?.accountId : signedIn ? session.accountId : undefined;
    const balance = useQuery({
        queryKey: ['v2UsdcBalance', payer],
        queryFn: () => view<string>(NEAR_CONFIG.usdcContractId, 'ft_balance_of', { account_id: payer }),
        enabled: !checking && !owner && signedIn && !!payer && !byCard,
    });
    // A failed refresh can leave a stale amount in the query cache.
    const balanceValue = balance.isError ? undefined : balance.data;
    const refetchBalance = balance.refetch;
    const refreshBalance = useCallback(() => { void refetchBalance(); }, [refetchBalance]);

    const consentVersion = turkish ? INSTANT_ACCESS_CONSENT_VERSION_TR : INSTANT_ACCESS_CONSENT_VERSION;
    const scope = JSON.stringify([publicationId, publication.data?.generation, publication.data?.price_usdc, byCard, consentVersion, payer, wallet?.publicKey]);
    const consented = accepted === scope;
    useEffect(() => cancelCheck, [cancelCheck, session, scope]);
    // A manual retry scans at least 20 keys. Leave room for the proxy's next read window.
    const [waitingToRetry, setWaitingToRetry] = useState(false);
    useEffect(() => {
        if (!waitingToRetry) return;
        const timer = setTimeout(() => setWaitingToRetry(false), 60_000);
        return () => clearTimeout(timer);
    }, [waitingToRetry]);
    const onSale = !owner && !checking && publication.data?.publication_id === publicationId && priceLabel !== null;
    const balanceLow = signedIn && publication.data != null && balanceValue !== undefined
        && BigInt(balanceValue) < BigInt(publication.data.price_usdc);
    useEffect(() => {
        if (!onSale || (signedIn && ownership.data?.owned !== false)) return;
        track('checkout_view');
        if (!signedIn) track('sign_in_prompt');
        if (balanceLow && cryptoRail && !byCard) track('balance_low');
    }, [onSale, signedIn, ownership.data?.owned, balanceLow, cryptoRail, byCard, track]);

    const missing = <ScreenState icon={<Ticket className="size-7" />}
        title={turkish ? 'Gösterim bulunamadı' : 'Screening not found'}
        description={turkish ? 'Sanatçının paylaştığı bağlantıyı kontrol et. Biletin varsa Biletlerim’e git.'
            : 'Check the link the artist shared. If you already have a ticket, go to My tickets.'}
        actions={<Button asChild><Link href="/tickets">{turkish ? 'Biletlerim' : 'My tickets'}</Link></Button>}
    />;
    if (!valid) return missing;
    if (checking || languages === null || publication.isLoading || (!cardPrice && payout.isLoading)) return <p className="grid min-h-[60svh] place-items-center text-zinc-300" role="status">{turkish ? 'Gösterim yükleniyor…' : 'Loading screening…'}</p>;
    if (publication.isError) {
        return <ScreenState title={turkish ? 'Gösterim yüklenemedi' : 'We couldn’t load this screening'} actions={
            <Button className="min-h-11" disabled={publication.isFetching} onClick={() => void publication.refetch()}>{turkish ? 'Tekrar dene' : 'Try again'}</Button>
        } />;
    }
    const item = publication.data;
    if (!item || item.publication_id !== publicationId || !isStreamPublication(item)) return missing;
    if (state === 'pending' || state === 'done') {
        const done = state === 'done';
        const reversing = error === 'card_void_pending';
        return <ScreeningPage item={item}>
            {done ? <CheckCircle2 className="size-8 text-emerald-300" /> : <Clock3 className="size-8 text-amber-200" />}
            <h2 role="status" className="text-2xl font-semibold">{done ? (turkish ? 'Biletin hazır' : 'Your ticket is ready')
                : reversing ? (turkish ? 'Kart işlemi geri alınıyor' : 'Card reversal in progress')
                : (turkish ? 'Ödeme sonucu henüz doğrulanmadı' : 'Payment not yet confirmed')}</h2>
            <p className="leading-relaxed text-zinc-300">{done
                ? paidBy === 'card'
                    ? (turkish ? 'Biletlerim’den izlemeye başlayabilir ve kart iadesi için destek alabilirsin.' : 'Start watching or find card refund support in My tickets.')
                    : (turkish ? 'Biletlerim’den izlemeye başlayabilir ve iade başvurunu takip edebilirsin.' : 'Start watching or track refund requests in My tickets.')
                : (turkish ? 'Tekrar ödeme yapma. Biletlerim’i kontrol et. Ücret kesildiği halde biletin görünmüyorsa destek al.'
                    : 'Do not pay again. Check My tickets. Contact support if you were charged but no ticket appears.')}</p>
            <Button asChild className="min-h-12 w-full rounded-full"><Link href="/tickets">{turkish ? 'Biletlerim’e git' : 'Go to My tickets'}</Link></Button>
            {!done && <a className="flex min-h-11 items-center justify-center underline" href="mailto:contact@youtick.net">{turkish ? 'Destek al' : 'Contact support'}</a>}
        </ScreeningPage>;
    }
    if (owner && studio && !busy) {
        return <ScreeningPage item={item} owner>
            <SignedInBar tr={turkish} />
            <h2 className="text-2xl font-semibold">{turkish ? 'Bu eser sana ait' : 'This is your work'}</h2>
            <p className="text-zinc-300">{turkish ? 'Bilet almadan izleyebilirsin.' : 'You can watch without a ticket.'}</p>
            <div className="pb-2 [&>button]:w-full"><StudioWatch key={item.publication_id} item={item} tr={turkish} playbackStudio={studio} /></div>
        </ScreeningPage>;
    }
    if (checkTickets && !busy) {
        if (ownership.isFetching || (!ownership.data && !ownership.isError)) {
            return <ScreeningPage item={item}>
                <SignedInBar tr={turkish} />
                <p role="status">{readLimited ? limitNotice : turkish ? 'Biletlerin kontrol ediliyor…' : 'Checking your tickets…'}</p>
            </ScreeningPage>;
        }
        if (ownership.isError) {
            return <ScreeningPage item={item}>
                <SignedInBar tr={turkish} />
                <p role="alert">{turkish ? 'Biletlerin kontrol edilemedi.' : 'We couldn’t check your tickets.'}</p>
                <Button className="min-h-12 w-full rounded-full" onClick={() => void ownership.refetch()}>{turkish ? 'Tekrar dene' : 'Try again'}</Button>
                <Link className="block text-center underline" href="/tickets">{turkish ? 'Biletlerim' : 'My tickets'}</Link>
            </ScreeningPage>;
        }
        if (ownership.data?.owned) {
            return <ScreeningPage item={item}>
                <SignedInBar tr={turkish} />
                <h2 role="status" className="text-2xl font-semibold">{turkish ? 'Bu gösterim için biletin var' : 'You already have a ticket for this screening'}</h2>
                <Button asChild className="min-h-12 w-full rounded-full"><Link href="/tickets">{turkish ? 'Biletlerim’den izle' : 'Watch from My tickets'}</Link></Button>
            </ScreeningPage>;
        }
    }
    if (!onSale) {
        const removed = item.availability === 'TAKEDOWN';
        return <ScreeningPage item={item}>
            <div lang={turkish ? 'tr' : 'en'} className="space-y-4">
                <h2 className="text-2xl font-semibold">{removed
                    ? (turkish ? 'Gösterim kaldırıldı' : 'Screening removed')
                    : (turkish ? 'Yeni bilet alınamıyor' : 'Tickets are unavailable')}</h2>
                <p className="text-zinc-300">{turkish ? 'Biletin varsa Biletlerim bölümünden durumunu kontrol edebilirsin.' : 'Already have a ticket? Check its status in My tickets.'}</p>
                <Button asChild className="min-h-12 w-full rounded-full"><Link href="/tickets">{turkish ? 'Biletlerim' : 'My tickets'}</Link></Button>
                <a className="flex min-h-11 items-center justify-center text-sm text-zinc-300 underline underline-offset-4 hover:text-white" href="mailto:contact@youtick.net">{turkish ? 'Destek al' : 'Contact support'}</a>
            </div>
        </ScreeningPage>;
    }

    const price = <div className="space-y-2 border-y border-white/15 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1 basis-32">
                <span className="flex items-center gap-1.5 text-sm text-zinc-300"><Ticket className="size-4 text-spotlight" aria-hidden="true" />{turkish ? '1 bilet' : '1 ticket'}</span>
                <h2 className="mt-1 font-semibold [overflow-wrap:anywhere]">{item.title?.trim() || (turkish ? 'Gösterim' : 'Screening')}</h2>
            </div>
            <div className="min-w-0 sm:text-right">
                {byCard && <span className="block text-sm text-zinc-300">{turkish ? 'Ara toplam' : 'Subtotal'}</span>}
                <strong className="text-2xl tracking-tight [overflow-wrap:anywhere]">{displayPrice(byCard ? cardPrice! : priceLabel!, turkish)}</strong>
            </div>
        </div>
        <p className="text-sm text-zinc-300">{byCard
            ? (turkish ? 'Ödemeyi onaylamadan önce vergiler dahil toplam tutarı kart formunda kontrol et.' : 'Check the total, including any tax, on the card form before you confirm payment.')
            : config.direct ? (turkish ? 'KDV dahil · NEAR cüzdanından ödenir.' : 'VAT included · Paid from your NEAR wallet.')
            : (turkish ? 'KDV dahil · youtick bakiyenden ödenir.' : 'VAT included · Paid from your youtick balance.')}</p>
    </div>;
    const cancellation = turkish
        ? 'Oynatma başlamadıysa bileti aldığın tarihten itibaren 14 gün içinde cayabilirsin.'
        : 'You can cancel within 14 days of purchase if playback hasn’t started.';

    if (!signedIn) {
        return <ScreeningPage item={item}>
            {price}
            <h2 className="text-xl font-semibold tracking-tight">{turkish ? 'Biletin için giriş yap' : 'Sign in to get your ticket'}</h2>
            <p className="leading-normal text-zinc-300">{turkish ? 'Biletin giriş yaptığın hesaba kaydedilir.' : 'Review the details before you pay. Your ticket stays with your account.'}</p>
            <p className="text-sm leading-relaxed text-zinc-300">
                {turkish ? 'Eser yayında kaldıkça istediğin kadar izleyebilirsin.' : 'Watch as often as you like while the title is on youtick.'} {cancellation}
            </p>
            <SignInPanel turkish={turkish} />
        </ScreeningPage>;
    }

    const remainder = balanceValue === undefined ? null : BigInt(balanceValue) - BigInt(item.price_usdc);
    const enough = remainder !== null && remainder >= 0n;

    /** Keep ticket indices reserved until we know no order was created. */
    const recoveryUnavailable = config.privateLoginFingerprint && (!DEVICE_LINK_ENABLED || !session.deviceSession);
    async function checkOwnership(popup?: Window) {
        if (!signedIn) throw new Error('checkout_failed');
        // Recheck before either payment rail in case a ticket appeared since opening the page.
        const check = { popup };
        purchaseCheck.current = check;
        const { data: scan } = await ownership.refetch({ throwOnError: true });
        if (!scan || scan.owned) throw new CheckoutError('ticket_exists');
        if (check !== purchaseCheck.current) throw new CheckoutError('ticket_check_interrupted');
        purchaseCheck.current = null;
        if (popup?.closed) throw new CheckoutError('near_auth_login_cancelled');
        return scan;
    }

    async function reserveIndex(popup?: Window): Promise<number> {
        const scan = await checkOwnership(popup);
        if (config.direct && !byCard) return scan.nextIndex;
        let index = scan.nextIndex;
        while (reserved.current.has(index)) index += 1;
        // A card order may skip a few keys an unpaid order holds; keep them out of later purchases.
        const end = index + (byCard ? MAX_KEY_ATTEMPTS : 1);
        if (end > scan.nextIndex + RECOVERY_GAP) throw new CheckoutError('ticket_exists');
        for (let held = index; held < end; held += 1) reserved.current.add(held);
        return index;
    }

    async function buy() {
        if (!signedIn || !device || !item || !consented || byCard || busy || !enough) return;
        // Opened in the click handler so the browser does not block the approval window.
        const popup = config.direct ? null : window.open('about:blank', 'youtick-near-auth', 'width=480,height=720');
        if (!config.direct && !popup) {
            track('purchase_failed', 'popup_blocked');
            setState('error');
            setError('popup_blocked');
            return;
        }
        setState('buying');
        setError('');
        track('approval_started');
        try {
            if (config.direct && (!wallet || !item.creator_id || !session.deviceSession)) throw new CheckoutError('wallet_changed');
            const index = await reserveIndex(popup ?? undefined);
            const input = {
                config, paymentServiceUrl: config.paymentServiceUrl!, usdcContractId: NEAR_CONFIG.usdcContractId,
                publicationId: item.publication_id, expectedPriceUsdc: item.price_usdc, ticketIndex: index, device,
                deps: { view, accessKey: readAccessKey },
            };
            if (config.direct) {
                const controller = new AbortController();
                walletIntent.current = controller;
                await buyWalletTicket({ ...input, wallet: wallet!, creatorId: item.creator_id!, signal: controller.signal });
            } else {
                await buyTicket({ ...input, popup: popup!, redirectUri: window.location.origin,
                    session: { accountId: session.accountId, publicKey: session.publicKey, ckdKey: session.ckdKey } });
            }
            track('ticket_confirmed');
            setPaidBy('crypto');
            setState('done');
            void balance.refetch();
        } catch (failure) {
            if (popup && !popup.closed) popup.close();
            failed(failure instanceof CheckoutError || failure instanceof Error ? failure.message : '', 'crypto');
        } finally {
            walletIntent.current = null;
        }
    }

    function failed(code: string, rail: 'crypto' | 'card') {
        track('purchase_failed', Object.hasOwn(ERRORS, code) ? code : 'other', rail);
        if (rail === 'card' && code === 'card_check_unavailable') {
            setWaitingToRetry(true);
            return;
        }
        setState(['purchase_pending', 'purchase_not_confirmed', 'card_payment_timeout', 'card_void_pending'].includes(code) ? 'pending' : 'error');
        setError(code);
        if (code === 'price_mismatch') { setAccepted(null); void publication.refetch(); }
    }

    if (deviceError) {
        return <ScreeningPage item={item}>
            <SignedInBar tr={turkish} />
            <p role="alert">{turkish ? 'Bu tarayıcı oynatma için hazırlanamadı. Başka bir tarayıcı dene.'
                : 'This browser could not prepare this device for playback. Try another browser.'}</p>
        </ScreeningPage>;
    }

    const usdcButton = <Button className="min-h-12 w-full gap-2 whitespace-normal rounded-full" disabled={state === 'buying' || !enough || !device || !consented || (!!config.direct && (!wallet || !session.deviceSession))} onClick={() => void buy()}>
        {state === 'buying' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {state === 'buying' ? (turkish ? 'Ödeme doğrulanıyor…' : 'Confirming payment…')
            : turkish ? `Satın al · ${displayPrice(priceLabel!, true)}` : `Buy for ${priceLabel}`}
    </Button>;
    const message = turkish ? ERRORS_TR : ERRORS;
    return <ScreeningPage item={item} busy={busy}>
        <SignedInBar busy={busy} tr={turkish} />
        {cryptoRail && cardPrice && <fieldset disabled={busy} className="min-w-0">
            <legend className="mb-2 text-sm font-medium">{turkish ? 'Ödeme yöntemi' : 'Payment method'}</legend>
            <div className="grid grid-cols-2 gap-2">
                {[false, true].map(card => <label key={String(card)} className={`flex min-h-12 cursor-pointer items-center justify-center gap-2 rounded-xl border px-2 text-sm has-focus-visible:ring-2 has-focus-visible:ring-ring has-focus-visible:ring-offset-2 has-focus-visible:ring-offset-card ${byCard === card ? 'border-spotlight bg-spotlight/10 text-spotlight' : 'border-input hover:bg-accent'}`}>
                    <input className="sr-only" type="radio" name="payment" checked={byCard === card} onChange={() => {
                        setPreferCard(card); setAccepted(null); setState('idle'); setError('');
                    }} />
                    {card ? <CreditCard className="size-4" /> : <Wallet className="size-4" />}
                    {card ? (turkish ? 'Kart' : 'Card') : 'USDC'}
                </label>)}
            </div>
        </fieldset>}
        {price}
        {!byCard && config.direct && <DirectWalletButton tr={turkish} disabled={busy} />}
        {!byCard && payer && (balance.isError ? <p role="alert" className="text-sm text-amber-200">{turkish ? 'Bakiye alınamadı.' : 'Balance unavailable.'}{' '}
            <button className="min-h-11 underline" disabled={balance.isFetching} onClick={refreshBalance}>{turkish ? 'Tekrar dene' : 'Try again'}</button>
        </p> : <p className="text-sm text-zinc-300">{turkish ? 'Bakiyen' : 'Your balance'} · {balanceValue === undefined ? '…' : `${displayPrice(formatUsdc(balanceValue), turkish)} USDC`}
            {enough && <span className="block text-zinc-400">{turkish ? 'Ödeme sonrası' : 'After payment'} · {displayPrice(formatUsdc(String(remainder)), turkish)} USDC</span>}</p>)}
        {!byCard && !enough && balanceValue !== undefined && (!config.direct && fundingAvailable()
            ? <AccountSetup purpose="usdc" tr={turkish}>
                <FundBalance accountId={session.accountId} publicationId={item.publication_id} balanceCoversPrice={enough} refreshBalance={refreshBalance} onStep={track} />
            </AccountSetup>
            : <div className="text-sm text-amber-200">
                {turkish ? 'Bakiyen bu bilet için yetersiz.' : 'Your balance is too low for this ticket.'}
                {config.direct ? <button type="button" className="block min-h-11 underline" disabled={balance.isFetching} onClick={refreshBalance}>
                    {turkish ? 'Bakiyeyi yenile' : 'Refresh balance'}
                </button> : config.auth.network === 'testnet' && <AccountSetup purpose="usdc" tr={turkish}>
                    {' '}{turkish ? 'Test USDC gönderebileceğin hesap' : 'Send test USDC to your account'} <code className="break-all">{session.accountId}</code>.
                    <button type="button" className="block min-h-11 underline" disabled={balance.isFetching} onClick={refreshBalance}>
                        {turkish ? 'Bakiyeyi yenile' : 'Refresh balance'}
                    </button>
                </AccountSetup>}
            </div>)}
        {!cardBusy && (byCard || !config.direct || wallet) && <>
            <p className="text-sm leading-relaxed text-zinc-300">
                {cancellation}{' '}
                {byCard ? (turkish ? 'Kart iadesi istemek için Biletlerim’deki bilet kodunla destek ekibine yaz.' : 'To request a card refund, email support with the ticket code in My tickets.')
                    : (turkish ? 'Teknik sorun veya içerik uyuşmazlığı için 27 gün içinde Biletlerim’den başvur. Yanıt süresi 72 saat.'
                        : 'For technical issues or misdescribed content, apply in My tickets within 27 days. We reply within 72 hours.')}
            </p>
            <InstantAccessConsent tr={turkish} checked={consented} onChange={checked => setAccepted(checked ? scope : null)} disabled={busy} />
        </>}
        {busy && readLimited && <p role="status">{limitNotice}</p>}
        {byCard && CARD_RAIL && cardPrice ? <CardCheckout config={config} tr={turkish} paymentServiceUrl={config.paymentServiceUrl!}
            rail={CARD_RAIL} ckdKey={session.ckdKey} reserveIndex={reserveIndex} device={device} publicationId={item.publication_id}
            priceLabel={cardPrice} consentVersion={consented && !waitingToRetry && !recoveryUnavailable ? consentVersion : null}
            deps={{ view, releaseUnusedIndex: index => reserved.current.delete(index) }}
            onBusyChange={setCardBusy}
            onStep={(step) => { setState('idle'); track(step, undefined, 'card'); }}
            onDone={() => {
                track('ticket_confirmed', undefined, 'card');
                setPaidBy('card');
                setState('done');
            }}
            onFailure={code => failed(code, 'card')} />
            : enough && !config.direct ? <AccountSetup purpose="usdc" tr={turkish}>{usdcButton}</AccountSetup> : usdcButton}
        {byCard && recoveryUnavailable && <p role="alert">{DEVICE_LINK_ENABLED
            ? (turkish ? 'Kartla devam etmek için yeniden giriş yap.' : 'Sign in again to continue with card payment.')
            : (turkish ? 'Kartla ödeme şu anda kullanılamıyor.' : 'Card payment is currently unavailable.')}</p>}
        {byCard && waitingToRetry && <p className="text-sm text-red-300" role="alert">{message.card_check_unavailable}</p>}
        {state === 'error' && <p className="text-sm text-red-300" role="alert">{Object.hasOwn(message, error) ? message[error]
            : (turkish ? 'Ödeme başlatılamadı. Biletlerim’i kontrol et.' : 'Could not start checkout. Check My tickets.')}</p>}
    </ScreeningPage>;
}
