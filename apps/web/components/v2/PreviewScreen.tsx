'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Clapperboard, CreditCard, Ticket } from 'lucide-react';
import { useBrowserLanguages } from '@/hooks/useBrowserLanguages';
import { PageShell } from '@/components/PageShell';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { TicketPrice, CheckoutTerms } from './BuyTicket';
import { cardPaymentLabel } from './CardCheckout';
import { ReportSummary } from './CreatorDashboard';
import { InstantAccessConsent } from './InstantAccessConsent';
import { CardRefundDetails } from './MyTickets';
import { PublicationNotice } from './ScreeningEditor';
import { TicketTerms } from './ScreeningPage';
import { ticketCopy } from './TicketPlayer';
import { ScreeningFields } from './UploadForm';

// These examples share the real presentation components but have no session or transaction handlers.
export function PreviewScreen({ screen }: { screen: 'tickets' | 'buy' | 'studio' }) {
    const { turkish: tr } = useBrowserLanguages();
    const title = tr ? 'Gece Konseri' : 'Midnight Concert';
    return <PageShell>
        <div lang={tr ? 'tr' : 'en'} className="mx-auto max-w-5xl space-y-6">
            <p className="rounded-xl border border-indigo-300/25 bg-indigo-400/10 px-4 py-3 text-sm leading-relaxed text-indigo-100">
                <strong>{tr ? 'Örnek veriler' : 'Sample data'}</strong> · {tr
                    ? 'Bu önizlemede giriş yapılmaz, ödeme alınmaz ve dosya yüklenmez.'
                    : 'This preview does not sign you in, take payments or upload files.'}
            </p>
            {screen === 'studio' ? <StudioExample tr={tr} /> : <>
                <h1 className="page-heading">{screen === 'tickets' ? (tr ? 'Biletlerim' : 'My tickets') : (tr ? 'Ödeme' : 'Checkout')}</h1>
                <Card className="grid overflow-hidden rounded-2xl md:grid-cols-2">
                    <div aria-hidden="true" className="min-h-36 bg-[url('/hero-concert.webp')] bg-cover bg-center md:min-h-96" />
                    <div className="min-w-0 space-y-4 self-center p-5 sm:p-8">
                        {screen === 'buy' ? <CheckoutExample title={title} tr={tr} /> : <>
                            <Ticket className="size-7 text-spotlight" aria-hidden="true" />
                            <h2 className="text-2xl font-semibold">{title}</h2>
                            <p className="text-sm leading-relaxed text-zinc-300">{ticketCopy[tr ? 'tr' : 'en'].first}</p>
                            <TicketTerms tr={tr} />
                            <CardRefundDetails turkish={tr} code="DEMO-0001" />
                            <Button asChild className="w-full"><Link href="/tickets/buy">
                                {tr ? 'Ödeme ekranını incele' : 'Preview checkout'}
                            </Link></Button>
                        </>}
                    </div>
                </Card>
            </>}
        </div>
    </PageShell>;
}

function CheckoutExample({ title, tr }: { title: string; tr: boolean }) {
    const [checked, setChecked] = useState(false);
    return <>
        <TicketPrice title={title} label="$7.50" byCard turkish={tr} />
        <CheckoutTerms turkish={tr} byCard />
        <InstantAccessConsent tr={tr} checked={checked} onChange={setChecked} disabled={false} />
        <Button disabled className="w-full"><CreditCard aria-hidden="true" />{cardPaymentLabel(tr)}</Button>
        <p className="text-sm text-zinc-300">{tr ? 'Önizlemede kart bilgisi istenmez.' : 'This preview won’t ask for card details.'}</p>
        <TicketTerms tr={tr} />
    </>;
}

function StudioExample({ tr }: { tr: boolean }) {
    const [title, setTitle] = useState('');
    const [price, setPrice] = useState('7.50');
    const [trailer, setTrailer] = useState(false);
    return <>
        <h1 className="page-heading">{tr ? 'Sanatçı stüdyosu' : 'Creator studio'}</h1>
        <div className="grid items-start gap-5 lg:grid-cols-2">
            <Card className="min-w-0 space-y-5 rounded-2xl p-5 sm:p-7">
                <h2 className="flex items-center gap-2 text-xl font-semibold">
                    <Clapperboard aria-hidden="true" />{tr ? 'Eser yükle' : 'Upload a screening'}
                </h2>
                <ScreeningFields tr={tr} title={title} price={price} locked={false} onTitle={setTitle} onPrice={setPrice} />
                <label className="flex min-h-11 items-center gap-3">
                    <input type="checkbox" className="size-5" checked={trailer} onChange={e => setTrailer(e.target.checked)} />
                    {tr ? 'Örnek fragman ekle' : 'Include a sample trailer'}
                </label>
                <PublicationNotice tr={tr} trailer={trailer} />
                <Button disabled className="w-full">{tr ? 'Tanıtımı yayımla' : 'Publish details'}</Button>
            </Card>
            <Card className="min-w-0 space-y-4 rounded-2xl bg-linear-to-br from-indigo-400/15 to-zinc-950 p-5 sm:p-7">
                <h2 className="text-xl font-semibold">{tr ? 'Bilet raporu' : 'Ticket report'}</h2>
                <ReportSummary tr={tr} items={[{ publication: 'sample', generation: 1, tickets: 7, starts: 4,
                    reversed: 2, cards: 2, settled: '12000000', pending: '6000000' }]} />
            </Card>
        </div>
    </>;
}
