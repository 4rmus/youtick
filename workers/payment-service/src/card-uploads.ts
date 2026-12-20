import { JsonRpcProvider, KeyPair } from 'near-api-js';
import { STREAM_PROFILE } from '../../../protocol/paid-media-v1/stream';
import { uploadFeeMicro } from '../../../protocol/youtick-market-v2/upload-fee';
import { paymentReferenceHmac } from './card-orders';
import type { CardContext } from './card-routes';
import type { CardConfig, PaymentConfig } from './env';
import { TemporaryRpcError } from './market';

// A ticket-only operator key cannot fulfill an upload. Check before exposing a payable offer.
export async function uploadOperatorReady(config: PaymentConfig, card: CardConfig): Promise<boolean> {
    const provider = new JsonRpcProvider({ url: config.rpcUrl }, { retries: 1 });
    const publicKey = KeyPair.fromString(card.operatorPrivateKey as `ed25519:${string}`).getPublicKey();
    const { permission } = await provider.viewAccessKey({ accountId: card.operatorId, publicKey, finalityQuery: { finality: 'final' } });
    if (permission === 'FullAccess') return false;
    const { receiver_id, method_names, allowance } = permission.FunctionCall;
    return (allowance == null || BigInt(allowance) >= 21_000_000_000_000_000_000_000n)
        && receiver_id === config.marketContractId
        && [...method_names].sort().join(',') === 'issue_card_ticket,issue_card_upload,void_card_ticket,void_card_upload';
}

interface UploadOrder {
    order_id: string;
    upload_request: string;
    provider_order_id: string;
    provider_payment_id: string | null;
    gross_minor: number;
    status: string;
    payment_reference_hmac: string;
}

function parseUpload(body: Record<string, unknown>) {
    const { order_id, creator_id, job_id, title, price_usdc, expected_source_bytes, profile_config_sha256 } = body;
    if (Object.keys(body).length !== 7 || typeof order_id !== 'string' || !/^[0-9a-f]{32}$/.test(order_id)
        || typeof creator_id !== 'string' || !/^[0-9a-f]{64}$/.test(creator_id)
        || typeof job_id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(job_id)
        || typeof title !== 'string' || !title.trim() || /[\u0000-\u001f\u007f]/.test(title) || new TextEncoder().encode(title).length > 200
        || typeof price_usdc !== 'string' || !/^[1-9][0-9]{0,29}$/.test(price_usdc) || BigInt(price_usdc) < 5_000_000n
        || typeof expected_source_bytes !== 'string' || !/^[1-9][0-9]{0,10}$/.test(expected_source_bytes) || BigInt(expected_source_bytes) > 20_000_000_000n
        || profile_config_sha256 !== STREAM_PROFILE.profile_config_sha256) throw new Error('invalid_request');
    return { order_id, request: { creator_id, job_id, title, price_usdc, expected_source_bytes, profile_config_sha256 } };
}

export async function uploadOrderStatus(context: CardContext, id: string) {
    const row = await context.db.prepare('SELECT * FROM card_orders WHERE order_id = ? AND upload_request IS NOT NULL')
        .bind(id).first<UploadOrder>();
    if (!row) throw new Error('card_order_not_found');
    return publicUpload(row);
}

function publicUpload(row: UploadOrder) {
    const { job_id, creator_id, expected_source_bytes, title, price_usdc } = JSON.parse(row.upload_request);
    return { order_id: row.order_id, job_id, creator_id, expected_source_bytes, title, price_usdc, gross_minor: String(row.gross_minor),
        currency: 'USD', status: row.status === 'awaiting_payment' && row.provider_payment_id ? 'confirming' : row.status, payment_reference_hmac: row.payment_reference_hmac };
}

export async function openUploadOrder(context: CardContext, body: Record<string, unknown>) {
    const { order_id, request } = parseUpload(body);
    const encoded = JSON.stringify(request);
    const existing = await context.db.prepare(`SELECT * FROM card_orders WHERE order_id = ?
        OR (upload_request IS NOT NULL AND publication_id = ?) LIMIT 1`).bind(order_id, request.job_id).first<UploadOrder>();
    if (existing) {
        if (existing.order_id !== order_id || existing.upload_request !== encoded) throw new Error('purchase_pending');
        if (existing.status !== 'awaiting_payment' || existing.provider_payment_id) return publicUpload(existing);
    }
    const grossMinor = Number(uploadFeeMicro(BigInt(request.expected_source_bytes)) / 10_000n);
    // Only repeat the final quote. A checkout or order write may already have succeeded.
    const quote = () => context.view<string>(context.config.marketContractId, 'get_card_upload_fee', { request, operator_id: context.card.operatorId });
    const amount = await quote().catch(async error => {
        if (!(error instanceof TemporaryRpcError)) throw error;
        console.warn(JSON.stringify({ event: 'card_upload_fee_retry', reason: error.reason }));
        await new Promise(resolve => setTimeout(resolve, 500));
        return quote();
    });
    if (amount !== String(grossMinor) || !await context.uploadOperatorReady().catch(() => false)) throw new Error('upload_unavailable');
    if (existing) {
        if (!context.provider.checkoutSession || existing.gross_minor !== grossMinor) throw new Error('provider_unavailable');
        const checkout = await context.provider.checkoutSession(order_id, existing.provider_order_id);
        const current = await uploadOrderStatus(context, order_id);
        return current.status === 'awaiting_payment' ? { ...current, checkout } : current;
    }
    const offer = await context.provider.createOrder({ orderId: order_id, publicationId: request.job_id, upload: true,
        grossMinor, currency: 'USD', country: context.country });
    const reference = await paymentReferenceHmac(context.card.referenceSecret, offer.providerOrderId);
    // The existing non-null ticket index gets a domain-separated job digest. No ticket key or device is used.
    const jobDigest = await paymentReferenceHmac(context.card.referenceSecret, 'upload:' + request.job_id);
    try {
        await context.db.prepare(`INSERT INTO card_orders (order_id, provider, provider_order_id, payment_reference_hmac, publication_id,
            creator_id, ticket_id, ticket_public_key, consent_version, gross_minor, currency, status, created_at_ms, updated_at_ms,
            provider_customer_id, upload_request) VALUES (?, ?, ?, ?, ?, ?, ?, '', 'upload-v1', ?, 'USD', 'awaiting_payment', ?, ?, ?, ?)`)
            .bind(order_id, context.provider.name, offer.providerOrderId, reference, request.job_id, request.creator_id, jobDigest,
                grossMinor, context.nowMs, context.nowMs, offer.providerCustomerId ?? null, encoded).run();
    } catch (error) {
        if (error instanceof Error && /UNIQUE/i.test(error.message)) throw new Error('purchase_pending');
        throw error;
    }
    const current = await uploadOrderStatus(context, order_id);
    return current.status === 'awaiting_payment' ? { ...current, checkout: offer.checkout } : current;
}
