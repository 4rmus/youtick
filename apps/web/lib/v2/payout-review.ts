import { payoutNonce, type PayoutAction, type PayoutOverview } from '../../../../protocol/youtick-market-v2/payout-review';
import { checkIdToken } from '../near-auth/id-token';
import { loginWithNonce } from '../near-auth/oidc';
import { v2Config } from './config';

export type { PayoutAction, PayoutOverview, PayoutAccount } from '../../../../protocol/youtick-market-v2/payout-review';

export function minorAmount(text: string) {
    const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(text.trim());
    if (!match) return 0;
    const amount = Number(match[1] + (match[2] ?? '').padEnd(2, '0'));
    return Number.isSafeInteger(amount) ? amount : 0;
}

export async function reviewPayouts(action: PayoutAction, after: string, historyPage: number, signal: AbortSignal) {
    const config = v2Config();
    if (!config?.paymentServiceUrl || config.auth.network !== 'testnet') throw new Error('unavailable');
    const popup = window.open('about:blank', 'youtick-payout-review', 'width=480,height=720');
    if (!popup) throw new Error('popup');
    const issued = Date.now();
    const salt = crypto.randomUUID().replaceAll('-', '');
    const service = config.paymentServiceUrl;
    const close = () => { if (!popup.closed) popup.close(); };
    signal.addEventListener('abort', close, { once: true });
    try {
        const nonce = await payoutNonce(service, config.marketContractId, location.origin, issued, salt, after, historyPage, action);
        signal.throwIfAborted();
        const auth = { issuer: config.auth.provider.issuer, clientId: config.auth.clientId, nonce };
        const token = await loginWithNonce(popup, { ...auth, redirectUri: location.origin, prompt: 'login' });
        checkIdToken(token, { ...auth, nowS: Math.floor(Date.now() / 1000) });
        const response = await fetch(service + '/v1/payout-review', {
            method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, issued, salt, after, historyPage, id_token: token }),
        });
        if (!response.ok) throw new Error('review_' + response.status);
        const result = await response.json() as PayoutOverview & { outcome?: 'applied' | 'duplicate'; refreshRequired?: boolean };
        if (action.kind !== 'list' && !['applied', 'duplicate'].includes(result.outcome ?? '')) throw new Error('unknown');
        if (result.refreshRequired) throw new Error('refresh');
        if (!Array.isArray(result.accounts) || !Array.isArray(result.history)
            || (result.unavailable !== undefined && (!Array.isArray(result.unavailable)
                || result.unavailable.some(id => typeof id !== 'string')))) throw new Error('unknown');
        return result;
    } finally {
        signal.removeEventListener('abort', close);
        close();
    }
}
