import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { previewScreensEnabled, v2Config } from '@/lib/v2/config';

export default async function V2Layout({ children }: { children: React.ReactNode }) {
    if (previewScreensEnabled() && (await headers()).get('host') === 'preview.youtick.net') return children;
    if (!v2Config()) notFound();
    return children;
}
