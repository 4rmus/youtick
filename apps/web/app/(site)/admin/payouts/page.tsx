import { notFound } from 'next/navigation';
import { PageShell } from '@/components/PageShell';
import { PayoutReview } from '@/components/v2/PayoutReview';
import { v2Config } from '@/lib/v2/config';

export const metadata = { title: 'Creator payments', robots: { index: false, follow: false } };

export default function PayoutsPage() {
    const config = v2Config();
    if (!config?.direct?.cardPayoutsEnabled || !config.paymentServiceUrl || config.auth.network !== 'testnet' || !config.marketContractId.endsWith('.testnet')) notFound();
    return <PageShell><PayoutReview /></PageShell>;
}
