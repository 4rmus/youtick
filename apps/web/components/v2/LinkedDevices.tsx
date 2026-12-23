'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { revokeDevice } from '@/lib/v2/devices';
import type { OwnedTicket } from '@/lib/v2/tickets';
import { useNearAuthV2 } from './NearAuthV2Provider';

// Group only this signed-in library. The same browser key may also belong to another account.
function linkedDevices(tickets: OwnedTicket[], now: number) {
    const devices = new Map<string, { tickets: OwnedTicket[]; linked: number }>();
    for (const entry of tickets) {
        for (const device of entry.ticket.devices) {
            if (Number(device.expires_at_ms) <= now) continue;
            const group = devices.get(device.session_public_key) ?? { tickets: [], linked: 0 };
            group.tickets.push(entry);
            group.linked = Math.max(group.linked, Number(device.authorized_at_ms));
            devices.set(device.session_public_key, group);
        }
    }
    return devices;
}

export function LinkedDevices({ tickets, current, tr, updatedAt, refresh, deviceSession }: {
    tickets: OwnedTicket[]; deviceSession: string; current: string; tr: boolean; updatedAt: number; refresh: () => Promise<OwnedTicket[]>;
}) {
    const { config, view, deviceRemoved, beginSelfRemoval } = useNearAuthV2();
    const [choice, setChoice] = useState<{ session: string; tickets: OwnedTicket[] } | null>(null);
    const [status, setStatus] = useState<'idle' | 'removing' | 'removed' | 'error'>('idle');
    const [lastTarget, setLastTarget] = useState<string | null>(null);
    const operation = useRef<AbortController | null>(null);
    useEffect(() => () => operation.current?.abort(), []);
    const devices = linkedDevices(tickets, updatedAt);
    const busy = status === 'removing';

    async function remove() {
        if (!choice || operation.current) return;
        const controller = new AbortController();
        operation.current = controller;
        setLastTarget(choice.session);
        setStatus('removing');
        setChoice(null);
        const finish = choice.session === current ? beginSelfRemoval() : undefined;
        let removed = false;
        const error = await revokeDevice({ config, deviceSession, sessionPublicKey: choice.session, tickets: choice.tickets,
            onConfirmed: () => { removed = true; }, deps: { view }, signal: controller.signal }).then(() => null, (reason: unknown) => reason);
        finish?.(removed || !error, !!error);
        if (controller.signal.aborted) return;
        if (finish && (removed || !error)) return;
        if (error instanceof Error && error.message === 'device_session_revoked') return deviceRemoved();
        // Keep actions locked until the library reflects any removals that did succeed.
        const latest = await refresh().catch(() => null);
        operation.current = null;
        setStatus(!error && latest && !linkedDevices(latest, Date.now()).has(choice.session) ? 'removed' : 'error');
    }

    const stillLinked = lastTarget !== null && devices.has(lastTarget);
    if ((status === 'error' && !stillLinked) || (status === 'removed' && stillLinked)) setStatus('idle');
    if (!devices.size && status === 'idle') return null;
    return <details className="rounded-2xl border border-white/15 px-4 text-sm">
        <summary className="cursor-pointer py-4 font-medium">{tr ? 'Bağlı cihazlar' : 'Linked devices'}</summary>
        <div className="space-y-3 pb-4">
            {[...devices].map(([session, group]) => <div key={session} className="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <p>{session === current ? (tr ? 'Bu tarayıcı' : 'This browser') : (tr ? 'Diğer tarayıcı' : 'Other browser')} · <code>{session.slice(-8)}</code></p>
                    <p className="text-zinc-400">{tr ? 'Son bağlantı' : 'Last linked'} · {new Date(group.linked).toLocaleDateString(tr ? 'tr-TR' : 'en-GB')}</p>
                </div>
                <Button variant="outline" className="min-h-11" disabled={busy || !!choice}
                    aria-label={(tr ? 'Kaldır ' : 'Remove ') + session.slice(-8)}
                    onClick={() => { setChoice({ session, tickets: group.tickets }); setStatus('idle'); }}>
                    {tr ? 'Kaldır' : 'Remove'}
                </Button>
            </div>)}
            {choice && <div role="alertdialog" aria-label={tr ? 'Cihazı kaldır' : 'Remove device'} className="space-y-3 rounded-xl bg-white/5 p-3">
                <p>{tr ? `${choice.session.slice(-8)} kodlu cihaz ${choice.tickets.length} biletten kaldırılacak.`
                    : `Remove device ${choice.session.slice(-8)} from ${choice.tickets.length} ${choice.tickets.length === 1 ? 'ticket' : 'tickets'}?`}</p>
                <p className="text-zinc-300">{tr ? 'Bu cihazda YouTick oturumu kapanacak. Tekrar bağlamak için yeniden giriş gerekecek. Mevcut izleme izni en fazla 3 dakika daha sürebilir.'
                    : 'YouTick will sign out on that device. Linking it again requires a new sign-in. Current playback access may last up to 3 more minutes.'}</p>
                <div className="flex flex-wrap gap-2">
                    <Button variant="outline" className="min-h-11" onClick={() => setChoice(null)}>{tr ? 'Vazgeç' : 'Cancel'}</Button>
                    <Button className="min-h-11" onClick={() => void remove()}>{tr ? 'Tüm biletlerden kaldır' : 'Remove from all tickets'}</Button>
                </div>
            </div>}
            {busy && <p role="status">{tr ? 'Biletler kontrol ediliyor…' : 'Checking tickets…'}</p>}
            {status === 'removed' && <p role="status">{tr ? 'Cihaz kaldırıldı.' : 'Device removed.'}</p>}
            {status === 'error' && <p role="alert">{tr ? 'Kaldırma tüm biletlerde doğrulanamadı. Kalan bağlantıları kontrol et.'
                : 'Removal could not be confirmed for every ticket. Check the remaining links.'}</p>}
        </div>
    </details>;
}
