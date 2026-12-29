'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { ViewerEntry, ViewerPortal } from '@/lib/v2/viewer-portal';
import type { DeviceKey } from '@/lib/v2/device-key';
import { DeviceLinkError, devicePlan, linkDevice } from '@/lib/v2/devices';
import { playableStatus, readTicket, type MarketTicket, type TicketPublication } from '@/lib/v2/tickets';
import { useNearAuthV2 } from './NearAuthV2Provider';
import { screeningTitle } from './ScreeningCover';
import { TicketPlayer } from './TicketPlayer';

interface Row {
    ticket: MarketTicket;
    plan: ReturnType<typeof devicePlan>;
    entry?: ViewerEntry;
    title: string;
}

// Keep this library out of the classic CKD key list and the query cache.
// An explicit Google sign-in is the only source of a new link capability.
export function ViewerCards({ portal, device, deviceSession, tr, known, remember }: {
    portal: ViewerPortal; device: DeviceKey; deviceSession: string; tr: boolean;
    known: readonly string[]; remember: (id: string) => void;
}) {
    const { view, config, deviceRemoved } = useNearAuthV2();
    const [rows, setRows] = useState<Row[]>([]);
    const [state, setState] = useState<'idle' | 'busy' | 'failed' | 'empty'>('idle');
    const [open, setOpen] = useState<string | null>(null);
    const session = useRef<AbortController | null>(null);
    const market = config.marketContractId;

    const read = useCallback(async (id: string, entry?: ViewerEntry): Promise<Row | null> => {
        const ticket = await readTicket(view, market, id);
        if (!ticket || ticket.rail !== 'card' || !playableStatus(ticket.status)
            || (entry && ticket.publication_id !== entry.publicationId)) return null;
        const plan = devicePlan(ticket, device.sessionPublicKey, Date.now());
        if (!entry && plan.kind === 'link') return null;
        const publication = await view<TicketPublication | null>(market, 'get_publication', { publication_id: ticket.publication_id });
        if (!publication || publication.publication_id !== ticket.publication_id
            || !['ACTIVE', 'SALES_SUSPENDED'].includes(publication.availability)) return null;
        return { ticket, entry, plan, title: screeningTitle(publication, ticket.publication_id, tr) };
    }, [device, market, view, tr]);

    useEffect(() => {
        let active = true;
        void Promise.all(known.map(id => read(id))).then(items => {
            if (active && !session.current) setRows(items.filter((row): row is Row => !!row));
        }).catch(() => { if (active) setState('failed'); });
        return () => { active = false; };
    }, [known, read]);
    useEffect(() => () => session.current?.abort(), [device, market, deviceSession]);

    const refresh = useCallback(async (id: string) => {
        const row = await read(id);
        if (row) {
            setRows(list => list.map(r => r.ticket.ticket_id === id ? row : r));
        } else {
            setRows(list => list.filter(r => r.ticket.ticket_id !== id));
            setOpen(current => current === id ? null : current);
        }
    }, [read]);

    useEffect(() => {
        if (!open) return;
        const timer = setInterval(() => void refresh(open).catch(() => setOpen(null)), 30_000);
        return () => clearInterval(timer);
    }, [open, refresh]);

    async function discover() {
        session.current?.abort();
        const controller = new AbortController();
        session.current = controller;
        setState('busy');
        setRows([]);
        setOpen(null);
        try {
            const entries = await portal.recover(device, controller.signal);
            const found: Row[] = [];
            for (const entry of entries) {
                controller.signal.throwIfAborted();
                const row = await read(entry.ticketId, entry);
                if (row) found.push(row);
            }
            controller.signal.throwIfAborted();
            setRows(found);
            setState(found.length ? 'idle' : 'empty');
        } catch {
            if (!controller.signal.aborted) setState('failed');
            controller.abort();
        }
    }

    async function select(row: Row) {
        setState('busy');
        const signal = session.current?.signal;
        try {
            const fresh = await read(row.ticket.ticket_id, row.entry);
            if (!fresh) throw new Error('invalid_ticket');
            const { plan } = fresh;
            if (plan.kind === 'link') {
                if (!row.entry || !signal || plan.full || fresh.ticket.device_epoch !== row.ticket.device_epoch) {
                    throw new Error('new_login_required');
                }
                const ticket = await linkDevice({ config, deviceSession, ticketKey: row.entry, device, deps: { view }, signal });
                signal.throwIfAborted();
                remember(ticket.ticket_id);
                await refresh(ticket.ticket_id);
            } else {
                signal?.throwIfAborted();
                setOpen(fresh.ticket.ticket_id);
            }
            setState('idle');
        } catch (error) {
            if (signal?.aborted) return;
            if (error instanceof DeviceLinkError && error.message === 'device_session_revoked') return deviceRemoved();
            setOpen(null);
            setState('failed');
        }
    }

    return <section className="space-y-3">
        <Button variant="outline" className="min-h-11 whitespace-normal" disabled={state === 'busy'} onClick={discover}>
            {tr ? 'Google ile kart biletlerimi bul' : 'Find my card tickets with Google'}
        </Button>
        {state === 'busy' && <p role="status">{tr ? 'Biletlerin kontrol ediliyor…' : 'Checking your tickets…'}</p>}
        {state === 'failed' && <p role="alert">{tr ? 'Google ile yeniden giriş yaparak tekrar dene.' : 'Sign in with Google again to retry.'}</p>}
        {state === 'empty' && <p role="status">{tr ? 'Bu Google hesabında bilet bulunamadı.' : 'No tickets found for this Google account.'}</p>}
        {rows.map(row => {
            const { ticket, title, plan } = row;
            return <article key={ticket.ticket_id} className="space-y-3 rounded-xl border p-4">
                <h2 className="break-words font-medium">{title}</h2>
                {open === ticket.ticket_id
                    ? <TicketPlayer bridgeUrl={config.bridgeUrl} network={config.auth.network} contractId={market}
                        ticketId={ticket.ticket_id} device={device} title={title} firstPlay={ticket.status === 'purchased'}
                        onTicketChange={() => void refresh(ticket.ticket_id).catch(() => setOpen(null))} />
                    : plan.kind === 'link' && plan.full
                        ? <p>{tr ? 'Önce bir cihazı kaldır.' : 'Remove a device first.'}</p>
                        : <Button className="min-h-11" disabled={state === 'busy'} onClick={() => select(row)}>
                            {plan.kind === 'link' ? (tr ? 'Bu cihazı bağla' : 'Link this device') : (tr ? 'İzle' : 'Watch')}
                        </Button>}
            </article>;
        })}
    </section>;
}
