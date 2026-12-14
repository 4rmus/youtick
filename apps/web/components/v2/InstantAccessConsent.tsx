'use client';

import Link from 'next/link';
import { INSTANT_ACCESS_CONSENT_TEXT, INSTANT_ACCESS_CONSENT_TEXT_TR } from './instant-access-consent';

/** The instant-access consent checkbox; the caller keeps it unticked until the buyer ticks it. */
export function InstantAccessConsent({ checked, onChange, disabled, tr = false }: { tr?: boolean; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) {
    return <div className="space-y-1">
        <label className="flex cursor-pointer items-start gap-3 text-sm leading-relaxed text-zinc-200">
            <input type="checkbox" name="instant-access-consent" className="mt-0.5 size-5 shrink-0 accent-indigo-400"
                checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
            <span>{tr ? INSTANT_ACCESS_CONSENT_TEXT_TR : INSTANT_ACCESS_CONSENT_TEXT}</span>
        </label>
        <p className="pl-8 text-sm text-zinc-400">
            <Link className="text-zinc-200 underline underline-offset-2" target="_blank" rel="noopener noreferrer" href="/terms">{tr ? 'Koşullar' : 'Terms'}</Link>
            {' · '}
            <Link className="text-zinc-200 underline underline-offset-2" target="_blank" rel="noopener noreferrer" href="/refund-policy">{tr ? 'İade politikası' : 'Refund policy'}</Link>
            <span className="block text-xs">{tr ? 'İngilizce, yeni sekmede açılır.' : 'Opens in a new tab.'}</span>
        </p>
    </div>;
}
