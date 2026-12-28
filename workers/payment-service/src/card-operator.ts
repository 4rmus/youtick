// Card path (roadmap E8): the payment operator's transaction sender. It writes `issue_card_ticket`
// for `paid` orders and `void_card_ticket` for `void_pending` orders. A single Durable Object
// runs a serial queue per distinct access key. Every transaction is
// recorded in D1 before it is sent. An unknown outcome is settled by reading the ticket from final
// state, never by resending blindly, and the contract refuses a second ticket for the same key or
// payment reference anyway.
import { JsonRpcProvider, KeyPairSigner, actions, base64Encode, baseDecode, baseEncode, createTransaction, encodeTransaction } from 'near-api-js';
import { verifiedCleengRefund } from './cleeng-refunds';
import type { View } from './market';

// Neither call takes a deposit (gate E8.0): the ticket's storage comes from the Market's reserve
// headroom, so the operator key is a function-call key that can sign nothing else.
// At 0.001 NEAR/Tgas upfront, both calls plus fees must fit the 0.05 test NEAR allowance.
// The deployed Market WASM used under 4 Tgas for issue and under 3 Tgas for void in sandbox.
export const CARD_OPERATOR_GAS = 20_000_000_000_000n;
/** The contract's refusal when the Market account cannot pay for another ticket's storage. */
export const RESERVE_HEADROOM_REFUSAL = 'Card ticket storage exceeds the operational reserve headroom';
/** After this many sends an order stops and waits for the operator (README, "Card path"). */
export const MAX_SEND_ATTEMPTS = 5;
/** The signature must still be valid when the transaction lands; block time trails the clock. */
const DEVICE_EXPIRY_MARGIN_MS = 2 * 60 * 1000;
const BATCH = 10;

/** `reserve_exhausted` is a confirmed failure that is the Market's to fix, not the order's. */
type Rejection = 'invalid_nonce' | 'expired_transaction' | 'invalid_access_key' | 'insufficient_allowance' | 'insufficient_balance' | 'invalid_transaction';
type Pending = 'rpc_rate_limited' | 'rpc_timeout' | 'rpc_unavailable' | 'tx_not_found' | 'included';
export type SendOutcome = 'success' | 'failure' | 'unknown' | 'reserve_exhausted' | Rejection | Pending;

export interface SignedCall {
    hash: string;
    send(): Promise<SendOutcome>;
}

/** Signs one call to Market V2 as the payment operator. Separate from sending so the hash is stored first. */
export type SignCall = (method: 'issue_card_ticket' | 'void_card_ticket' | 'issue_card_upload' | 'void_card_upload', args: Record<string, unknown>, deposit: bigint) => Promise<SignedCall>;

/** The final outcome of a sent transaction; `unknown` while the chain does not know it (yet). */
export type TxStatus = (hash: string) => Promise<SendOutcome>;

export interface OperatorDeps {
    db: D1Database;
    view: View;
    sign: SignCall;
    /** Additional distinct keys on the same account. Upload work stays on the primary. */
    ticketSigners?: readonly SignCall[];
    txStatus: TxStatus;
    expiredWithoutTicket: (ticketId: string, expiryMs: number) => Promise<boolean>;
    contractId: string;
    now: () => number;
}

interface OrderRow {
    upload_request: string | null;
    creator_id: string;
    order_id: string;
    payment_reference_hmac: string;
    publication_id: string;
    ticket_id: string;
    ticket_public_key: string;
    gross_minor: number;
    currency: string;
    session_public_key: string | null;
    certificate_sha256: string | null;
    device_expires_at_ms: number | null;
    device_signature: string | null;
    status: 'paid' | 'void_pending';
    void_reason: 'refund' | 'chargeback' | null;
    pending_tx_hash: string | null;
    issue_tx_hash: string | null;
    attempts: number;
}

interface ChainTicket {
    ticket_id: string;
    rail: string;
    status: string;
    card?: { payment_reference_hmac?: string } | null;
}

/** Fixed codes stored in `last_error`; never provider or RPC text. */
export type OperatorError = 'device_signature_missing' | 'device_signature_expired' | 'ticket_conflict' | 'send_failed'
    | 'outcome_unknown' | 'ticket_not_voidable' | 'issued_ticket_missing' | 'reserve_exhausted' | 'nonce_pending' | 'review_required' | Pending | Rejection;

export function outcomeOf(response: unknown): SendOutcome {
    const result = response as { status?: unknown; final_execution_status?: unknown } | null;
    if (result?.final_execution_status !== undefined && result.final_execution_status !== 'FINAL') return 'unknown';
    const status = result?.status;
    if (!status || typeof status !== 'object' || Array.isArray(status)) return 'unknown';
    if (!('Failure' in status)) return 'SuccessValue' in status && typeof status.SuccessValue === 'string' ? 'success' : 'unknown';
    if (!status.Failure || typeof status.Failure !== 'object' || Array.isArray(status.Failure)) return 'unknown';
    // The execution error carries the contract's panic text ("Smart contract panicked: …").
    return JSON.stringify(status.Failure).includes(RESERVE_HEADROOM_REFUSAL) ? 'reserve_exhausted' : 'failure';
}

function failed(outcome: SendOutcome): boolean {
    return ['failure', 'reserve_exhausted', 'invalid_nonce', 'expired_transaction', 'invalid_access_key', 'insufficient_allowance',
        'insufficient_balance', 'invalid_transaction'].includes(outcome);
}

export function nearSigner(input: {
    rpcUrl: string; operatorId: string; privateKey: string; contractId: string;
    storage: DurableObjectStorage; ticketOnly?: boolean;
}): { sign: SignCall; txStatus: TxStatus } {
    const provider = new JsonRpcProvider({ url: input.rpcUrl }, { retries: 1 });
    const signer = KeyPairSigner.fromSecretKey(input.privateKey as `ed25519:${string}`);
    let sentNonce: bigint | undefined;
    async function rpc(method: 'send_tx' | 'tx', hash: string, params: Record<string, string>): Promise<SendOutcome> {
        try {
            const response = await fetch(input.rpcUrl, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(12_000),
                body: JSON.stringify({ jsonrpc: '2.0', id: 'card-operator', method, params }),
            });
            if (response.status === 429) return 'rpc_rate_limited';
            if (!response.ok) return 'rpc_unavailable';
            const { result, error } = await response.json() as {
                result?: { final_execution_status?: string; transaction?: { hash?: string } };
                error?: { cause?: { name?: string }; data?: { TxExecutionError?: { InvalidTxError?: unknown } } };
            };
            if (error && result) return 'unknown';
            if (error) {
                const reason = error.cause?.name;
                if (reason === 'TIMEOUT_ERROR') return 'rpc_timeout';
                if (method === 'tx') return reason === 'UNKNOWN_TRANSACTION' ? 'tx_not_found' : 'unknown';
                if (reason !== 'INVALID_TRANSACTION') return 'unknown';
                const invalid = error.data?.TxExecutionError?.InvalidTxError;
                if (invalid === 'Expired') return 'expired_transaction';
                if (invalid && typeof invalid === 'object') {
                    if ('InvalidNonce' in invalid) return 'invalid_nonce';
                    if ('InvalidAccessKeyError' in invalid) {
                        const detail = invalid.InvalidAccessKeyError;
                        return detail && typeof detail === 'object' && 'NotEnoughAllowance' in detail
                            ? 'insufficient_allowance' : 'invalid_access_key';
                    }
                    if ('NotEnoughBalance' in invalid) return 'insufficient_balance';
                }
                return 'invalid_transaction';
            }
            if (result?.transaction?.hash !== undefined && result.transaction.hash !== hash) return 'unknown';
            if (result?.final_execution_status === 'FINAL' && result.transaction?.hash === hash) return outcomeOf(result);
            return ['INCLUDED', 'INCLUDED_FINAL', 'EXECUTED_OPTIMISTIC', 'EXECUTED'].includes(result?.final_execution_status ?? '')
                ? 'included' : 'unknown';
        } catch {
            return 'rpc_unavailable';
        }
    }
    const txStatus: TxStatus = hash => rpc('tx', hash, { tx_hash: hash, sender_account_id: input.operatorId, wait_until: 'NONE' });
    const sign: SignCall = async (method, args, deposit) => {
        // Always start with a final key read, including on a new alarm.
        const publicKey = await signer.getPublicKey();
        const key = await provider.viewAccessKey({
            accountId: input.operatorId, publicKey, finalityQuery: { finality: 'final' },
        });
        if (input.ticketOnly) {
            const call = key.permission !== 'FullAccess' && key.permission.FunctionCall;
            if (!call || call.receiver_id !== input.contractId || call.allowance == null || BigInt(call.allowance) <= 0n
                || call.method_names.length !== 2 || !call.method_names.includes('issue_card_ticket') || !call.method_names.includes('void_card_ticket')
                || !call.method_names.includes(method)) throw new Error('invalid_access_key');
        }
        // Inclusion can precede the next final block. Defer another order rather than reusing the nonce.
        if (sentNonce !== undefined && key.nonce < sentNonce) throw new Error('nonce_pending');
        // A stale RPC after a restart must not reuse a nonce on another order. Reserving
        // before the D1 claim may leave a gap, which ordinary NEAR access keys permit.
        const slot = `nonce:${input.operatorId}:${publicKey}`;
        const nonce = await input.storage.transaction(async txn => {
            const last = BigInt(await txn.get<string>(slot) ?? '0');
            const next = (last > key.nonce ? last : key.nonce) + 1n;
            await txn.put(slot, String(next));
            return next;
        });
        const transaction = createTransaction(input.operatorId, publicKey, input.contractId, nonce,
            [actions.functionCall(method, args, CARD_OPERATOR_GAS, deposit)], baseDecode(key.block_hash));
        const { txHash, signedTransaction } = await signer.signTransaction(transaction);
        const hash = baseEncode(txHash);
        const bytes = base64Encode(encodeTransaction(signedTransaction));
        return {
            hash,
            // Inclusion is not settlement. Only a matching final Market view grants access.
            send: () => {
                sentNonce = transaction.nonce;
                // A later alarm also starts from the final nonce, so request finalized inclusion.
                return rpc('send_tx', hash, { signed_tx_base64: bytes, wait_until: 'INCLUDED_FINAL' });
            },
        };
    };
    return { sign, txStatus };
}

interface ChainUpload {
    job_id: string;
    creator_id: string;
    fee_asset: string;
    fee_amount: string;
    fee_quote_hash: string;
    status: string;
}

async function readFulfillment(deps: OperatorDeps, order: OrderRow): Promise<ChainTicket | ChainUpload | null> {
    return order.upload_request
        ? deps.view<ChainUpload | null>(deps.contractId, 'get_media_job', { job_id: order.publication_id })
        : deps.view<ChainTicket | null>(deps.contractId, 'get_ticket', { ticket_id: order.ticket_id });
}

// Check before signing and again in the write that authorizes sending. A conflicting
// delivery can arrive during either the Market read or signing.
const voidEvidence = `SELECT 1 FROM card_ledger l JOIN card_orders o USING (order_id)
    WHERE l.order_id = ? AND l.kind = o.void_reason AND l.amount_minor < 0 AND l.provider = o.provider
    AND (o.upload_request IS NOT NULL OR (
        (o.provider <> 'cleeng' OR (o.charged_minor IS NOT NULL AND o.provider_payment_id IS NOT NULL))
        AND (o.provider <> 'cleeng' OR l.provider_event_id LIKE 'report:%'
            OR EXISTS (SELECT 1 FROM card_events e WHERE e.order_id=o.order_id AND e.provider=o.provider
                AND e.kind='refund' AND e.provider_event_id LIKE 'report:%' AND e.outcome='duplicate'
                AND e.amount_minor=-l.amount_minor AND e.currency=l.currency AND e.occurred_at_ms<=l.occurred_at_ms)
            OR EXISTS (SELECT 1 FROM (${verifiedCleengRefund} AND r.outcome='applied') v
                WHERE v.order_id=l.order_id AND v.provider_event_id=l.provider_event_id))
        AND l.currency = COALESCE(o.charged_currency, o.currency)
        AND -l.amount_minor = COALESCE(o.charged_minor, o.gross_minor)
        AND (SELECT COUNT(*) FROM card_ledger WHERE order_id = o.order_id AND kind <> 'sale') = 1)) LIMIT 1`;

/** Updates the order only if its status is still the one read; returns whether it did. */
async function update(deps: OperatorDeps, order: OrderRow, fields: Record<string, string | number | null>): Promise<boolean> {
    const names = Object.keys(fields);
    const reserveVoid = order.status === 'void_pending' && typeof fields.pending_tx_hash === 'string';
    const result = await deps.db.prepare(`UPDATE card_orders SET ${names.map((name) => `${name} = ?`).join(', ')}, updated_at_ms = ?
        WHERE order_id = ? AND status = ? AND pending_tx_hash IS ? AND device_expires_at_ms IS ?
        ${reserveVoid ? `AND EXISTS (${voidEvidence})` : ''}`)
        .bind(...names.map((name) => fields[name]), deps.now(), order.order_id, order.status, order.pending_tx_hash,
            order.device_expires_at_ms, ...(reserveVoid ? [order.order_id] : [])).run();
    return Boolean(result.meta?.changes);
}

function ours(ticket: ChainTicket | ChainUpload | null, order: OrderRow): boolean {
    if (!ticket) return false;
    if (order.upload_request) {
        return 'job_id' in ticket && ticket.job_id === order.publication_id && ticket.creator_id === order.creator_id
            && ticket.fee_asset === 'CARD_USD' && ticket.fee_amount === String(order.gross_minor)
            && ticket.fee_quote_hash === order.payment_reference_hmac;
    }
    return 'rail' in ticket && ticket.rail === 'card' && ticket.ticket_id === order.ticket_id && ticket.card?.payment_reference_hmac === order.payment_reference_hmac;
}

async function expiredIssue(deps: OperatorDeps, order: OrderRow): Promise<boolean> {
    if (order.upload_request) return false;
    const expiry = order.device_expires_at_ms;
    return expiry !== null && Number.isSafeInteger(expiry) && expiry > 0 && deps.now() >= expiry
        && await deps.expiredWithoutTicket(order.ticket_id, expiry);
}

function pendingError(outcome: SendOutcome): string {
    return outcome === 'unknown' ? 'outcome_unknown' : outcome === 'success' ? 'included' : outcome;
}

async function sendRecorded(order: OrderRow, call: SignedCall) {
    const result = await call.send();
    console.log(JSON.stringify({ event: 'card_transaction', action: order.status === 'paid' ? 'issue' : 'void', result }));
    return result;
}

async function issue(deps: OperatorDeps, order: OrderRow): Promise<'issued' | unknown> {
    const before = await readFulfillment(deps, order);
    if (before) {
        if (!ours(before, order)) return update(deps, order, { last_error: 'ticket_conflict', attempts: MAX_SEND_ATTEMPTS });
        // A refund raced the issue: the ticket is ours, so it now needs a void.
        return update(deps, order, { status: 'issued', issue_tx_hash: order.pending_tx_hash, pending_tx_hash: null, last_error: null });
    }
    if (order.pending_tx_hash) {
        // After on-chain expiry a new buyer signature is needed, never a second charge.
        if (await expiredIssue(deps, order)) {
            return update(deps, order, { pending_tx_hash: null,
                last_error: order.attempts >= MAX_SEND_ATTEMPTS ? 'review_required' : 'device_signature_expired' });
        }
        const outcome = await deps.txStatus(order.pending_tx_hash);
        if (!failed(outcome)) return update(deps, order, { last_error: pendingError(outcome) });
        if (!(await update(deps, order, { pending_tx_hash: null }))) return;
        order = { ...order, pending_tx_hash: null };
    }
    if (order.attempts >= MAX_SEND_ATTEMPTS) return;
    let call: SignedCall;
    if (order.upload_request) {
        call = await deps.sign('issue_card_upload', {
            request: JSON.parse(order.upload_request), payment_reference_hmac: order.payment_reference_hmac,
            gross_minor: String(order.gross_minor), currency: order.currency,
        }, 0n);
    } else {
        if (!order.device_signature || !order.session_public_key || !order.certificate_sha256 || order.device_expires_at_ms === null) {
            return update(deps, order, { last_error: 'device_signature_missing' });
        }
        if (order.device_expires_at_ms - DEVICE_EXPIRY_MARGIN_MS <= deps.now()) {
            // The buyer's page asks the ticket key to sign again (POST /v1/card-orders/<id>/device).
            return update(deps, order, { last_error: 'device_signature_expired' });
        }
        call = await deps.sign('issue_card_ticket', {
            ticket_public_key: order.ticket_public_key, publication_id: order.publication_id,
            device: {
                session_public_key: order.session_public_key, certificate_sha256: order.certificate_sha256,
                expires_at_ms: String(order.device_expires_at_ms), signature: order.device_signature,
            },
            payment_reference_hmac: order.payment_reference_hmac, gross_minor: String(order.gross_minor), currency: order.currency,
        }, 0n);
    }
    // A refund that arrived meanwhile moved the order on; then nothing is sent.
    if (!(await update(deps, order, { pending_tx_hash: call.hash, attempts: order.attempts + 1 }))) return;
    // From here a refund turns the order into void_pending (src/card-events.ts), never cancelled.
    order = { ...order, pending_tx_hash: call.hash };
    const outcome = await sendRecorded(order, call);
    const after = await readFulfillment(deps, order);
    if (ours(after, order)) {
        if (await update(deps, order, { status: 'issued', issue_tx_hash: call.hash, pending_tx_hash: null, last_error: null })) return 'issued';
        return;
    }
    // A confirmed failure with no ticket on chain releases the order (a refund may cancel it and the
    // buyer may sign again); an unknown outcome keeps the hash until the ticket is read again.
    if (!failed(outcome)) return update(deps, order, { last_error: pendingError(outcome) });
    if (outcome === 'reserve_exhausted') {
        // The Market account cannot pay for the ticket's storage: nothing about this order is wrong,
        // so the send is not counted and the order waits for the cron until the owner tops up the
        // Market (README, "Card path"). Each retry still burns the operator's gas on a failed call.
        return update(deps, order, { last_error: 'reserve_exhausted', pending_tx_hash: null, attempts: order.attempts });
    }
    await update(deps, order, { last_error: outcome === 'failure' ? 'send_failed' : outcome, pending_tx_hash: null });
}

async function voidTicket(deps: OperatorDeps, order: OrderRow): Promise<unknown> {
    if (!order.void_reason || !await deps.db.prepare(voidEvidence).bind(order.order_id).first()) {
        if (order.pending_tx_hash && order.attempts > 0) {
            const final = await readFulfillment(deps, order);
            if (final?.status === 'voided' && ours(final, order)) {
                return update(deps, order, { status: 'voided', void_tx_hash: order.pending_tx_hash, pending_tx_hash: null, last_error: null });
            }
        }
        return update(deps, order, { last_error: 'review_required' });
    }
    const before = await readFulfillment(deps, order);
    // Only an in-flight issuance can expire without a ticket. An issued ticket recovered
    // from Market may have no local issue hash, even while its void is pending.
    if (!before && !order.issue_tx_hash && order.pending_tx_hash && order.attempts === 0) {
        if (!await expiredIssue(deps, order)) {
            const outcome = await deps.txStatus(order.pending_tx_hash);
            if (!failed(outcome)) return update(deps, order, { last_error: pendingError(outcome) });
        }
        return update(deps, order, { status: 'cancelled', pending_tx_hash: null, last_error: null });
    }
    // The issuance was confirmed earlier. A missing read cannot prove cancellation or spend a void attempt.
    if (!before) return update(deps, order, { last_error: 'issued_ticket_missing' });
    if (before.status === (order.upload_request ? 'Voided' : 'voided') && ours(before, order)) {
        return update(deps, order, { status: 'voided', void_tx_hash: order.pending_tx_hash, pending_tx_hash: null, last_error: null });
    }
    if (order.upload_request && (!ours(before, order) || before.status !== 'Authorized')) {
        // Published content may already have viewers. Park for manual review without touching their tickets.
        return update(deps, order, { last_error: 'review_required', attempts: MAX_SEND_ATTEMPTS });
    }
    if (!order.upload_request && (!ours(before, order) || !['purchased', 'watched'].includes(before.status))) {
        return update(deps, order, { last_error: 'ticket_not_voidable', attempts: MAX_SEND_ATTEMPTS });
    }
    if (order.pending_tx_hash) {
        if (!order.issue_tx_hash && order.attempts === 0) {
            // The refund arrived during issuance. Preserve that hash before recording a void.
            if (!await update(deps, order, { issue_tx_hash: order.pending_tx_hash, pending_tx_hash: null })) return;
        } else {
            const outcome = await deps.txStatus(order.pending_tx_hash);
            if (!failed(outcome)) return update(deps, order, { last_error: pendingError(outcome) });
            if (!await update(deps, order, { pending_tx_hash: null })) return;
        }
        order = { ...order, pending_tx_hash: null };
    }
    if (order.attempts >= MAX_SEND_ATTEMPTS) return;
    const call = order.upload_request
        ? await deps.sign('void_card_upload', { job_id: order.publication_id, payment_reference_hmac: order.payment_reference_hmac, reason: order.void_reason }, 0n)
        : await deps.sign('void_card_ticket', { ticket_id: order.ticket_id, reason: order.void_reason ?? 'refund' }, 0n);
    if (!(await update(deps, order, { pending_tx_hash: call.hash, attempts: order.attempts + 1 }))) return;
    order = { ...order, pending_tx_hash: call.hash };
    const outcome = await sendRecorded(order, call);
    const after = await readFulfillment(deps, order);
    if (after?.status === (order.upload_request ? 'Voided' : 'voided') && ours(after, order)) {
        await update(deps, order, { status: 'voided', void_tx_hash: call.hash, pending_tx_hash: null, last_error: null });
        return;
    }
    if (!failed(outcome)) return update(deps, order, { last_error: pendingError(outcome) });
    await update(deps, order, { last_error: outcome === 'failure' ? 'send_failed' : outcome, pending_tx_hash: null });
}

/**
 * Works through orders waiting for the chain, oldest first. Returns how many still wait, so the
 * caller can schedule another run. An RPC failure leaves the order as it was.
 */
export async function runCardOperator(deps: OperatorDeps): Promise<{ processed: number; waiting: number; drain?: boolean }> {
    const signers = [deps.sign, ...(deps.ticketSigners ?? [])];
    const limit = BATCH * signers.length;
    const rows = (await deps.db.prepare(`SELECT * FROM card_orders WHERE status IN ('paid', 'void_pending') AND (attempts < ? OR pending_tx_hash IS NOT NULL)
        ORDER BY updated_at_ms LIMIT ?`).bind(MAX_SEND_ATTEMPTS, limit).all<OrderRow>()).results ?? [];
    // Reserve primary capacity for uploads before assigning tickets. Keep the
    // original order within each batch and leave excess uploads for the next alarm.
    const batches = signers.map(() => [] as OrderRow[]);
    const loads = signers.map(() => 0);
    loads[0] = Math.min(BATCH, rows.filter(row => row.upload_request).length);
    for (const row of rows) {
        const index = row.upload_request ? 0 : loads.indexOf(Math.min(...loads));
        if (batches[index].length >= BATCH) continue;
        batches[index].push(row);
        if (!row.upload_request) loads[index]++;
    }
    let processed = 0;
    let issued = 0;
    await Promise.all(batches.map(async (batch, index) => {
        const lane = { ...deps, sign: signers[index] };
        for (const order of batch) {
            try {
                if (order.status === 'paid') {
                    if (await issue(lane, order) === 'issued') issued++;
                } else await voidTicket(lane, order);
                processed++;
            } catch (error) {
                const code = error instanceof Error && (error.message === 'nonce_pending' || error.message === 'invalid_access_key')
                    ? error.message : 'rpc_unavailable';
                await update(lane, order, { last_error: code }).catch(() => undefined);
            }
        }
    }));
    // Orders that wait for the buyer, the chain or the Market's NEAR are left to the cron. Once a
    // ticket was issued again the Market can pay, so a backlog of `reserve_exhausted` orders is
    // drained batch by batch instead of ten per cron tick.
    const parked = ['device_signature_missing', 'device_signature_expired', 'outcome_unknown', 'tx_not_found', 'review_required',
        ...(issued ? [] : ['reserve_exhausted'])];
    const waiting = await deps.db.prepare(`SELECT COUNT(*) AS n FROM card_orders WHERE status IN ('paid', 'void_pending') AND attempts < ?
        AND (last_error IS NULL OR last_error NOT IN (${parked.map(() => '?').join(', ')}))`)
        .bind(MAX_SEND_ATTEMPTS, ...parked).first<{ n: number }>();
    // Accelerate a healthy parallel backlog only. Never fast-retry a partially failed batch.
    return { processed, waiting: Number(waiting?.n ?? 0), ...(signers.length > 1 && issued === limit ? { drain: true } : {}) };
}
