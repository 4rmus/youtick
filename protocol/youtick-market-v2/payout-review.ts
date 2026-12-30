import type { CardBalance } from './card-earnings';
import { STUDIO_DOMAIN } from './direct-studio';

export type Approval = { approval_id: string; amount_minor: number; approved_at_ms: number };
export type PayoutRequest = { request_id: string; amount_minor: number; requested_at_ms: number; beneficiary_ref: string };
export type PayoutAccount = CardBalance & { creator: string; approval?: Approval; request?: PayoutRequest; beneficiary_current?: boolean };
export type PayoutHistory = {
    creator: string; currency: string; amount_minor: number; approval_id: string | null;
    approved_at_ms: number | null; cancelled_at_ms: number | null; receipt_ref: string | null; paid_at_ms: number | null;
};
export type PayoutOverview = {
    accounts: PayoutAccount[]; unavailable?: string[]; history: PayoutHistory[]; next: string | null; moreHistory: boolean;
};
export type PayoutAction = { kind: 'list' } | { kind: 'cancel'; approval_id: string; not_sent: true }
    | { kind: 'decline'; request_id: string; not_sent: true }
    | ({ creator: string; currency: string; amount_minor: number; approval_id: string; confirmed: true }
        & ({ kind: 'approve'; beneficiary_ref: string } | { kind: 'record'; paid_at_ms: number; receipt_ref: string }));

export type CreatorPayoutAction = { kind: 'list' } | {
    kind: 'request'; currency: string; amount_minor: number; request_id: string; beneficiary_ref: string;
};
export type CreatorPayoutRow = CardBalance & {
    request?: {
        request_id?: string; amount_minor: number; requested_at_ms: number;
        status: 'requested' | 'approved' | 'cancelled' | 'paid' | 'declined';
    };
};
export type CreatorPayoutOverview = {
    creator: string; beneficiary_ref: string | null; balances: CreatorPayoutRow[]; outcome?: 'applied' | 'duplicate';
};

// A Studio key can request review of a transfer to an existing verified recipient only.
export function creatorPayoutMessage(service: string, market: string, origin: string, creator: string,
    publicKey: string, issued: number, nonce: string, action: CreatorPayoutAction) {
    const fields = action.kind === 'list' ? [] : [action.currency, String(action.amount_minor), action.request_id, action.beneficiary_ref];
    return [STUDIO_DOMAIN, 'testnet', market, 'card_payout', creator, publicKey, service, origin,
        String(issued), nonce, action.kind, ...fields].join('\n');
}
