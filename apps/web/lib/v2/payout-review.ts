import type { PayoutAccount, PayoutAction, PayoutOverview } from '../../../../protocol/youtick-market-v2/payout-review';
import { cardCurrencies } from '../../../../protocol/youtick-market-v2/card-earnings';
import { checkGoogle, parseChallenge, passkeyAssertion } from './direct-login';
import { v2Config } from './config';

export type { PayoutAction, PayoutOverview, PayoutAccount } from '../../../../protocol/youtick-market-v2/payout-review';

function validAccount(row: PayoutAccount) {
    const { approval, request } = row;
    if (typeof row.creator !== 'string' || !/^[a-f0-9]{64}$/.test(row.creator) || !cardCurrencies.includes(row.currency)
        || typeof row.review !== 'boolean' || ![row.payable, row.pending, row.paid, row.offset].every(n => Number.isSafeInteger(n) && n >= 0)) {
        return false;
    }
    if (approval && (!Number.isSafeInteger(approval.amount_minor) || approval.amount_minor <= 0
        || !Number.isSafeInteger(approval.approved_at_ms) || typeof approval.approval_id !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(approval.approval_id))) return false;
    return !request || (typeof request.request_id === 'string' && typeof request.beneficiary_ref === 'string'
        && /^[a-f0-9]{32}$/.test(request.request_id) && /^[a-f0-9]{32}$/.test(request.beneficiary_ref)
        && Number.isSafeInteger(request.amount_minor) && request.amount_minor > 0 && Number.isSafeInteger(request.requested_at_ms)
        && (!approval || (approval.approval_id === request.request_id && approval.amount_minor === request.amount_minor)));
}

// Retain the exact action and cursors from the initial consent. Never reuse a login session for a review.
export async function beginPayoutReview(action: PayoutAction, after: string, historyPage: number, signal: AbortSignal) {
    const config = v2Config();
    if (!config?.direct?.cardPayoutsEnabled || !config.paymentServiceUrl || config.auth.network !== 'testnet'
        || !config.marketContractId.endsWith('.testnet')) throw new Error('unavailable');
    const service = config.paymentServiceUrl;
    const client = config.direct.googleClientId;
    const scope = { action: Object.freeze({ ...action }), after, historyPage };
    const expires = Date.now() + 150_000;
    const post = async (body: object) => {
        signal.throwIfAborted();
        const response = await fetch(service + '/v1/payout-review', {
            method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...scope, ...body }),
        });
        if (response.status !== 200) throw new Error('review_' + response.status);
        const result = await response.json();
        signal.throwIfAborted();
        return result;
    };
    const response = await post({ step: 'challenge' });
    if (response?.market !== config.marketContractId || Object.keys(response).sort().join() !== 'challenge,market,verifier') {
        throw new Error('review_401');
    }
    const step = Object.freeze(parseChallenge(response));
    let token: string | undefined;
    let used = false;
    signal.addEventListener('abort', () => { token = undefined; }, { once: true });
    return {
        config, step, expires,
        google(value: string) {
            signal.throwIfAborted();
            if (Date.now() >= expires || used || token) throw new Error('review_401');
            checkGoogle(value, client, step.challenge);
            token = value;
        },
        async finish(submitting: () => void) {
            signal.throwIfAborted();
            if (Date.now() >= expires || used || !token) throw new Error('review_401');
            used = true;
            const credential = await passkeyAssertion(step, signal);
            signal.throwIfAborted();
            if (Date.now() >= expires || !token) throw new Error('review_401');
            checkGoogle(token, client, step.challenge);
            submitting();
            const pending = post({ step: 'verify', challenge: step.challenge, verifier: step.verifier, id_token: token, credential });
            token = undefined;
            const result = await pending as PayoutOverview & { outcome?: 'applied' | 'duplicate'; refreshRequired?: boolean };
            if (scope.action.kind !== 'list' && !['applied', 'duplicate'].includes(result.outcome ?? '')) throw new Error('unknown');
            if (result.refreshRequired) throw new Error('refresh');
            if (!Array.isArray(result.accounts) || !result.accounts.every(validAccount) || !Array.isArray(result.history)
                || (result.unavailable !== undefined && (!Array.isArray(result.unavailable)
                    || result.unavailable.some(id => typeof id !== 'string')))) throw new Error('unknown');
            return result;
        },
    };
}
