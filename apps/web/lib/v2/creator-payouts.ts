import { cardCurrencies } from '../../../../protocol/youtick-market-v2/card-earnings';
import { creatorPayoutMessage, type CreatorPayoutAction, type CreatorPayoutOverview,
    type CreatorPayoutRow } from '../../../../protocol/youtick-market-v2/payout-review';
import type { V2Config } from './config';
import type { StudioKey } from './direct-studio';

export type { CreatorPayoutOverview, CreatorPayoutRow };

const reference = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const randomId = () => crypto.randomUUID().replaceAll('-', '');
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

export function cardAmount(value: number, currency: string, tr: boolean) {
    const cents = String(value).padStart(3, '0');
    return cents.slice(0, -2) + (tr ? ',' : '.') + cents.slice(-2) + ' ' + currency;
}

function checked(value: unknown, creator: string) {
    const data = value as CreatorPayoutOverview;
    if (data?.creator !== creator || (data.beneficiary_ref !== null && !reference(data.beneficiary_ref))
        || !Array.isArray(data.balances) || data.balances.length > cardCurrencies.length
        || Object.keys(data).some(field => !['creator', 'beneficiary_ref', 'balances', 'outcome'].includes(field))) {
        throw new Error('payout_invalid');
    }
    const seen = new Set<string>();
    for (const row of data.balances) {
        if (!row || !cardCurrencies.includes(row.currency) || seen.has(row.currency) || typeof row.review !== 'boolean'
            || ![row.payable, row.pending, row.paid, row.offset].every(n => Number.isSafeInteger(n) && n >= 0)
            || (row.offset && (!row.review || row.payable || row.offset > row.paid))
            || Object.keys(row).length !== (row.request ? 7 : 6)) throw new Error('payout_invalid');
        seen.add(row.currency);
        const item = row.request;
        // Pre-request approvals have no artist request ID. They still block another payout.
        if (item && (!positive(item.requested_at_ms) || !positive(item.amount_minor)
            || !['requested', 'approved', 'declined', 'cancelled', 'paid'].includes(item.status)
            || (item.request_id === undefined ? item.status !== 'approved' || Object.keys(item).length !== 3
                : !reference(item.request_id) || Object.keys(item).length !== 4))) throw new Error('payout_invalid');
    }
    return data;
}

export function canRequest(row: CreatorPayoutRow) {
    return row.payable > 0 && row.request?.status !== 'requested' && row.request?.status !== 'approved';
}

// A request covers one currency's entire reviewed balance and the externally verified
// beneficiary version. No destination, bank details or user-supplied amount are accepted.
export async function creatorPayouts(config: V2Config, studio: StudioKey, signal: AbortSignal,
    selection?: { snapshot: CreatorPayoutOverview; currency: string }): Promise<CreatorPayoutOverview> {
    signal.throwIfAborted();
    const { marketContractId: market, paymentServiceUrl: service } = config;
    const { creatorId: creator, publicKey } = studio;
    if (!config.direct?.cardPayoutsEnabled || config.auth.network !== 'testnet' || !market.endsWith('.testnet')
        || !service || !service.startsWith('https://') || new URL(service).origin !== service
        || !/^[a-f0-9]{64}$/.test(creator)) throw new Error('payout_unavailable');

    let action: CreatorPayoutAction = { kind: 'list' };
    if (selection) {
        const { beneficiary_ref, balances } = checked(selection.snapshot, creator);
        const row = balances.find(r => r.currency === selection.currency);
        if (!beneficiary_ref || !row || !canRequest(row)) throw new Error('payout_changed');
        action = { kind: 'request', currency: row.currency, amount_minor: row.payable, request_id: randomId(), beneficiary_ref };
    }
    const issued = Date.now(), nonce = randomId();
    const signature = await studio.sign(creatorPayoutMessage(service, market, location.origin, creator, publicKey, issued, nonce, action));
    signal.throwIfAborted();
    const response = await fetch(service + '/v1/creator-payouts', {
        method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ creator, creator_public_key: publicKey, issued, nonce, action, signature }),
    });
    if (response.status !== 200) throw new Error('payout_' + response.status);
    const result = checked(await response.json(), creator);
    signal.throwIfAborted();
    if (action.kind === 'request') {
        const item = result.balances.find(r => r.currency === action.currency)?.request;
        if ((result.outcome !== 'applied' && result.outcome !== 'duplicate') || item?.request_id !== action.request_id
            || item.amount_minor !== action.amount_minor || result.beneficiary_ref !== action.beneficiary_ref) {
            throw new Error('payout_unconfirmed');
        }
    } else if (result.outcome !== undefined) throw new Error('payout_invalid');
    return result;
}
