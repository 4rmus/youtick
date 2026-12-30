import { baseDecode, baseEncode } from 'near-api-js';
import { cardCurrencies } from '../../../protocol/youtick-market-v2/card-earnings';
import { studioProof } from '../../../protocol/youtick-market-v2/direct-studio';
import { creatorPayoutMessage, type CreatorPayoutAction, type PayoutAction } from '../../../protocol/youtick-market-v2/payout-review';
import {
    approveRequestedPayout, cancelApproval, creatorPayouts, declinePayoutRequest, payoutOverview, recordPayout, requestPayout,
} from './card-payouts';
import { cardError, type CardContext } from './card-routes';
import { ACCOUNT_ID, type Env } from './env';
import { reviewerAuth } from './reviewer-auth';

const hex = (s: unknown, n: number): s is string => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/.test(s);
const ref = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(s);
const names = (body: object) => Object.keys(body).sort().join(',');
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const cents = (body: Record<string, unknown>) => typeof body.currency === 'string' && cardCurrencies.includes(body.currency)
    && positive(body.amount_minor);

// A version refers to a single externally verified bank record. No client may create or edit a mapping.
function beneficiaries(env: Env) {
    const result = new Map<string, string>();
    const versions = new Set<string>();
    if (!env.CARD_PAYOUT_BENEFICIARIES) return result;
    for (const entry of env.CARD_PAYOUT_BENEFICIARIES.split(',')) {
        const match = /^([0-9a-f]{64})=([0-9a-f]{32})$/.exec(entry);
        if (!match || result.has(match[1]) || versions.has(match[2])) return null;
        result.set(match[1], match[2]);
        versions.add(match[2]);
    }
    return result;
}

function validReview(value: unknown): value is PayoutAction {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const action = value as Record<string, unknown>;
    const fields = names(action);
    switch (action.kind) {
        case 'list': return fields === 'kind';
        case 'cancel': return fields === 'approval_id,kind,not_sent' && ref(action.approval_id) && action.not_sent === true;
        case 'decline': return fields === 'kind,not_sent,request_id' && hex(action.request_id, 32) && action.not_sent === true;
        case 'approve':
        case 'record':
            if (!cents(action) || !hex(action.creator, 64) || action.confirmed !== true) return false;
            return action.kind === 'approve'
                ? fields === 'amount_minor,approval_id,beneficiary_ref,confirmed,creator,currency,kind'
                    && hex(action.approval_id, 32) && hex(action.beneficiary_ref, 32)
                : fields === 'amount_minor,approval_id,confirmed,creator,currency,kind,paid_at_ms,receipt_ref'
                    && ref(action.approval_id) && ref(action.receipt_ref) && positive(action.paid_at_ms);
        default: return false;
    }
}

export async function payoutReview(request: Request, body: Record<string, unknown>, env: Env, context: CardContext,
    cors: Record<string, string>, execution?: ExecutionContext) {
    const { db, nowMs, provider } = context;
    const headers = { ...cors, 'Cache-Control': 'no-store' };
    const denied = (status: number) => Response.json({ error: 'review_unavailable' }, { status, headers });
    const { action, after, historyPage } = body;
    if (!validReview(action) || typeof after !== 'string' || (after && !ACCOUNT_ID.test(after))
        || typeof historyPage !== 'number' || !Number.isSafeInteger(historyPage) || historyPage < 0 || historyPage > 1000000) {
        return denied(400);
    }
    const recipients = beneficiaries(env);
    if (!recipients) return denied(503);
    const reviewer = await reviewerAuth(request, body, env, context, execution);
    if (typeof reviewer !== 'string') {
        return new Response(reviewer.body, { status: reviewer.status, headers: { ...headers, 'Content-Type': 'application/json' } });
    }
    let outcome;
    try {
        const { kind, ...fields } = action;
        if (action.kind === 'approve') {
            const current = recipients.get(action.creator);
            if (!current || current !== action.beneficiary_ref) return denied(409);
            outcome = await approveRequestedPayout(db, provider.name, fields, nowMs, reviewer, current);
        } else if (kind === 'decline') outcome = await declinePayoutRequest(db, provider.name, fields, nowMs, reviewer);
        else if (kind === 'cancel') outcome = await cancelApproval(db, provider.name, fields, nowMs, reviewer);
        else if (kind === 'record') outcome = await recordPayout(db, provider.name, fields, nowMs, reviewer);
    } catch (error) {
        return cardError(error, cors);
    }
    try {
        const overview = await payoutOverview(db, provider.name, after, historyPage);
        for (const row of overview.accounts) {
            if (row.request) row.beneficiary_current = recipients.get(row.creator) === row.request.beneficiary_ref;
        }
        return Response.json({ outcome, ...overview }, { headers });
    } catch {
        // Refresh failure cannot turn a committed receipt into an invitation to resubmit it.
        return outcome ? Response.json({ outcome, refreshRequired: true }, { headers }) : denied(503);
    }
}

function validArtist(value: unknown): value is CreatorPayoutAction {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const action = value as Record<string, unknown>;
    if (action.kind === 'list') return names(action) === 'kind';
    return action.kind === 'request' && names(action) === 'amount_minor,beneficiary_ref,currency,kind,request_id'
        && cents(action) && hex(action.request_id, 32) && hex(action.beneficiary_ref, 32);
}

export async function studioPayouts(request: Request, body: Record<string, unknown>, env: Env, context: CardContext,
    cors: Record<string, string>) {
    const { db, config, view, provider, nowMs } = context;
    const headers = { ...cors, 'Cache-Control': 'no-store' };
    const denied = (status: number) => Response.json({ error: 'payout_unavailable' }, { status, headers });
    const { creator, creator_public_key: key, issued, nonce, action, signature } = body;
    if (names(body) !== 'action,creator,creator_public_key,issued,nonce,signature' || !validArtist(action)
        || !hex(creator, 64) || !hex(nonce, 32) || typeof key !== 'string' || !positive(issued)) return denied(400);
    const expires = issued + 120_000;
    const now = () => Math.max(nowMs, Date.now());
    if (issued > nowMs + 5000 || expires <= now()) return denied(401);
    const recipients = beneficiaries(env);
    if (!recipients) return denied(503);
    const beneficiary = recipients.get(creator) ?? null;
    const market = config.marketContractId;
    const message = creatorPayoutMessage(new URL(request.url).origin, market, request.headers.get('origin')!,
        creator, key, issued, nonce, action);
    // Market also returns null while direct Studio is disabled. Recheck across D1 waits
    // so an intervening key rotation cannot disclose balances to the retired browser.
    const resolve = (publicKey: string) =>
        view<string | null>(market, 'resolve_studio_creator', { creator_public_key: publicKey });
    const current = async () => await resolve(key) === creator && now() < expires;
    try {
        const valid = await studioProof({ creator, publicKey: key, message, signature, decode: baseDecode, encode: baseEncode, resolve });
        if (!valid || expires <= now()) return denied(401);
        // Consume the signed nonce before reading any balances or accepting an instruction.
        const data = new TextEncoder().encode(JSON.stringify(['youtick.payout.artist.v1', market, creator, nonce]));
        const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
        const proof = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
        const [, consumed] = await db.batch([
            db.prepare('DELETE FROM payout_proofs WHERE digest IN (SELECT digest FROM payout_proofs WHERE expires_at_ms<=? LIMIT 128)').bind(nowMs),
            db.prepare('INSERT OR IGNORE INTO payout_proofs (digest, expires_at_ms) VALUES (?, ?)').bind(proof, expires),
        ]);
        // A delayed RPC or write can outlive the proof even if it was fresh on arrival.
        if (consumed.meta.changes !== 1 || expires <= now()) return denied(401);
    } catch { return denied(503); }
    try {
        let outcome;
        if (action.kind === 'request') {
            if (!beneficiary || action.beneficiary_ref !== beneficiary) return denied(409);
            if (!await current()) return denied(401);
            const { currency, amount_minor, request_id } = action;
            outcome = await requestPayout(db, provider.name, { creator, currency, amount_minor, request_id }, now(), beneficiary);
        }
        const balances = await creatorPayouts(db, provider.name, creator, beneficiary);
        if (!await current()) return denied(401);
        return Response.json({ creator, beneficiary_ref: beneficiary, balances, outcome }, { headers });
    } catch (error) {
        return cardError(error, cors);
    }
}
