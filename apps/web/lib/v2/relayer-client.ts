// Ordinary login only requests a ticket key. An invite additionally needs an account
// registered with USDC before credit can be sent. Never retain a login token for later setup.
import { privateTicketKeys } from '../../../../protocol/youtick-market-v2/private-login';
import type { CkdRequestSubmitter } from '../near-auth/ckd-sign-in';
import type { CkdGateResult } from '../ticket-keys/ckd';

export interface RelayerClientOptions {
    relayerUrl: string;
    deviceKeyHash?: () => Promise<string>;
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    /** Number of follow-up requests while the relayer answers 202 (transaction still settling). */
    pendingRetries?: number;
    signal?: AbortSignal;
}

export interface InviteResult {
    amountMicro: string;
    paid: boolean;
}

export class RelayerError extends Error {
    constructor(code: string, readonly status: number) {
        super(code);
    }
}

const RETRY_MS = 3_000;

export function createRelayerClient(options: RelayerClientOptions) {
    const fetcher = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    const retries = options.pendingRetries ?? 20;

    async function post(path: string, body: unknown): Promise<{ status: number; value: Record<string, unknown> }> {
        for (let attempt = 0; ; attempt += 1) {
            options.signal?.throwIfAborted();
            let response: Response;
            try {
                response = await fetcher(`${options.relayerUrl}${path}`, {
                    method: 'POST', cache: 'no-store', credentials: 'omit', redirect: 'error',
                    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
                    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
                });
            } catch {
                throw new RelayerError('relayer_unavailable', 0);
            }
            const value = await response.json().catch(() => ({})) as Record<string, unknown>;
            if (response.status === 202 && path !== '/v1/private-login' && attempt < retries) {
                // Leave room for the ten-per-minute CKD limit during a slow gate response.
                await sleep(path === '/v1/ckd' ? RETRY_MS * Math.min(attempt + 1, 3) : RETRY_MS);
                continue;
            }
            if (response.status === 202) throw new RelayerError('relayer_pending', 202);
            if (!response.ok) {
                const code = typeof value.error === 'string' && /^[a-z_]{1,64}$/.test(value.error) ? value.error : 'relayer_failed';
                throw new RelayerError(code, response.status);
            }
            return { status: response.status, value };
        }
    }

    async function ensureAccount(idToken: string, setup?: { account_id: string; purpose: 'upload' | 'usdc' }): Promise<string> {
        const { value } = await post('/v1/accounts', { id_token: idToken, ...setup });
        if (value.ready !== true || typeof value.accountId !== 'string' || !/^[0-9a-f]{64}$/.test(value.accountId)) {
            throw new RelayerError('relayer_failed', 200);
        }
        return value.accountId;
    }

    async function redeemInvite(idToken: string, code: string): Promise<InviteResult> {
        const { value } = await post('/v1/invites/redeem', { id_token: idToken, code });
        if (typeof value.amountMicro !== 'string' || value.paid !== true) throw new RelayerError('relayer_failed', 200);
        return { amountMicro: value.amountMicro, paid: true };
    }

    async function requestCkd(request: Pick<Parameters<CkdRequestSubmitter>[0], 'gateAccountId' | 'args'>) {
        const device = await options.deviceKeyHash?.();
        const { value } = await post('/v1/ckd', { gate_account_id: request.gateAccountId, args: request.args, device_key_hash: device });
        const result = value.result as CkdGateResult | undefined;
        if (!result || typeof result !== 'object') throw new RelayerError('relayer_failed', 200);
        if (!device) return result;
        if (typeof value.device_session !== 'string' || !/^[0-9a-f]{64}$/.test(value.device_session)) throw new RelayerError('relayer_failed', 200);
        return { ...result, deviceSession: value.device_session };
    }

    async function privateLogin(body: {
        id_token: string; verifier: string; fingerprint: string; invite: boolean; device_key_hash?: string;
    }) {
        const { status, value } = await post('/v1/private-login', body);
        const session = value.device_session;
        const keys = privateTicketKeys(value);
        if (status !== 200 || !keys
            || (body.device_key_hash ? typeof session !== 'string' || !/^[a-f0-9]{64}$/.test(session) : session !== undefined)) {
            throw new RelayerError('relayer_failed', status);
        }
        return { key: keys.ticket_key ?? keys.ticket_key_v2, previous: keys.ticket_key_v1, deviceSession: typeof session === 'string' ? session : undefined };
    }

    return { ensureAccount, redeemInvite, requestCkd, privateLogin };
}

/** Account derivation and verification in signInWithCkd do not require a funded account. */
export function relayerSubmitter(
    client: ReturnType<typeof createRelayerClient>,
    options: { inviteCode?: string; onInvite?: (result: InviteResult | { error: string }) => void } = {},
): CkdRequestSubmitter {
    return async (request) => {
        if (options.inviteCode) {
            const accountId = await client.ensureAccount(request.args.jwt);
            if (accountId !== request.expectedAccountId) throw new Error('ckd_account_mismatch');
            // An invite problem (used, expired, pending) is reported but never blocks sign-in.
            try {
                options.onInvite?.(await client.redeemInvite(request.args.jwt, options.inviteCode));
            } catch (error) {
                options.onInvite?.({ error: error instanceof Error ? error.message : 'relayer_failed' });
            }
        }
        return client.requestCkd(request);
    };
}
