// Account setup is an explicit, separate operation. It never signs a purchase,
// sends the setup login to a CKD gate or keeps the original sign-in token.
import { NEAR_CONFIG } from '../constants';
import { resolveNearAuthAccount } from '../near-auth/account';
import { checkIdToken } from '../near-auth/id-token';
import { loginWithNonce, type PopupLike } from '../near-auth/oidc';
import type { V2Config } from './config';
import { lookupAccessKey } from './near-reads';
import { createRelayerClient } from './relayer-client';
import type { ViewContract } from './tickets';

export type SetupPurpose = 'upload' | 'usdc';
type Account = { accountId: string; publicKey: string };

export async function accountReady(account: Account, purpose: SetupPurpose, view: ViewContract): Promise<boolean> {
    if (!await lookupAccessKey(account.accountId, account.publicKey)) return false;
    if (purpose === 'upload') return true;
    const deposit = await view<{ total: string } | null>(NEAR_CONFIG.usdcContractId, 'storage_balance_of', { account_id: account.accountId });
    if (deposit === null) return false;
    if (typeof deposit?.total !== 'string' || !/^[1-9][0-9]{0,38}$/.test(deposit.total)) throw new Error('invalid_storage_balance');
    return true;
}

export async function prepareAccount(
    config: V2Config, account: Account, purpose: SetupPurpose, view: ViewContract, popup: PopupLike, signal: AbortSignal,
) {
    const close = () => { if (!popup.closed) popup.close(); };
    signal.addEventListener('abort', close, { once: true });
    try {
        if (!config.auth.provider) throw new Error('account_setup_disabled');
        signal.throwIfAborted();
        const nonce = 'yt-' + purpose + '-' + crypto.randomUUID().replaceAll('-', '');
        const auth = { issuer: config.auth.provider.issuer, clientId: config.auth.clientId, nonce };
        const token = await loginWithNonce(popup, { ...auth, redirectUri: window.location.origin });
        signal.throwIfAborted();
        const claims = checkIdToken(token, { ...auth, nowS: Math.floor(Date.now() / 1000) });
        const identity = await resolveNearAuthAccount(config.auth.provider, claims, view);
        signal.throwIfAborted();
        if (identity.accountId !== account.accountId || identity.publicKey !== account.publicKey) throw new Error('account_changed');
        const client = createRelayerClient({ relayerUrl: config.relayerUrl, signal });
        const id = await client.ensureAccount(token, { account_id: account.accountId, purpose });
        if (id !== account.accountId) throw new Error('account_changed');
    } finally {
        signal.removeEventListener('abort', close);
        close();
    }
}
