import { mediaUploadFeeUsdc, STREAM_PROFILE_HASH } from '../media-upload';
import { cardRequest, parseCheckoutSession, type CardRail } from './card-checkout';
import { UploadError, validUploadTitle } from './upload';

export interface UploadOrder {
    id: string;
    jobId: string;
    accountId: string;
    bytes: number;
    reference?: string;
}

export async function cardUploadRequest(url: string, rail: CardRail, order: UploadOrder,
    action: 'status' | 'cancel' | { title: string; priceUsdc: string }) {
    const open = typeof action === 'object';
    const path = open ? '' : '/' + order.id + (action === 'cancel' ? '/cancel' : '');
    const { status, value } = await cardRequest(fetch, url + '/v1/card-uploads' + path, action === 'status' ? 'GET' : 'POST',
        open ? { order_id: order.id, job_id: order.jobId, creator_id: order.accountId, title: action.title, price_usdc: action.priceUsdc,
            expected_source_bytes: String(order.bytes), profile_config_sha256: STREAM_PROFILE_HASH } : action === 'cancel' ? {} : undefined);
    if (status !== 200 && status !== 201) throw new UploadError('card_upload_unavailable');
    if (value.order_id !== order.id || value.job_id !== order.jobId || value.creator_id !== order.accountId
        || value.expected_source_bytes !== String(order.bytes) || value.currency !== 'USD'
        || value.gross_minor !== String(BigInt(mediaUploadFeeUsdc(order.bytes)) / 10_000n)
        || typeof value.title !== 'string' || !validUploadTitle(value.title)
        || typeof value.price_usdc !== 'string' || !/^[1-9][0-9]{0,13}$/.test(value.price_usdc) || BigInt(value.price_usdc) < 5_000_000n
        || (open && (value.title !== action.title || value.price_usdc !== action.priceUsdc))
        || typeof value.payment_reference_hmac !== 'string' || !/^[0-9a-f]{64}$/.test(value.payment_reference_hmac)
        || (order.reference && order.reference !== value.payment_reference_hmac)
        || typeof value.status !== 'string' || !['awaiting_payment', 'confirming', 'paid', 'issued', 'cancelled', 'void_pending', 'voided'].includes(value.status)) {
        throw new UploadError('livepeer_paid_job_conflict');
    }
    return { ...order, reference: value.payment_reference_hmac, title: value.title, priceUsdc: value.price_usdc,
        status: value.status, checkout: open && value.status === 'awaiting_payment' ? parseCheckoutSession(value.checkout, rail) : null };
}

export type CardUpload = Awaited<ReturnType<typeof cardUploadRequest>>;
