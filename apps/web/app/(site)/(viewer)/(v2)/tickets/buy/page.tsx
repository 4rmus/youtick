import { headers } from 'next/headers';
import { isScreenPreview, v2Config } from '@/lib/v2/config';
import { PreviewScreen } from '@/components/v2/PreviewScreen';
import { screeningCard } from '@/lib/v2/screening-card';
import { appTitle } from '@/app/(site)/app-title';
import { Instrument_Sans } from 'next/font/google';
import { BuyTicket } from '@/components/v2/BuyTicket';

const sans = Instrument_Sans({ subsets: ['latin', 'latin-ext'], axes: ['wdth'], variable: '--font-instrument-sans' });

type Props = { searchParams: Promise<{ publication?: string | string[] }> };

async function publicationId({ searchParams }: Props) {
    const { publication } = await searchParams;
    return typeof publication === 'string' ? publication : null;
}

export async function generateMetadata(props: Props) {
    const card = await screeningCard(v2Config(), await publicationId(props), await headers());
    return { title: await appTitle('/tickets/buy', 'Screening'), ...card, robots: { index: false, follow: false } };
}

export default async function BuyTicketPage(props: Props) {
    if (isScreenPreview('/tickets/buy')) return <PreviewScreen screen="buy" />;
    const id = await publicationId(props);
    // Following a related work must not reuse another screening’s consent or purchase state.
    return <div className={`${sans.variable} min-h-[calc(100svh-4rem)] bg-[#0b0b0c] font-landing`}>
        <BuyTicket key={id} publicationId={id} />
    </div>;
}
