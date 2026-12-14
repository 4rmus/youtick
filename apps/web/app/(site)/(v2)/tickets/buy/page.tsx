import { appTitle } from '@/app/(site)/app-title';
import { Instrument_Sans } from 'next/font/google';
import { BuyTicket } from '@/components/v2/BuyTicket';

const sans = Instrument_Sans({ subsets: ['latin', 'latin-ext'], axes: ['wdth'], variable: '--font-instrument-sans' });

export async function generateMetadata() {
    return { title: await appTitle('/tickets/buy', 'Screening'), robots: { index: false, follow: false } };
}

export default async function BuyTicketPage({ searchParams }: { searchParams: Promise<{ publication?: string | string[] }> }) {
    const { publication } = await searchParams;
    const id = typeof publication === 'string' ? publication : null;
    // Following a related work must not reuse another screening’s consent or purchase state.
    return <div className={`${sans.variable} min-h-[calc(100svh-4rem)] bg-[#0b0b0c] font-landing`}>
        <BuyTicket key={id} publicationId={id} />
    </div>;
}
