import type { CardBalance } from './card-earnings';

export type Approval = { approval_id: string; amount_minor: number; approved_at_ms: number };
export type PayoutAccount = CardBalance & { creator: string; approval?: Approval };
export type PayoutHistory = {
    creator: string; currency: string; amount_minor: number; approval_id: string | null;
    approved_at_ms: number | null; cancelled_at_ms: number | null; receipt_ref: string | null; paid_at_ms: number | null;
};
export type PayoutOverview = {
    accounts: PayoutAccount[]; unavailable?: string[]; history: PayoutHistory[]; next: string | null; moreHistory: boolean;
};
export type PayoutAction = { kind: 'list' } | { kind: 'cancel'; approval_id: string; not_sent: true }
    | ({ creator: string; currency: string; amount_minor: number; approval_id: string; confirmed: true }
        & ({ kind: 'approve' } | { kind: 'record'; paid_at_ms: number; receipt_ref: string }));

export async function payoutNonce(service: string, market: string, origin: string, issued: number, salt: string,
    after: string, historyPage: number, action: PayoutAction) {
    const payload = JSON.stringify(['youtick-payout-review-v1', service, market, origin, issued, salt, after, historyPage, action]);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
    return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
