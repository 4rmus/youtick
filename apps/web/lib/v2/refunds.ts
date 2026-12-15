import { refundStatusMessage } from '../../../../protocol/youtick-market-v2/refund-status';
import type { TicketKey } from '../ticket-keys/keys';
import type { buildRefundArgs, MarketBinding } from '../ticket-keys/messages';

export type RefundArgs = ReturnType<typeof buildRefundArgs>;
export interface RefundReceipt {
    requestId: string;
    answerByMs: number;
}

export type RefundStatus = { status: 'none' } | ({ status: 'pending' } & RefundReceipt)
    | { status: 'processing' | 'declined' | 'refunded'; requestId: string };

const ERRORS: Record<string, [string, string]> = {
    refund_request_pending: ['A refund request for this ticket is already waiting for an answer.', 'Bu bilet için bir başvuru zaten inceleniyor.'],
    ticket_not_refundable: ['This ticket can no longer be refunded.', 'Bu bilet artık iade edilemiyor.'],
    refund_window_closed: ['The refund period for this ticket has ended.', 'Bu biletin iade süresi doldu.'],
    invalid_reason: ['Describe the problem in 10 to 1,000 characters.', 'Sorunu 10 ila 1.000 karakterle açıkla.'],
    rate_limited: ['Too many requests. Please try again in a minute.', 'Çok fazla deneme yapıldı. Bir dakika sonra tekrar dene.'],
};

export function refundErrorMessage(code: string, tr = false): string {
    return ERRORS[code]?.[tr ? 1 : 0] ?? (tr ? 'Başvurunun alındığı doğrulanamadı. Tekrar göndermeden önce durumu kontrol et.'
        : 'Receipt could not be confirmed. Check the status before sending again or contacting support by e-mail.');
}

export function validRefundReason(value: string) {
    const reason = value.replace(/\r\n?/g, '\n').trim();
    const length = [...reason].length;
    return length >= 10 && length <= 1000 && !/\p{Cc}/u.test(reason.replaceAll('\n', ''));
}

async function post(url: string, body: unknown, fetcher: typeof fetch, expected: number) {
    let response: Response;
    try {
        response = await fetcher(url, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15_000),
        });
    } catch {
        throw new Error('refund_service_unreachable');
    }
    const value = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!value || response.status !== expected) throw new Error(typeof value?.error === 'string' ? value.error : 'refund_request_failed');
    return value;
}

function parseStatus(value: Record<string, unknown>): RefundStatus {
    const { status, request_id: requestId, answer_by_ms: due } = value;
    if (status === 'none') return { status };
    if (typeof requestId !== 'string' || !/^[0-9a-f]{32}$/.test(requestId)) throw new Error('refund_request_failed');
    if (status === 'processing' || status === 'declined' || status === 'refunded') return { status, requestId };
    if (status !== 'pending' || typeof due !== 'string' || !/^[1-9]\d{0,15}$/.test(due) || Number(due) > 8.64e15) {
        throw new Error('refund_request_failed');
    }
    return { status, requestId, answerByMs: Number(due) };
}

export async function readRefundStatus(url: string, binding: MarketBinding, ticket: TicketKey, fetcher: typeof fetch = fetch) {
    const expires = String(Date.now() + 120_000);
    const signature = ticket.sign(refundStatusMessage(binding.network, binding.contractId, ticket.ticketId, expires));
    const read = () => post(`${url}/v1/refund-requests/status`, {
        ticket_id: ticket.ticketId, expires_at_ms: expires, signature,
    }, fetcher, 200);
    // A delayed receipt must not prompt a second refund request. Only retry the status lookup.
    const value = await read().catch(async (error: unknown) => {
        if (!(error instanceof Error) || !['rpc_unavailable', 'refund_service_unreachable'].includes(error.message)) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000));
        return read();
    });
    return parseStatus(value);
}

export async function submitRefundRequest(paymentServiceUrl: string, args: RefundArgs, reason: string,
    fetcher: typeof fetch = fetch): Promise<RefundReceipt> {
    const result = parseStatus(await post(`${paymentServiceUrl}/v1/refund-requests`, { ...args, reason: reason.trim() }, fetcher, 201));
    if (result.status !== 'pending') throw new Error('refund_request_failed');
    return { requestId: result.requestId, answerByMs: result.answerByMs };
}
