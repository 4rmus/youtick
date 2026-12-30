'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';

export function LocalBanner() {
    const pathname = usePathname();
    const { turkish } = useBrowserLanguages();
    const tr = pathname === '/tr' || pathname.startsWith('/tr/') || turkish;
    return <aside lang={tr ? 'tr' : 'en'} className="flex flex-wrap items-center justify-center gap-x-4 bg-amber-100 px-4 text-center text-sm text-zinc-950">
        <span className="py-2">{tr
            ? 'Yerel test · Veriler örnektir. Google girişi ve kart ödemesi simüle edilir.'
            : 'Local test · Sample data only. Google sign-in and card payments are simulated.'}</span>
        <div className="flex items-center gap-4">
            <Link className="inline-flex min-h-11 items-center underline" href="/discover">{tr ? 'Keşfet' : 'Discover'}</Link>
            <Link className="inline-flex min-h-11 items-center underline" href="/tickets">{tr ? 'Biletlerim' : 'My tickets'}</Link>
            <Link className="inline-flex min-h-11 items-center underline" href="/studio">{tr ? 'Stüdyo' : 'Studio'}</Link>
        </div>
    </aside>;
}
