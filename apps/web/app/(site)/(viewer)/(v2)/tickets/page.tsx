import { appTitle } from '@/app/(site)/app-title';
import { PageShell } from '@/components/PageShell';
import { MyTickets } from '@/components/v2/MyTickets';

export async function generateMetadata() {
    return { title: await appTitle('/tickets', 'My tickets'), robots: { index: false, follow: false } };
}

export default function TicketsPage() {
    return <PageShell><MyTickets /></PageShell>;
}
