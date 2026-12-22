import { createRoot } from 'react-dom/client';
import { QueryProvider } from '@/components/providers/QueryProvider';
import ViewerLayout from '@/app/(site)/(viewer)/layout';
import V2Layout from '@/app/(site)/(viewer)/(v2)/layout';
import DiscoverPage from '@/app/(site)/(viewer)/discover/page';
import { ApplyPage } from '@/components/apply/ApplyPage';
import { LandingPage } from '@/components/landing/LandingPage';
import { Navbar } from '@/components/Navbar';
import { PageShell } from '@/components/PageShell';
import { LegalFooter } from '@/components/legal/LegalFooter';
import { BuyTicket } from '@/components/v2/BuyTicket';
import { MyTickets } from '@/components/v2/MyTickets';
import { loadDeviceKey } from '@/lib/v2/device-key';
import { UploadForm } from '@/components/v2/UploadForm';
import { PayoutReview } from '@/components/v2/PayoutReview';
import { fingerprintMediaSource, setUploadDraftFlag, writeMediaUploadDraft } from '@/lib/media-upload';

async function screen() {
    if (location.pathname === '/studio') {
        if (location.search === '?new') return <PageShell><UploadForm /></PageShell>;
        // A fee was submitted in a previous tab. Only its recovery marker survives.
        const file = new File(['movie'], 'film.mp4', { type: 'video/mp4' });
        writeMediaUploadDraft('viewer.testnet', {
            schema: 'youtick.stream-ui-draft.v2', jobId: 'lp-saved', stage: 'payment_pending',
            sourceName: file.name, sourceBytes: file.size, sourceLastModified: file.lastModified,
            sourceFingerprintSha256: await fingerprintMediaSource(file), title: 'Encore', price: '5',
        });
        setUploadDraftFlag('viewer.testnet', 'lp-saved', 'paymentAttempted', true);
        sessionStorage.clear();
        return <UploadForm />;
    }
    if (location.pathname === '/tickets') {
        if (location.search === '?card') {
            const device = await loadDeviceKey({ network: 'testnet', contractId: 'market.testnet', origin: location.origin });
            document.documentElement.dataset.device = device.sessionPublicKey;
        }
        return <MyTickets />;
    }
    return <BuyTicket publicationId="lp-saved" />;
}

async function renderPage() {
    if (location.pathname === '/' || location.pathname === '/tr') {
        return <><Navbar /><LandingPage locale={location.pathname === '/tr' ? 'tr' : 'en'} /></>;
    }
    if (location.pathname === '/admin/payouts') return <PageShell><PayoutReview /></PageShell>;
    if (location.pathname.endsWith('/apply')) {
        const locale = location.pathname === '/tr/apply' ? 'tr' : 'en';
        return <><Navbar /><ApplyPage locale={locale} /><LegalFooter lang={locale} /></>;
    }
    return <ViewerLayout>{location.pathname === '/discover'
        ? <DiscoverPage /> : <V2Layout>{await screen()}</V2Layout>}</ViewerLayout>;
}

void renderPage().then(content => createRoot(document.getElementById('root')!).render(
    <QueryProvider>{content}</QueryProvider>,
));
