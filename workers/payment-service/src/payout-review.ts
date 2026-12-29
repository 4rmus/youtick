import { baseEncode } from 'near-api-js';
import { derivedFastAuthKey, FAST_AUTH_PROVIDERS } from '../../../protocol/youtick-market-v2/fast-auth';
import { payoutNonce, type PayoutAction } from '../../../protocol/youtick-market-v2/payout-review';
import { createJwtVerifier, type VerifiedIdentity } from '../../relayer/src/jwt';
import { approvePayout, cancelApproval, payoutOverview, recordPayout } from './card-payouts';
import { cardError, type CardContext } from './card-routes';
import { ACCOUNT_ID, type Env } from './env';

export type ReviewerVerifier = (token: unknown) => Promise<Pick<VerifiedIdentity, 'sub' | 'nonce'>>;
let verifier: { clientId: string; verify: ReturnType<typeof createJwtVerifier> } | undefined;

export async function payoutReview(request: Request, body: Record<string, unknown>, env: Env, context: CardContext,
    cors: Record<string, string>, verify?: ReviewerVerifier, execution?: ExecutionContext) {
    const { db, config, nowMs, provider, view } = context;
    const reviewer = env.CARD_PAYOUT_REVIEWER_ID;
    const clientId = env.NEAR_AUTH_CLIENT_ID;
    const auth = FAST_AUTH_PROVIDERS.testnet;
    const headers = { ...cors, 'Cache-Control': 'no-store' };
    const denied = (status: number) => Response.json({ error: 'review_unavailable' }, { status, headers });
    if (config.network !== 'testnet' || !auth || !reviewer || !/^[a-f0-9]{64}$/.test(reviewer) || !clientId) return denied(503);
    const { action, issued, salt, after, historyPage, id_token } = body;
    if (!action || Array.isArray(action) || typeof action !== 'object' || typeof issued !== 'number' || !Number.isSafeInteger(issued)
        || issued > nowMs + 30000 || nowMs - issued > 330000 || typeof salt !== 'string' || !/^[0-9a-f]{32}$/.test(salt)
        || typeof after !== 'string' || (after && !ACCOUNT_ID.test(after))
        || typeof historyPage !== 'number' || !Number.isSafeInteger(historyPage) || historyPage < 0 || historyPage > 1000000) return denied(401);
    try {
        if (verifier?.clientId !== clientId) verifier = { clientId, verify: createJwtVerifier({ issuer: auth.issuer, clientId }) };
        const identity = await (verify ? verify(id_token) : verifier.verify(id_token, { context: execution }));
        const expected = await payoutNonce(new URL(request.url).origin, config.marketContractId, request.headers.get('origin')!,
            issued, salt, after, historyPage, action as PayoutAction);
        if (identity.nonce !== expected) return denied(401);
        const key = await derivedFastAuthKey(view, auth, identity.sub);
        const bytes = Uint8Array.from(reviewer.match(/../g)!, part => parseInt(part, 16));
        if (key !== 'ed25519:' + baseEncode(bytes)) return denied(403);
    } catch (error) {
        return denied(error instanceof Error && error.message === 'invalid_token' ? 401 : 503);
    }
    let outcome;
    try {
        const { kind, ...fields } = action as PayoutAction;
        if (kind === 'approve') outcome = await approvePayout(db, provider.name, fields, nowMs, reviewer);
        else if (kind === 'cancel') outcome = await cancelApproval(db, provider.name, fields, nowMs, reviewer);
        else if (kind === 'record') outcome = await recordPayout(db, provider.name, fields, nowMs, reviewer);
        else if (kind !== 'list') return denied(400);
    } catch (error) {
        return cardError(error, cors);
    }
    try {
        return Response.json({ outcome, ...await payoutOverview(db, provider.name, after, historyPage) }, { headers });
    } catch {
        // Refresh failure cannot turn a committed receipt into an invitation to resubmit it.
        return outcome ? Response.json({ outcome, refreshRequired: true }, { headers }) : denied(503);
    }
}
