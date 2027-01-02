'use client';

import { useEffect, useEffectEvent, useRef } from 'react';
import type { DeviceKey } from '@/lib/v2/device-key';
import { DEVICE_LINK_ENABLED } from '@/lib/v2/devices';
import { deviceIsListed, playableStatus, readTicket, type MarketTicket } from '@/lib/v2/tickets';
import { useNearAuthV2 } from './NearAuthV2Provider';

export function useTicketRefresh(
    entries: readonly { ticket: MarketTicket }[] | undefined,
    open: string | null,
    device: DeviceKey | null,
    playerActive: boolean,
    update: (previous: MarketTicket, next: MarketTicket) => void,
) {
    const { config, view, deviceRemoved } = useNearAuthV2();
    const changed = useEffectEvent(update);
    // A card refund can arrive outside this tab. Check the player first, otherwise rotate
    // through known tickets. Never run the recovery scan or request a token on a timer.
    const refreshPlayer = useRef<(() => void) | null>(null);
    const retryAfter = useRef(0);
    useEffect(() => {
        if (!entries) return;
        const candidates = entries.filter(({ ticket }) =>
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
                    || next.publication_id !== previous.publication_id || next.rail !== previous.rail
                    || next.device_epoch < previous.device_epoch) return;
                // Device access can expire without a new Market write.
                const expired = entry === playing && device && !deviceIsListed(next, device.sessionPublicKey, Date.now());
                if (!expired && next.status === previous.status && next.device_epoch === previous.device_epoch
                    && JSON.stringify(next.devices) === JSON.stringify(previous.devices)) return;
                if (DEVICE_LINK_ENABLED && device && playableStatus(next.status) && next.device_epoch > previous.device_epoch
                    && deviceIsListed(previous, device.sessionPublicKey, Date.now())
                    && !next.devices.some(d => d.session_public_key === device.sessionPublicKey)) {
                    deviceRemoved();
                }
                changed(previous, next);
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
    }, [config.marketContractId, device, deviceRemoved, open, playerActive, entries, view]);
    return refreshPlayer;
}
