import { privateNonce } from '../../../../protocol/youtick-market-v2/private-login';
import { hexDecode, hexEncode } from '../crypto/codec';
import { resolveNearAuthAccount } from '../near-auth/account';
import { checkIdToken } from '../near-auth/id-token';
import { loginWithNonce, type PopupLike } from '../near-auth/oidc';
import type { V2Config } from './config';
import type { createRelayerClient, InviteResult } from './relayer-client';
import type { ViewContract } from './tickets';

export async function privateSignIn(input: {
    config: V2Config; popup: PopupLike; redirectUri: string; view: ViewContract;
    client: ReturnType<typeof createRelayerClient>; prompt?: 'login';
    deviceKeyHash?: () => Promise<string>; inviteCode?: string; creator?: boolean;
    expectedKey?: Uint8Array; signal: AbortSignal;
    onInvite?: (value: InviteResult | { error: string }) => void;
}) {
    const { config, popup, signal, client, redirectUri, inviteCode } = input;
    const close = () => { if (!popup.closed) popup.close(); };
    signal.addEventListener('abort', close, { once: true });
    try {
        signal.throwIfAborted();
        const fingerprint = config.privateLoginFingerprint;
        if (!config.auth.provider || !fingerprint || config.gateAccountId !== 'private:v1' || config.auth.network !== 'testnet') {
            throw new Error('private_login_unavailable');
        }
        const device = await input.deviceKeyHash?.();
        const verifier = hexEncode(crypto.getRandomValues(new Uint8Array(32)));
        const nonce = await privateNonce({ network: config.auth.network, market: config.marketContractId,
            origin: redirectUri, fingerprint, verifier, device, invite: !!inviteCode });
        const auth = { issuer: config.auth.provider.issuer, clientId: config.auth.clientId, nonce };
        signal.throwIfAborted();
        const token = await loginWithNonce(popup, { ...auth, redirectUri, prompt: 'login', maxAge: 0 });
        signal.throwIfAborted();
        const claims = checkIdToken(token, { ...auth, nowS: Math.floor(Date.now() / 1000) });
        const login = await client.privateLogin({ id_token: token, verifier, fingerprint, device_key_hash: device, invite: !!inviteCode });
        signal.throwIfAborted();
        const ckdKey = hexDecode(login.key);
        if (input.expectedKey && !input.expectedKey.every((byte, index) => byte === ckdKey[index])) {
            throw new Error('account_changed');
        }
        const gateAccountId = login.previous ? 'private:v2' : 'private:v1';
        const gateKeys = [{ ckdKey, gateAccountId }];
        if (login.previous) gateKeys.push({ ckdKey: hexDecode(login.previous), gateAccountId: 'private:v1' });
        const result = { ckdKey, gateAccountId, gateKeys, deviceSession: login.deviceSession };
        // A viewer has only a temporary UI cache key. Do not send their subject to the MPC RPC.
        if (!input.creator && !inviteCode) {
            return { ...result, viewerOnly: true, accountId: 'viewer:' + crypto.randomUUID(), publicKey: '' };
        }
        // Studio still requires the real, independently resolved NEAR account for upload approvals.
        const account = await resolveNearAuthAccount(config.auth.provider, claims, input.view);
        signal.throwIfAborted();
        if (inviteCode) {
            if (await client.ensureAccount(token) !== account.accountId) throw new Error('account_changed');
            signal.throwIfAborted();
            try {
                const invite = await client.redeemInvite(token, inviteCode);
                if (!signal.aborted) input.onInvite?.(invite);
            } catch (error) {
                if (!signal.aborted) input.onInvite?.({ error: error instanceof Error ? error.message : 'relayer_failed' });
            }
        }
        signal.throwIfAborted();
        return { ...result, ...account, viewerOnly: false };
    } finally {
        signal.removeEventListener('abort', close);
        close();
    }
}
