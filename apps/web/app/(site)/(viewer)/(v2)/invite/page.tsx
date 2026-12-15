import { notFound } from 'next/navigation';
import { v2Config } from '@/lib/v2/config';
import { appTitle } from '@/app/(site)/app-title';
import { PageShell } from '@/components/PageShell';
import { InviteAccept } from '@/components/v2/InviteAccept';

export async function generateMetadata() {
    return { title: await appTitle('/invite', 'Invite'), robots: { index: false, follow: false }, referrer: 'no-referrer' as const };
}

export default async function InvitePage({ searchParams }: { searchParams: Promise<{ code?: string | string[] }> }) {
    if (!v2Config()) notFound();
    const { code } = await searchParams;
    return <PageShell className="flex items-center justify-center"><InviteAccept code={typeof code === 'string' ? code : null} /></PageShell>;
}
