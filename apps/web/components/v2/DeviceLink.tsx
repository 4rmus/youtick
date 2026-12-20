'use client';

import { useEffect, useRef, useState } from 'react';
import { Loader2, MonitorSmartphone } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { TicketKey } from '@/lib/ticket-keys/keys';
import type { V2Config } from '@/lib/v2/config';
import type { DeviceKey } from '@/lib/v2/device-key';
import { DeviceLinkError, deviceLinkErrorMessage, linkDevice, MAX_TICKET_DEVICES, type DevicePlan } from '@/lib/v2/devices';
import type { MarketTicket, ViewContract } from '@/lib/v2/tickets';

export const DEVICE_LINK_HINT = `No payment and nothing to approve. A ticket plays on up to ${MAX_TICKET_DEVICES} devices; `
    + 'each stays linked for 30 days and is renewed when you watch on it.';

export function DeviceLink(props: {
    tr?: boolean;
    config: V2Config;
    view: ViewContract;
    ticketKey: TicketKey;
    device: DeviceKey;
    deviceSession: string;
    onRemoved: () => void;
    plan: Extract<DevicePlan, { kind: 'link' }>;
    onLinked: (ticket: MarketTicket) => void | Promise<void>;
    /** Reloads the ticket when its devices changed after the page read them, before a new click. */
    onStale?: () => void | Promise<void>;
}) {
    const { tr = false } = props;
    const [linking, setLinking] = useState(false);
    const operation = useRef<AbortController | null>(null);
    useEffect(() => () => operation.current?.abort(), []);
    const [error, setError] = useState<string | null>(null);

    async function link() {
        if (operation.current) return;
        const controller = new AbortController();
        operation.current = controller;
        setLinking(true);
        setError(null);
        try {
            const ticket = await linkDevice({
                config: props.config, ticketKey: props.ticketKey, device: props.device, deps: { view: props.view },
                deviceSession: props.deviceSession, signal: controller.signal,
            });
            if (!controller.signal.aborted) await props.onLinked(ticket);
        } catch (failure) {
            const code = failure instanceof DeviceLinkError ? failure.message : '';
            if (controller.signal.aborted) return;
            if (code === 'device_session_revoked') return props.onRemoved();
            setError(code);
            if (code === 'eviction_not_confirmed' || code === 'device_epoch_stale') await props.onStale?.();
        } finally {
            operation.current = null;
            setLinking(false);
        }
    }

    if (props.plan.full) {
        return <p className="text-sm text-amber-100">{tr
            ? 'Cihaz sınırına ulaştın. Önce Bağlı cihazlar bölümünden bir cihaz kaldır.'
            : 'Device limit reached. Remove a device under Linked devices first.'}</p>;
    }

    return <div className="flex flex-col items-start gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-5 [&>p]:min-w-0 sm:[&>p]:flex-1 sm:[&>p]:basis-56 [&>[role=alert]]:basis-full">
        <Button className="min-h-11 gap-2" disabled={linking} onClick={() => void link()}>
            {linking
                ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                : <MonitorSmartphone className="h-4 w-4" aria-hidden="true" />}
            {linking ? (tr ? 'Cihaz bağlanıyor…' : 'Linking this device…') : (tr ? 'Bu cihazda izle' : 'Watch on this device')}
        </Button>
        <p className="text-sm text-white/60">{tr
            ? `Ek ücret veya ödeme onayı gerekmez. Biletine en fazla ${MAX_TICKET_DEVICES} cihaz bağlayabilirsin. Bağlantı 30 gün geçerlidir ve son hafta izlediğinde yenilenir.`
            : DEVICE_LINK_HINT}</p>
        {error !== null && <p className="text-sm text-red-300" role="alert">{deviceLinkErrorMessage(error, tr)}</p>}
    </div>;
}
