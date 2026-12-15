import { appTitle } from '@/app/(site)/app-title';
import { PageShell } from '@/components/PageShell';
import { MyTickets } from '@/components/v2/MyTickets';
import { PreviewScreen } from '@/components/v2/PreviewScreen';
import { isScreenPreview } from '@/lib/v2/config';

export async function generateMetadata() {
    return { title: await appTitle('/tickets', 'My tickets'), robots: { index: false, follow: false } };
}

export default function TicketsPage() {
    if (isScreenPreview('/tickets')) return <PreviewScreen screen="tickets" />;
    return <PageShell><MyTickets /></PageShell>;
}
