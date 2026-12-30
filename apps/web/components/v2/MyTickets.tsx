'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { ChevronDown, Loader2, LogOut, Play, Ticket, X } from 'lucide-react';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { FEATURE_FLAGS } from '@/lib/constants';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { formatUsdc } from '@/lib/media-publication';
import type { TicketKey } from '@/lib/ticket-keys/keys';
import { displayPrice } from '@/lib/v2/ticket-offer';
import { watermarkCode } from '@/lib/v2/watermark';
import { loadDeviceKey, type DeviceKey } from '@/lib/v2/device-key';
import { DEVICE_LINK_ENABLED, DeviceLinkError, devicePlan, linkDevice, type DevicePlan } from '@/lib/v2/devices';
import { deviceIsListed, findOwnedTickets, playableStatus, readTicket, ticketPublications, ticketScanView, type MarketTicket, type TicketStatus } from '@/lib/v2/tickets';
import { DeviceLink } from './DeviceLink';
import { LinkedDevices } from './LinkedDevices';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { RefundRequest } from './RefundRequest';
import { ScreeningCover, screeningTitle } from './ScreeningCover';
import { DirectLogin } from './DirectLogin';
import { DirectWalletButton } from './DirectWalletButton';
import { SignInPanel } from './SignInPanel';
import { TicketPlayer } from './TicketPlayer';

const STATUS_LABELS: Record<TicketStatus, string> = {
    purchased: 'Not watched yet',
    watched: 'Watched',
    watched_in_escrow: 'Watched',
    refunded: 'Ticket inactive',
    released: 'Available to watch',
    voided: 'Cancelled',
};

const STATUS_LABELS_TR: Record<TicketStatus, string> = {
    purchased: 'Henüz izlenmedi',
    watched: 'İzlendi',
    watched_in_escrow: 'İzlendi',
    refunded: 'Bilet kullanıma kapalı',
    released: 'İzlenebilir',
    voided: 'İptal edildi',
};

function ticketPrice(ticket: MarketTicket, tr: boolean) {
    if (ticket.rail === 'crypto') return displayPrice(`${formatUsdc(ticket.gross_usdc_micro)} USDC`, tr);
    if (ticket.card?.currency !== 'USD') return tr ? 'Kartla ödendi' : 'Paid by card';
    const cents = BigInt(ticket.card.gross_minor);
    return displayPrice(`$${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`, tr);
}

/** Shown instead of "Link this device and watch" while device links are off (NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED). */
export const UNLINKED_DEVICE_NOTICE = 'This device is not linked to this ticket. Watch on a device where you bought or watched it, '
    + 'or write to contact@youtick.net.';

/** How long a linked device stays linked, and how watching renews it. */
export function linkedUntilNotice(expiresAtMs: number, tr = false): string {
    if (tr) return `Bu cihaz ${new Date(expiresAtMs).toLocaleDateString('tr-TR')} tarihine kadar bağlı. Son hafta bu cihazda izlersen bağlantı 30 gün yenilenir.`;
    return `This device is linked until ${new Date(expiresAtMs).toLocaleDateString()}. Watching here in its last week renews it for 30 days.`;
}

/**
 * Watching controls for one playable ticket on this device. `linkEnabled` is
 * NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED: while it is off, an unlinked device gets a notice instead of a
 * link button, and nothing is renewed.
 */
export function TicketDeviceArea(props: {
    linkEnabled: boolean;
    plan: DevicePlan;
    open: boolean;
    renewing: boolean;
    renewFailed: boolean;
    turkish?: boolean;
    onWatch: () => void;
    player: () => ReactNode;
    link: (plan: Extract<DevicePlan, { kind: 'link' }>) => ReactNode;
}) {
    const { plan } = props;
    if (plan.kind === 'link') {
        return props.linkEnabled ? props.link(plan) : <p className="text-sm text-white/60">{props.turkish
            ? 'Bu cihaz biletine bağlı değil. Bileti aldığın ya da daha önce izlediğin cihazı kullanabilir veya contact@youtick.net adresine yazabilirsin.'
            : UNLINKED_DEVICE_NOTICE}</p>;
    }
    return <>
        {props.open ? props.player() : <Button className="min-h-11 gap-2 rounded-full px-3 sm:px-6" disabled={props.renewing} onClick={props.onWatch}>
            {props.renewing ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Play className="size-4 fill-current" aria-hidden="true" />}
            {props.turkish ? 'İzle' : 'Watch'}
        </Button>}
        {props.linkEnabled && <p className="text-xs text-white/50">{linkedUntilNotice(plan.expiresAtMs, props.turkish)}</p>}
        {props.renewFailed && <p className="text-sm text-amber-200" role="status">
            {props.turkish ? 'Cihaz bağlantısı yenilenemedi. Yukarıdaki tarihe kadar izleyebilirsin. Bir sonraki izlemende tekrar denenecek.'
                : "This device's link could not be renewed just now. It still plays until the date above; watching again later retries."}
        </p>}
    </>;
}

export function MyTickets() {
    const { session } = useNearAuthV2();
    return <TicketLibrary key={session.status === 'signed_in' ? JSON.stringify([session.accountId, session.wallet?.accountId, session.wallet?.publicKey]) : null} />;
}

function TicketLibrary() {
    const { turkish } = useBrowserLanguages();
    const title = turkish ? 'Biletlerim' : 'My tickets';
    const { config, session, view, pendingGates, unlockGate, signOut, deviceRemoved } = useNearAuthV2();
    const [device, setDevice] = useState<DeviceKey | null>(null);
    const [deviceError, setDeviceError] = useState(false);
    const [playerActive, setPlayerActive] = useState(false);
    const [open, setOpen] = useState<string | null>(null);
    const renewal = useRef<AbortController | null>(null);
    useEffect(() => () => renewal.current?.abort(), []);
    const [renewing, setRenewing] = useState<string | null>(null);
    const [renewFailed, setRenewFailed] = useState<string | null>(null);
    const signedIn = session.status === 'signed_in';
    const deviceSession = signedIn && DEVICE_LINK_ENABLED ? session.deviceSession : undefined;

    useEffect(() => {
        if (!signedIn) return;
        let active = true;
        loadDeviceKey({ network: config.auth.network, contractId: config.marketContractId, origin: window.location.origin })
            .then((key) => { if (active) setDevice(key); }, () => { if (active) setDeviceError(true); });
        return () => { active = false; };
    }, [signedIn, config]);

    // The gates (never the secrets) are part of the key, so unlocking a retired gate rescans.
    const client = useQueryClient();
    const accountId = signedIn ? session.accountId : null;
    const gateIds = signedIn ? session.gateKeys.map(key => key.gateAccountId).join(',') : '';
    const queryKey = useMemo(() => ['v2Tickets', accountId, config.marketContractId, gateIds],
        [accountId, config.marketContractId, gateIds]);
    const [readLimited, setReadLimited] = useState(false);
    const tickets = useQuery({
        queryKey,
        retry: false,
        queryFn: async ({ signal }) => {
            const scan = ticketScanView(view, signal, setReadLimited);
            const found = await findOwnedTickets(scan, config.marketContractId, signedIn ? session.gateKeys : []);
            const publications = await ticketPublications(scan, config.marketContractId, found.tickets.map(({ ticket }) => ticket.publication_id));
            return { ...found, publications };
        },
        enabled: signedIn,
        staleTime: 30_000,
        // Returning to an open player checks its ticket below, not the entire recovery gap.
        refetchOnWindowFocus: !open, refetchOnReconnect: !open,
        // The CKD key must not leave memory through the query cache's persistence or devtools.
        gcTime: 0,
    });

    // A card refund can arrive outside this tab. Check the player first, otherwise rotate
    // through known tickets. Never run the recovery scan or request a token on a timer.
    const refreshPlayer = useRef<(() => void) | null>(null);
    const retryAfter = useRef(0);
    useEffect(() => {
        const library = tickets.data;
        if (!signedIn || !library || readLimited || tickets.isFetching) return;
        const candidates = library.tickets.filter(({ ticket }) =>
            playableStatus(ticket.status) || (ticket.status === 'refunded' && ticket.devices.length > 0));
        if (!candidates.length) return;
        const playing = candidates.find(({ ticket }) => ticket.ticket_id === open);
        const others = candidates.filter(entry => entry !== playing);
        let index = 0;
        let ticks = 0;
        let busy = false;
        let stopped = false;
        async function refresh(checkOthers = false) {
            if (busy || stopped || Date.now() < retryAfter.current || (!playing && document.hidden)) return;
            retryAfter.current = 0;
            const entry = playing && (!checkOthers || !others.length) ? playing : others[index++ % others.length];
            const previous = entry.ticket;
            busy = true;
            try {
                const next = await readTicket(view, config.marketContractId, previous.ticket_id);
                if (stopped || !next || next.ticket_public_key !== previous.ticket_public_key
                    || next.publication_id !== previous.publication_id || next.rail !== previous.rail) return;
                if (next.status === previous.status && next.device_epoch === previous.device_epoch
                    && JSON.stringify(next.devices) === JSON.stringify(previous.devices)) return;
                if (DEVICE_LINK_ENABLED && device && playableStatus(next.status) && next.device_epoch > previous.device_epoch
                    && deviceIsListed(previous, device.sessionPublicKey, Date.now())
                    && !next.devices.some(d => d.session_public_key === device.sessionPublicKey)) {
                    deviceRemoved();
                }
                client.setQueryData<typeof library>(queryKey, current => current && current === library ? {
                    ...current, tickets: current.tickets.map(item => item === entry ? { ...item, ticket: next } : item),
                } : undefined);
                if (!playableStatus(next.status) || (device && !deviceIsListed(next, device.sessionPublicKey, Date.now()))) {
                    setOpen(id => id === next.ticket_id ? null : id);
                }
            } catch (error) {
                // A failed read is not a refund. The Bridge still enforces token expiry and renewal.
                retryAfter.current = Date.now() + (error instanceof Error && error.message === 'near_view_http_429' ? 60_000 : 4000);
            } finally {
                busy = false;
            }
        }
        refreshPlayer.current = refresh;
        // Browsers on the same IP share the proxy's 60 reads/minute.
        // Check a playing video promptly. An idle or failed player needs only a slow check.
        let polls = 0;
        const timer = setInterval(() => {
            if (!playerActive && ++ticks % 3 !== 1 && !retryAfter.current) return;
            void refresh(++polls % 4 === 0);
        }, 4_000);
        const resume = () => { if (!document.hidden) void refresh(); };
        document.addEventListener('visibilitychange', resume);
        return () => {
            stopped = true;
            refreshPlayer.current = null;
            clearInterval(timer);
            document.removeEventListener('visibilitychange', resume);
        };
    }, [client, config.marketContractId, device, deviceRemoved, open, playerActive, queryKey, readLimited, signedIn, tickets.data, tickets.isFetching, view]);

    // Device operations already read final state. Don't rescan every possible ticket key.
    function updateTicket(previous: MarketTicket, next: MarketTicket) {
        if (next.ticket_id !== previous.ticket_id || next.ticket_public_key !== previous.ticket_public_key
            || next.publication_id !== previous.publication_id || next.rail !== previous.rail
            || next.device_epoch < previous.device_epoch) return;
        client.setQueryData<typeof tickets.data>(queryKey, library => library && library.tickets.some(t => t.ticket === previous)
            ? { ...library, tickets: library.tickets.map(t => t.ticket === previous ? { ...t, ticket: next } : t) }
            : undefined);
    }

    /**
     * Watch. A device in its last seven days is renewed first, silently: no confirmation, because a
     * renewal never unlinks another device. If the renewal fails the device still plays until it expires.
     */
    async function watch(ticket: MarketTicket, key: TicketKey, plan: DevicePlan) {
        const ticketId = ticket.ticket_id;
        if (!deviceSession || plan.kind !== 'renew' || !device) {
            setOpen(ticketId);
            return;
        }
        if (renewal.current) return;
        const controller = new AbortController();
        renewal.current = controller;
        setRenewing(ticketId);
        setRenewFailed(null);
        try {
            const latest = await linkDevice({ config, ticketKey: key, device, deviceSession, deps: { view }, renewOnly: true, signal: controller.signal });
            if (controller.signal.aborted) return;
            updateTicket(ticket, latest);
        } catch (error) {
            if (controller.signal.aborted) return;
            if (error instanceof DeviceLinkError && error.message === 'device_session_revoked') return deviceRemoved();
            if (error instanceof DeviceLinkError && ['device_removed', 'ticket_not_playable', 'ticket_not_found'].includes(error.message)) {
                setOpen(null);
                await tickets.refetch();
                return;
            }
            setRenewFailed(ticketId);
        } finally {
            renewal.current = null;
            setRenewing(null);
        }
        setOpen(ticketId);
    }

    if (!signedIn) {
        return <Card lang={turkish ? 'tr' : 'en'} className="mx-auto grid max-w-4xl overflow-hidden rounded-2xl md:grid-cols-2">
            <div aria-hidden="true" className="min-h-36 bg-[url('/hero-concert.webp')] bg-cover bg-center min-[360px]:min-h-52 md:min-h-96" />
            <div className="min-w-0 space-y-4 self-center p-4 sm:space-y-5 sm:p-9">
                <Ticket className="size-7 text-spotlight" aria-hidden="true" />
                <h1 className="page-heading">{title}</h1>
                <p className="leading-relaxed text-zinc-300">{turkish
                    ? 'Gösterimlerini görmek için biletlerini aldığın hesapla giriş yap.'
                    : 'Sign in with the account you used to get your tickets. You’ll find your screenings here.'}</p>
                <SignInPanel turkish={turkish} />
            </div>
        </Card>;
    }

    return <div lang={turkish ? 'tr' : 'en'} className="mx-auto max-w-5xl space-y-5 sm:space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-2">
            <h1 className="page-heading">{title}</h1>
            <Button variant="ghost" className="min-h-11 gap-2 text-zinc-300" onClick={signOut}><LogOut className="size-4" aria-hidden="true" />{turkish ? 'Çıkış yap' : 'Sign out'}</Button>
        </div>
        {session.direct?.linkToken && <DirectLogin link turkish={turkish} />}
        {config.direct?.walletEnabled && <DirectWalletButton tr={turkish} />}
        {readLimited && <p role="status">{turkish ? 'Çok fazla sorgu yapıldı. Bilet kontrolü bir dakika içinde devam edecek.'
            : 'Too many requests. Your ticket check will resume in one minute.'}</p>}
        {tickets.isLoading && !readLimited && <p className="flex items-center gap-2 text-white/70" role="status"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />{turkish ? 'Biletlerin aranıyor…' : 'Looking for your tickets…'}</p>}
        {tickets.isError && <p className="text-red-300" role="alert">{turkish ? 'Biletlerin yüklenemedi.' : 'Your tickets could not be loaded.'}{' '}
            <button className="min-h-11 underline" disabled={tickets.isFetching} onClick={() => void tickets.refetch()}>{turkish ? 'Tekrar dene' : 'Try again'}</button>
        </p>}
        {deviceError && <p className="text-red-300" role="alert">{turkish ? 'Bu tarayıcıda gösterim başlatılamıyor. Başka bir tarayıcı dene.' : 'This browser cannot create a playback key, so tickets cannot be played here.'}</p>}
        {tickets.data?.tickets.length === 0 && !tickets.isError && pendingGates.length === 0 && <Card className="space-y-4 rounded-2xl p-8 text-center">
            <Ticket className="mx-auto size-8 text-indigo-300" aria-hidden="true" />
            <p className="text-lg font-medium">{turkish ? 'Henüz biletin yok.' : 'You have no tickets yet.'}</p>
            {config.privateLoginFingerprint && <p className="text-sm text-white/70">{turkish
                ? 'Daha önce bilet aldıysan çıkış yapıp satın alırken kullandığın Google hesabıyla veya geçiş anahtarıyla tekrar gir.'
                : 'Already bought a ticket? Sign out and use the same Google account or passkey you used at checkout.'}</p>}
            {(FEATURE_FLAGS.enableStream || FEATURE_FLAGS.enableDerivedReadModel) &&
                <Button asChild className="min-h-11 rounded-full"><Link href="/discover">{turkish ? 'Gösterimleri keşfet' : 'Browse screenings'}</Link></Button>}
        </Card>}
        {pendingGates.length > 0 && <Card className="space-y-3 p-5">
            <p className="text-sm text-white/80">
                {turkish ? 'Güvenlik güncellemesinden önce aldığın biletleri görmek için aynı hesapla bir kez daha giriş yapman gerekebilir.'
                    : 'Tickets bought before a security update of our sign-in may need one more sign-in to show up here. It opens the same sign-in window and uses the same account.'}
            </p>
            {pendingGates.map((gate) => <div key={gate.gateAccountId} className="space-y-1">
                <Button variant="outline" className="min-h-11 max-w-full gap-2 whitespace-normal [overflow-wrap:anywhere]" disabled={gate.state === 'signing_in'} onClick={() => unlockGate(gate.gateAccountId)}>
                    {gate.state === 'signing_in' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                    {turkish ? 'Eski biletleri bul' : 'Find earlier tickets'}{pendingGates.length > 1 ? ` (${gate.gateAccountId})` : ''}
                </Button>
                {gate.state === 'error' && <p className="text-sm text-red-300" role="alert">
                    {gate.error === 'ckd_account_changed'
                        ? (turkish ? 'Bu kez farklı bir hesap seçtin. Burada kullandığın hesapla giriş yap.' : 'That sign-in belongs to a different account. Sign in with the account you used here.')
                        : gate.error === 'popup_blocked' ? (turkish ? 'Giriş penceresi engellendi. Açılır pencerelere izin verip tekrar dene.' : 'Your browser blocked the sign-in window. Allow pop-ups and try again.')
                            : (turkish ? 'Giriş tamamlanamadı. Tekrar dene.' : 'The sign-in did not complete. Please try again.')}
                </p>}
            </div>)}
        </Card>}
        {deviceSession && device && tickets.data && !tickets.isError && !pendingGates.length &&
            <LinkedDevices deviceSession={deviceSession} tickets={tickets.data.tickets} current={device.sessionPublicKey} tr={turkish}
                updatedAt={tickets.dataUpdatedAt} refresh={async () => {
                    const result = await tickets.refetch({ throwOnError: true });
                    if (!result.data) throw new Error('tickets_unavailable');
                    if (!result.data.tickets.some(({ ticket }) => ticket.ticket_id === open && deviceIsListed(ticket, device.sessionPublicKey, Date.now()))) {
                        setOpen(null);
                    }
                    return result.data.tickets;
                }} />}
        {tickets.data?.tickets.map(({ key, ticket }) => {
            const plan = device ? devicePlan(ticket, device.sessionPublicKey, tickets.dataUpdatedAt) : null;
            const item = tickets.data.publications.get(ticket.publication_id);
            const takenDown = item?.availability === 'TAKEDOWN';
            // A taken-down video cannot be played; the Bridge refuses it too.
            const playable = playableStatus(ticket.status) && !takenDown;
            const showingPlayer = playable && plan && plan.kind !== 'link' && open === ticket.ticket_id;
            const name = screeningTitle(item, ticket.publication_id, turkish);
            return <Card key={ticket.ticket_id} className="space-y-4 overflow-clip rounded-2xl p-4 sm:p-5">
                <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
                    {!showingPlayer && <div className="relative aspect-video w-full overflow-hidden rounded-xl sm:w-52"><ScreeningCover item={item} /></div>}
                    <div className="min-w-0 flex-1 basis-36">
                        <h2 className="text-2xl font-semibold leading-tight tracking-tight [overflow-wrap:anywhere] sm:text-[1.75rem]">{name}</h2>
                        {!showingPlayer && <p className="mt-2 text-sm tabular-nums text-muted-foreground">
                            {ticketPrice(ticket, turkish)} · {new Date(Number(ticket.purchased_at_ms)).toLocaleDateString(turkish ? 'tr-TR' : 'en-GB')}
                        </p>}
                    </div>
                    {showingPlayer ? <Button variant="ghost" size="icon" className="size-11 rounded-full"
                        aria-label={turkish ? 'Oynatıcıyı kapat' : 'Close player'} onClick={() => setOpen(null)}>
                        <X aria-hidden="true" />
                    </Button> : <span role="status" className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-semibold before:size-1.5 before:rounded-full before:bg-current ${playable ? 'bg-spotlight/10 text-spotlight' : 'bg-secondary text-zinc-300'}`}>
                        {ticket.status === 'refunded' && ticket.devices.length > 0 ? (turkish ? 'İade işleniyor' : 'Refund processing')
                            : takenDown && playableStatus(ticket.status)
                            ? (turkish ? 'Kaldırıldı' : 'Removed')
                            : (turkish ? STATUS_LABELS_TR : STATUS_LABELS)[ticket.status]}
                    </span>}
                </div>
                <div className="flex flex-wrap items-center gap-3 [--ticket-inset:1rem] empty:hidden sm:[--ticket-inset:1.25rem] [&>div]:w-full">
                    {playable && plan && device && <TicketDeviceArea turkish={turkish} linkEnabled={!!deviceSession} plan={plan}
                        open={open === ticket.ticket_id} renewing={renewing === ticket.ticket_id} renewFailed={renewFailed === ticket.ticket_id}
                        onWatch={() => void watch(ticket, key, plan)}
                        player={() => <TicketPlayer bridgeUrl={config.bridgeUrl} network={config.auth.network} contractId={config.marketContractId}
                            ticketId={ticket.ticket_id} device={device} firstPlay={ticket.status === 'purchased'}
                            title={name} cover={<ScreeningCover item={item} />} onActiveChange={setPlayerActive} onTicketChange={() => refreshPlayer.current?.()} />}
                        link={(linkPlan) => deviceSession && <DeviceLink deviceSession={deviceSession} onRemoved={deviceRemoved} tr={turkish} config={config} view={view} ticketKey={key} device={device} plan={linkPlan}
                            onLinked={next => { updateTicket(ticket, next); setOpen(ticket.ticket_id); }}
                            onStale={async () => {
                                const next = await readTicket(view, config.marketContractId, ticket.ticket_id).catch(() => null);
                                if (next) updateTicket(ticket, next);
                            }} />} />}
                    {takenDown && <p className="text-sm text-amber-200">{turkish ? 'Bu gösterim kaldırıldığı için artık izlenemiyor.' : 'This video was removed and can no longer be watched.'}</p>}
                    {!showingPlayer && (ticket.rail === 'card' ? <details className="ticket-rule group w-full pt-1 text-sm">
                        <summary className="flex min-h-11 cursor-pointer items-center gap-2">{turkish ? 'Kartla ödeme ve iade' : 'Card payment and refunds'}<ChevronDown aria-hidden="true" className="size-4 group-open:rotate-180" /></summary>
                        <p className="text-zinc-300">{turkish ? 'İade istemek için bilet kodunla destek ekibine e-posta gönder. Video açılmadıysa sorunu anlat. Onaylanan tutar ödeme yaptığın karta döner.'
                            : 'To request a refund, email support with your ticket code. If the video didn’t play, describe the problem. Approved refunds go back to the card you used.'}</p>
                        <p className="mt-2">{turkish ? 'Bilet kodu' : 'Ticket code'} · {watermarkCode(ticket.ticket_id)}</p>
                        <a className="inline-flex min-h-11 items-center underline underline-offset-4" href={`mailto:contact@youtick.net?subject=Ticket%20${watermarkCode(ticket.ticket_id)}`}>contact@youtick.net</a>
                    </details> : <RefundRequest binding={{ network: config.auth.network, contractId: config.marketContractId }}
                        purchase={ticket} ticket={key} accountId={session.wallet?.accountId ?? session.accountId} paymentServiceUrl={config.paymentServiceUrl}
                        takenDown={takenDown} turkish={turkish} onChange={() => void tickets.refetch()} />)}
                </div>
            </Card>;
        })}
    </div>;
}
