'use client';

import { usePathname } from 'next/navigation';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { TURKISH_APP_TITLES } from '@/lib/v2/page-titles';

export default function Error({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
    const pathname = usePathname();
    const { turkish } = useBrowserLanguages();
    const tr = pathname === '/tr' || pathname.startsWith('/tr/') || (turkish && Object.hasOwn(TURKISH_APP_TITLES, pathname));
    return (
        <div lang={tr ? 'tr' : 'en'} className="flex min-h-screen items-center justify-center bg-black px-4 text-center text-white">
            <div>
                <h1 className="text-2xl font-bold">{tr ? 'Bir sorun oluştu' : 'Something went wrong'}</h1>
                <p className="mt-3 text-zinc-400">{tr ? 'İşlem tamamlanamadı. Tekrar deneyebilirsin.' : 'The request failed safely. Try again.'}</p>
                <button className="mt-6 rounded-lg bg-white px-5 py-2 text-black" onClick={reset}>{tr ? 'Tekrar dene' : 'Try again'}</button>
            </div>
        </div>
    );
}
