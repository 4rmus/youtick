'use client';

import { Copy } from 'lucide-react';
import type { PaymentQuoteResponse } from '@/lib/multi-asset-payments';
import { Button } from '@/components/ui/button';
import { formatUsdc } from '@/lib/media-publication';

export function QuoteDetails({ quote, tr = false }: { quote: PaymentQuoteResponse; tr?: boolean }) {
    const amount = (text: string) => tr ? text.replace('.', ',') : text;
    const unavailable = tr ? 'Kullanılamıyor' : 'Unavailable';
    const value = quote.quote_response.quote;
    const request = quote.quote_response.quoteRequest;
    return (
        <dl className="mt-4 grid gap-2 text-xs text-zinc-300 sm:grid-cols-2">
            <div><dt className="text-zinc-500">{tr ? 'Ağ' : 'Network'}</dt><dd>{quote.origin_asset.network}</dd></div>
            <div><dt className="text-zinc-500">{tr ? 'Varlık sözleşmesi' : 'Token contract'}</dt><dd className="break-all">{quote.origin_asset.contract_address}</dd></div>
            <div><dt className="text-zinc-500">{tr ? 'Gönderilecek' : 'Send'}</dt><dd>{amount(formatAssetAmount(value.amountIn, quote.origin_asset.decimals))} {quote.origin_asset.symbol}</dd></div>
            <div><dt className="text-zinc-500">{tr ? 'Alınacak' : 'Receive'}</dt><dd>{amount(formatUsdc(value.amountOut))} USDC</dd></div>
            <div><dt className="text-zinc-500">{tr ? 'Tahmini süre' : 'Estimated time'}</dt><dd>{typeof value.timeEstimate === 'number' ? `${value.timeEstimate}${tr ? ' sn' : 's'}` : unavailable}</dd></div>
            <div><dt className="text-zinc-500">{tr ? 'Son işlem zamanı' : 'Deadline'}</dt><dd>{value.deadline ? new Date(value.deadline).toLocaleString(tr ? 'tr-TR' : undefined) : (tr ? 'Kesin teklifte belirtilir' : 'Set on firm quote')}</dd></div>
            <div><dt className="text-zinc-500">{tr ? 'İade ücreti' : 'Refund fee'}</dt><dd>{value.refundFee ?? '0'} {tr ? 'en küçük birim' : 'base units'}</dd></div>
            <div><dt className="text-zinc-500">{tr ? 'Çekim ücreti' : 'Withdrawal fee'}</dt><dd>{value.withdrawFee ?? '0'} {tr ? 'en küçük birim' : 'base units'}</dd></div>
            <div><dt className="text-zinc-500">{tr ? 'İade adresi' : 'Refund address'}</dt><dd className="break-all">{String(request?.refundTo || unavailable)}</dd></div>
            <div><dt className="text-zinc-500">{tr ? 'Uygulama ücreti' : 'App fee'}</dt><dd>{tr ? 'Yok' : 'None'}</dd></div>
            <div><dt className="text-zinc-500">{tr ? 'Fiyat kayması sınırı' : 'Slippage limit'}</dt><dd>{tr ? '%1' : '1%'}</dd></div>
        </dl>
    );
}

export function CopyField({ label, value, tr = false }: { label: string; value: string; tr?: boolean }) {
    return (
        <div>
            <p className="text-xs text-zinc-500">{label}</p>
            <div className="mt-1 flex items-start gap-2">
                <code className="min-w-0 flex-1 break-all text-xs text-zinc-200">{value}</code>
                <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={tr ? `Kopyala · ${label}` : `Copy ${label.toLowerCase()}`}
                    onClick={() => void navigator.clipboard.writeText(value).catch(() => undefined)}
                >
                    <Copy className="h-4 w-4" />
                </Button>
            </div>
        </div>
    );
}

function formatAssetAmount(value: string, decimals: number): string {
    const amount = BigInt(value);
    const scale = 10n ** BigInt(decimals);
    const whole = amount / scale;
    const fraction = (amount % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
    return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function paymentErrorMessage(code: string, tr = false): string {
    if (code === 'another_payment_checkout_active' || code === 'payment_checkout_active') {
        return tr ? 'Bu NEAR hesabında bir dönüştürme işlemi zaten sürüyor. Yeni işlem başlatmadan önce onu tamamla.' : 'Another conversion is active for this NEAR account. Complete it before starting a new one.';
    }
    if (code === 'payment_market_usdc_not_registered' || code === 'payment_usdc_contract_mismatch') {
        return tr ? 'USDC ayarları uyuşmadığı için şu anda ödeme yapılamıyor.' : 'Payments are temporarily unavailable because the USDC setup does not match the market.';
    }
    if (code === 'payment_gas_reserve_insufficient') {
        return tr ? 'Ödeme ve ilk kurulum için hesabında yeterli NEAR bırak.' : 'Keep enough NEAR in this account for the final USDC payment and one-time setup.';
    }
    if (code === 'payment_amount_changed') {
        return tr ? 'Tutar değişti. Yeni işlem başlatmadan önce tutarı kontrol et.' : 'The payment amount changed. Review it before creating another conversion.';
    }
    if (code === 'payment_route_temporarily_unavailable') {
        return tr ? 'Bu dönüştürme yöntemi şu anda kullanılamıyor. Başka bir varlık seç.' : 'This conversion route is temporarily unavailable. Try another asset.';
    }
    if (code === 'payment_usdc_registration_pending') {
        return tr ? 'USDC kaydı henüz tamamlanmadı. Biraz sonra tekrar dene.' : 'USDC registration is still syncing. Try again shortly.';
    }
    if (code === 'payment_converted_usdc_not_ready') {
        return tr ? 'Dönüştürme tamamlandı. USDC bakiyesi veya işlem ücreti için gereken NEAR henüz hazır değil.' : 'The conversion finished, but the final USDC balance or NEAR gas reserve is not ready.';
    }
    if (code === 'payment_mode_mismatch') {
        return tr ? 'Uygulama ve ödeme hizmetinin ayarları uyuşmadığı için şu anda dönüştürme yapılamıyor.' : 'Conversion is temporarily unavailable because the web and payment service modes do not match.';
    }
    return tr ? 'Dönüştürme işlemi hazırlanamadı. Varlığı ve iade adresini kontrol edip tekrar dene.' : 'The conversion could not be prepared. Check the asset and refund address, then try again.';
}
