// RelayerControl: the single Durable Object that owns the relayer key's nonces, the per-identity
// records, invite codes and the daily spending counters. The front Worker verifies tokens and
// derives accounts; this object only receives verified, minimal inputs (never raw subjects).
import { KeyPairSigner, Signature, actions, baseDecode, baseEncode, createTransaction } from 'near-api-js';
import type { Env } from './env';
import { relayerConfig, relayerControlId, type RelayerConfig } from './env';
import { createNearClient, retryFinalRead, type NearClient, type TxOutcome } from './near';
import {
    checkDeviceArgs, deviceRequestId, isCanonicalEd25519, parseDeviceArgs, purchaseExpiresAtMs, ticketDevices, uploadExpiresAtMs,
    type DeviceArgs,
} from './market';
import { parsePurchaseFields, purchaseDelegate, sameBytes, type PurchaseFields } from './purchase';
import { parseUploadFields, parseUploadKeyFields, uploadDelegate, uploadKeyDelegate, type UploadFields, type UploadKeyFields } from './upload';

const CKD_GAS = 150_000_000_000_000n;
const STORAGE_DEPOSIT_GAS = 30_000_000_000_000n;
const FT_TRANSFER_GAS = 30_000_000_000_000n;
/** fast-auth `sign` forwards to the MPC network; the spike used the full 300 TGas and 1 yocto. */
const FAST_AUTH_SIGN_GAS = 300_000_000_000_000n;
const ONE_YOCTO = 1n;
/** Fixed gas for ticket-signed device calls to Market V2. */
const DEVICE_GAS = 30_000_000_000_000n;
/** A device listed with `authorized_at_ms` this close to the request (block time vs. this clock) counts as its effect. */
const DEVICE_EFFECT_SLACK_MS = 5 * 60 * 1000;
/** Before this, an unconfirmed transaction is simply still in flight. */
const RESEND_AFTER_MS = 30 * 1000;
/** After this, a transaction the chain reports as unknown, with its nonce passed, did not land. */
const LANDING_WINDOW_MS = 3 * 60 * 1000;
/** Give the authenticated browser time to collect its CKD result before alarm cleanup. */
const CKD_RECORD_TTL_MS = 10 * 60 * 1000;
/** A purchase still waiting for its fast-auth signature after this needs a new approval. */
const SIGN_TIMEOUT_MS = 10 * 60 * 1000;
/** A relay must still land before the message's device and VAT signatures expire. */
const RELAY_EXPIRY_MARGIN_MS = 30 * 1000;
/** Finished purchases and device links stay readable on the status route for this long. */
const PURCHASE_RECORD_TTL_MS = 24 * 60 * 60 * 1000;
const DEVICE_SESSION_TTL_MS = 30 * 86_400_000;
const POLL_DELAYS_MS = [1_000, 2_000, 3_000, 4_000];

type TxState = 'BROADCAST' | 'SUCCESS' | 'FAILED' | 'STUCK';

interface TxRecord {
    state: TxState;
    payloadSha256: string;
    receiverId: string;
    nonce: string;
    blockHash: string;
    /** Absent on new CKD records. Older records may contain signed bytes until cleanup. */
    signedTxBase64?: string;
    txHash: string;
    value?: string | null;
    createdAtMs: number;
    broadcastAtMs: number;
}

/** What the relayed delegate does; a record without `kind` predates uploads and is a purchase. */
type RelayKind = 'purchase' | 'upload' | 'upload_key';
type RelayFields = PurchaseFields | UploadFields | UploadKeyFields;

/**
 * One NEAR Auth relay (a purchase, an upload fee payment or an upload-key replacement), keyed by
 * the SHA-256 of its delegate bytes. `signing` holds the approval token until fast-auth has
 * signed; `relaying` holds the MPC signature instead. `retryable` marks a failure before anything
 * was relayed, so a new approval of the same bytes may start again.
 */
interface PurchaseRecord {
    state: 'signing' | 'relaying' | 'submitted' | 'failed';
    kind?: RelayKind;
    identityHash: string;
    accountId: string;
    userPublicKey: string;
    fields: RelayFields;
    token?: string;
    signature?: string;
    /** The fast-auth sign transaction of a purchase that expired; its signature may still be on chain. */
    signTxHash?: string;
    txHash?: string | null;
    error?: string;
    retryable?: boolean;
    createdAtMs: number;
    updatedAtMs: number;
}

/** A ticket-signed device action. Session metadata is private to the outbox. */
interface DeviceRecord {
    loginHash?: string;
    revokeScope?: string;
    selfHash?: string;
    /** `listed`: the transaction failed, but the ticket lists the device anyway (another request linked it). */
    state: 'submitting' | 'submitted' | 'listed' | 'removed' | 'failed';
    ticketId: string;
    args: DeviceArgs;
    /** The device this link replaces, as the pre-check read it. */
    evicts: string | null;
    /** The device was already linked; renewals are not charged against the daily limit. */
    renewal?: boolean;
    txHash: string | null;
    error?: string;
    createdAtMs: number;
    updatedAtMs: number;
}

interface DeviceSession {
    viewer: string;
    scope: string;
    startedAtMs: number;
}

interface Removal {
    startedAtMs: number;
    selfHash?: string;
}

async function ticketSessionKey(args: DeviceArgs) {
    return `session:ticket:${await sha256Hex(`${args.ticket_id}|${args.session_public_key}`)}`;
}

async function pendingRemovalKeys(scope: string, args: DeviceArgs) {
    return [`removing:${scope}`, `removing:${await ticketSessionKey(args)}`];
}

/** What the pre-check reports again after an `add_device` transaction failed on chain. */
const DEVICE_FAILURES = new Set(['device_invalid', 'ticket_not_found', 'ticket_not_playable', 'publication_unavailable',
    'device_epoch_stale', 'eviction_not_confirmed', 'signature_expired', 'storage_unavailable']);

interface IdentityRecord {
    accountId: string;
    ready: boolean;
    createdAtMs: number;
}

interface InviteRecord {
    amountMicro: string;
    createdAtMs: number;
    expiresAtMs: number;
    state: 'open' | 'reserved' | 'paid';
    identityHash?: string;
    accountId?: string;
}

type Action = ReturnType<typeof actions.transfer>;

/**
 * How a transaction that may not have landed is recovered.
 * - `poll`: only look up the original hash (CKD).
 * - `resign`: the original approval is still required.
 * - `check`: sign again only if `effectDone` shows the effect is missing on chain.
 * - `manual`: never sign again automatically (money transfers without an on-chain check).
 */
interface SubmitPolicy {
    recovery: 'poll' | 'resign' | 'check' | 'manual';
    effectDone?: () => Promise<boolean>;
    /** False once signing again could only fail on chain (an expired signature inside the call): the record fails instead. */
    canResign?: () => boolean;
    /** A removal is reconciled from the ticket, never rebroadcast on an uncertain status. */
    removalExpiresAtMs?: number;
    /** A pending device link may outlive the login that requested it. */
    authorizeSend?: () => Promise<void>;
    /** Allow a new attempt after a final on-chain failure (nothing moved). */
    retryFailed?: boolean;
}

export interface ControlDeps {
    near?: NearClient;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

async function sha256Hex(value: string | Uint8Array): Promise<string> {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

export class RelayerControl {
    private readonly activeCkd = new Set<string>();
    private lock: Promise<unknown> = Promise.resolve();
    private readonly near: NearClient;
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor(private readonly state: DurableObjectState, private readonly env: Env, deps: ControlDeps = {}) {
        this.near = deps.near ?? createNearClient(env.NEAR_RPC_URL ?? '');
        this.now = deps.now ?? (() => Date.now());
        this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }

    async fetch(request: Request): Promise<Response> {
        const config = relayerConfig(this.env);
        if (!config) return json({ error: 'relayer_not_configured' }, 503);
        const path = new URL(request.url).pathname;
        let body: Record<string, unknown>;
        try {
            body = await request.json() as Record<string, unknown>;
        } catch {
            return json({ error: 'invalid_request' }, 400);
        }
        try {
            switch (path) {
                case '/account/ready': {
                    const identity = requireHex64(body.identityHash);
                    const record = await this.state.storage.get<IdentityRecord>(`identity:${identity}`);
                    return record?.ready === true
                        ? json({ accountId: requireHex64(record.accountId), ready: true })
                        : json({ ready: false }, 404);
                }
                case '/account': return await this.ensureAccount(config, body);
                case '/private-login': return await this.privateLogin(config, body);
                case '/ckd': return await this.requestCkd(config, body);
                case '/invite/create': return await this.createInvite(config, body);
                case '/invite/redeem': return await this.redeemInvite(config, body);
                case '/invite/status': return await this.inviteStatus(body);
                case '/purchase': return await this.relayDelegate(config, body, 'purchase');
                case '/purchase/status': return await this.advancePurchase(config, requireHex64(body.purchaseId), 'purchase');
                case '/upload': return await this.relayDelegate(config, body, 'upload');
                case '/upload-key': return await this.relayDelegate(config, body, 'upload_key');
                case '/upload/status': return await this.advancePurchase(config, requireHex64(body.uploadId), 'upload');
                case '/device/session': {
                    const session = await this.deviceSession(this.state.storage, body.sessionHash);
                    if (await this.reconcileRemoval(config, session.scope)) throw new Error('device_session_revoked');
                    return json({ active: true });
                }
                case '/device':
                case '/device/revoke': return await this.linkDevice(config, body, path === '/device/revoke');
                case '/device/status': return await this.advanceDevice(config, requireHex64(body.deviceRequestId));
                default: return json({ error: 'not_found' }, 404);
            }
        } catch (error) {
            const code = error instanceof Error ? error.message : 'internal_error';
            const known: Record<string, number> = {
                private_login_unavailable: 503, invalid_token: 401, daily_limit_reached: 429, identity_limit_reached: 429, identity_conflict: 409, account_required: 409,
                invite_unavailable: 409, invite_already_used: 409, ckd_already_requested: 409, tx_failed: 502,
                tx_needs_review: 503, mutations_disabled: 503, relayer_key_invalid: 503, rpc_unavailable: 503,
                payload_conflict: 409, invalid_request: 400, purchase_not_found: 404, approval_rejected: 409,
                approval_expired: 409, relay_failed: 502, signature_expired: 409, upload_not_found: 404, upload_key_expired: 409,
                devices_disabled: 503, device_session_revoked: 401, device_request_not_found: 404, ticket_limit_reached: 429, device_add_failed: 502, device_revoke_failed: 502,
                device_invalid: 400, ticket_not_found: 404, ticket_not_playable: 409, publication_unavailable: 409,
                device_epoch_stale: 409, eviction_not_confirmed: 409, storage_unavailable: 503,
            };
            if (known[code]) return json({ error: code }, known[code]);
            // The object only reads the relayer's own access key.
            if (code === 'access_key_missing') return json({ error: 'relayer_key_invalid' }, 503);
            console.error(JSON.stringify({ event: 'relayer_internal_error', path }));
            return json({ error: 'internal_error' }, 500);
        }
    }

    /**
     * Strips id_tokens from stale CKD records and drops settled ones, finishes purchases and device
     * links whose client stopped asking, and removes finished records after their TTL.
     */
    async alarm(): Promise<void> {
        if (!this.state.id.equals(relayerControlId(this.env))) return;
        const config = relayerConfig(this.env);
        let pending = false;
        for (const [key, record] of await this.state.storage.list<TxRecord>({ prefix: 'tx:ckd:' })) {
            const nonce = key.slice('tx:ckd:'.length);
            if (this.activeCkd.has(nonce) || this.now() - record.createdAtMs < CKD_RECORD_TTL_MS) {
                pending = true;
                continue;
            }
            // Expiry ends collection, not proof of success. Preserve the hash even for unknown outcomes.
            this.activeCkd.add(nonce);
            try {
                await this.finishCkd(nonce, record);
            } finally {
                this.activeCkd.delete(nonce);
            }
        }
        for (const [key, record] of await this.state.storage.list<PurchaseRecord>({ prefix: 'purchase:' })) {
            const id = key.slice('purchase:'.length);
            if (record.state === 'submitted' || record.state === 'failed') {
                if (this.now() - record.updatedAtMs > PURCHASE_RECORD_TTL_MS) {
                    await this.state.storage.delete([key, `tx:relay:${id}`]);
                } else {
                    pending = true;
                }
                continue;
            }
            pending = true;
            if (!config) continue;
            try {
                await this.advancePurchase(config, id);
            } catch {
                // Recorded on the purchase; the status route reports it.
            }
            const current = await this.state.storage.get<PurchaseRecord>(key);
            if (current?.state === 'signing' && this.now() - current.createdAtMs > SIGN_TIMEOUT_MS) {
                // Not retryable: an unconfirmed sign may still have landed, and its signature is public.
                await this.failPurchase(id, 'approval_expired', false).catch(() => undefined);
            }
        }
        for (const [key, record] of await this.state.storage.list<DeviceRecord>({ prefix: 'device:' })) {
            const id = key.slice('device:'.length);
            if (record.state !== 'submitting') {
                if (this.now() - record.updatedAtMs > PURCHASE_RECORD_TTL_MS) {
                    await this.state.storage.delete([key, `tx:device:${id}`]);
                } else {
                    pending = true;
                }
                continue;
            }
            pending = true;
            if (!config) continue;
            try {
                await this.advanceDevice(config, id);
            } catch {
                // Recorded on the device link; the status route reports it.
            }
        }
        // Check expiry on every use. Sweep the longer-lived session records at most daily.
        const sweep = await this.state.storage.get<number>('next-session-sweep');
        let sessions = false;
        if (sweep && sweep > this.now()) sessions = true;
        else {
            for (const [key, value] of await this.state.storage.list<Removal>({ prefix: 'session:' })) {
                const oldest = this.now() - (key.startsWith('session:private:') ? 600_000 : DEVICE_SESSION_TTL_MS);
                if (value.startedAtMs > oldest) { sessions = true; continue; }
                await this.state.storage.transaction(async txn => {
                    const current = await txn.get<Removal>(key);
                    if (current && current.startedAtMs <= oldest) await txn.delete(key);
                });
            }
            if (sessions) await this.state.storage.put('next-session-sweep', this.now() + 86_400_000);
            else if (sweep) await this.state.storage.delete('next-session-sweep');
        }
        if (pending || sessions) await this.state.storage.setAlarm(this.now() + CKD_RECORD_TTL_MS);
    }

    /** Keeps the earliest scheduled alarm instead of pushing it back on every request. */
    private async ensureAlarm(): Promise<void> {
        if (await this.state.storage.getAlarm() === null) await this.state.storage.setAlarm(this.now() + CKD_RECORD_TTL_MS);
    }

    // --- Operations -------------------------------------------------------------------------

    /** A card upload needs the account key only. Stored ready always means USDC is registered. */
    private async ensureAccount(config: RelayerConfig, body: Record<string, unknown>): Promise<Response> {
        const identity = requireHex64(body.identityHash);
        const accountId = requireHex64(body.accountId);
        const key = `identity:${identity}`;
        const record = await this.state.storage.transaction(async (txn) => {
            // Do not sponsor setup from a login token already submitted to a public CKD gate.
            if (typeof body.nonce === 'string' && /^[A-Za-z0-9_-]{43}$/.test(body.nonce)
                && (await txn.get('tx:ckd:' + body.nonce) || await txn.get('ckd-done:' + body.nonce))) {
                throw new Error('invalid_token');
            }
            const existing = await txn.get<IdentityRecord>(key);
            if (existing) {
                if (existing.accountId !== accountId) throw new Error('identity_conflict');
                return existing;
            }
            await this.consumeDaily(txn, 'accounts', 1n, BigInt(config.dailyAccountLimit));
            const created: IdentityRecord = { accountId, ready: false, createdAtMs: this.now() };
            await txn.put(key, created);
            return created;
        });
        if (record.ready) return json({ accountId, ready: true });

        const exists = () => this.near.accountExists(accountId);
        if (!await exists()) {
            const funded = await this.submit(config, `tx:fund:${identity}`, accountId, `fund|${accountId}|${config.accountFundingYocto}`,
                () => [actions.transfer(BigInt(config.accountFundingYocto))], { recovery: 'check', effectDone: exists, retryFailed: true });
            if (!funded.done) return json({ accountId, ready: false }, 202);
        }
        if (body.purpose === 'upload') return json({ accountId, ready: true });
        const registered = async () => (await this.near.view<unknown>(config.usdcContractId, 'storage_balance_of', { account_id: accountId })) !== null;
        if (!await registered()) {
            const bounds = await this.near.view<{ min?: unknown }>(config.usdcContractId, 'storage_balance_bounds', {});
            if (typeof bounds?.min !== 'string' || !/^[1-9][0-9]{0,30}$/.test(bounds.min)
                || BigInt(bounds.min) > BigInt(config.maxStorageDepositYocto)) throw new Error('rpc_unavailable');
            const deposit = BigInt(bounds.min);
            const done = await this.submit(config, `tx:usdc:${identity}`, config.usdcContractId, `usdc|${accountId}|${deposit}`,
                () => [actions.functionCall('storage_deposit', { account_id: accountId, registration_only: true }, STORAGE_DEPOSIT_GAS, deposit)],
                { recovery: 'check', effectDone: registered, retryFailed: true });
            if (!done.done) return json({ accountId, ready: false }, 202);
        }
        await this.state.storage.put(key, { ...record, ready: true });
        return json({ accountId, ready: true });
    }

    // Managed card tickets only. Derive a stable input to the browser's ticket KDF.
    // No subject, provider token, verifier or key is written to durable storage.
    private async privateLogin(config: RelayerConfig, body: Record<string, unknown>): Promise<Response> {
        const secret = this.env.PRIVATE_TICKET_KEY_V1;
        if (this.env.PRIVATE_LOGIN_ENABLED !== 'true' || !config.mutationsEnabled || config.network !== 'testnet'
            || !secret || !/^[a-f0-9]{64}$/.test(secret) || secret === this.env.RELAYER_ADMIN_TOKEN) {
            throw new Error('private_login_unavailable');
        }
        const raw = Uint8Array.from(secret.match(/../g)!, pair => parseInt(pair, 16));
        const fingerprint = await sha256Hex(raw);
        if (fingerprint !== body.fingerprint) throw new Error('private_login_unavailable');
        const identity = requireHex64(body.identityHash);
        const replay = 'session:private:' + requireHex64(body.nonceHash);
        const startedAtMs = Math.min(this.now(), Number(body.issuedAtMs));
        if (!Number.isSafeInteger(startedAtMs) || startedAtMs <= this.now() - 300_000) throw new Error('invalid_token');
        const device = body.device === undefined ? undefined : requireHex64(body.device);
        if (device && !config.devices) throw new Error('devices_disabled');
        const pin = 'private:v1:' + config.marketContractId;
        await this.state.storage.transaction(async txn => {
            const previous = await txn.get<string>(pin);
            if (previous && previous !== fingerprint) throw new Error('private_login_unavailable');
            if (await txn.get(replay)) throw new Error('invalid_token');
            if (!previous) await txn.put(pin, fingerprint);
            await txn.put(replay, { startedAtMs });
        });
        await this.ensureAlarm();
        const session = device ? await this.startDeviceSession(config, identity, device, startedAtMs) : undefined;
        const master = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        raw.fill(0);
        const scope = JSON.stringify(['youtick.private.ticket.v1', config.network, config.marketContractId, identity]);
        const key = new Uint8Array(await crypto.subtle.sign('HMAC', master, new TextEncoder().encode(scope)));
        const ticketKey = Array.from(key, byte => byte.toString(16).padStart(2, '0')).join('');
        key.fill(0);
        return json({ ticket_key: ticketKey, device_session: session });
    }

    /** Submits ckd-gate `request_key` (rule a) and returns the gate's `on_ckd` value. */
    private async requestCkd(config: RelayerConfig, body: Record<string, unknown>): Promise<Response> {
        const identity = requireHex64(body.identityHash);
        const gate = body.gateAccountId;
        const nonce = body.nonce;
        const args = body.args;
        if (typeof gate !== 'string' || !config.ckdGates.includes(gate) || typeof nonce !== 'string'
            || !/^[A-Za-z0-9_-]{43}$/.test(nonce) || !args || typeof args !== 'object') throw new Error('invalid_request');
        // Serialize just this nonce, without holding the signing lock while waiting for MPC.
        if (this.activeCkd.has(nonce)) return json({ pending: true }, 202);
        this.activeCkd.add(nonce);
        try {
            if (body.device !== undefined && !Number.isSafeInteger(body.issuedAtMs)) throw new Error('invalid_request');
            const login = body.device === undefined ? undefined : { device: requireHex64(body.device), issuedAtMs: Number(body.issuedAtMs) };
            return await this.collectCkd(config, identity, gate, nonce, args, login);
        } finally {
            this.activeCkd.delete(nonce);
        }
    }

    private async collectCkd(config: RelayerConfig, identity: string, gate: string, nonce: string, args: object,
        login?: { device: string; issuedAtMs: number }): Promise<Response> {
        const key = `tx:ckd:${nonce}`;
        const startedAtMs = await this.state.storage.transaction(async (txn) => {
            const existing = await txn.get<TxRecord>(key);
            if (existing) {
                if (this.now() - existing.createdAtMs >= CKD_RECORD_TTL_MS) throw new Error('ckd_already_requested');
                return existing.createdAtMs;
            }
            if (await txn.get(`ckd-done:${nonce}`)) throw new Error('ckd_already_requested');
            const day = this.day();
            const identityKey = `count:${day}:ckd:${identity}`;
            const used = BigInt(await txn.get<string>(identityKey) ?? '0');
            if (used >= BigInt(config.identityDailyCkdLimit)) throw new Error('identity_limit_reached');
            await this.consumeDaily(txn, 'ckd', 1n, BigInt(config.dailyCkdLimit));
            await txn.put(identityKey, String(used + 1n));
            return this.now();
        });
        await this.ensureAlarm();
        let result: { done: true; value: string | null } | { done: false };
        try {
            // Bind polls to the original browser without adding its identifier to the chain call.
            const binding = login ? `|${login.device}` : '';
            result = await this.submit(config, key, gate, `ckd|${gate}|${JSON.stringify(args)}${binding}`,
                () => [actions.functionCall('request_key', args as Record<string, unknown>, CKD_GAS, 0n)], { recovery: 'poll' });
        } catch (error) {
            if (error instanceof Error && error.message === 'tx_failed') await this.finishCkd(nonce);
            throw error;
        }
        if (!result.done) return json({ pending: true }, 202);
        await this.finishCkd(nonce);
        let value;
        try {
            value = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(result.value ?? ''), (char) => char.charCodeAt(0))));
        } catch {
            throw new Error('tx_failed');
        }
        if (!login) return json({ result: value });
        if (!config.devices || !value?.response?.big_y || !value?.response?.big_c) throw new Error('tx_failed');
        const session = await this.startDeviceSession(config, identity, login.device, Math.min(startedAtMs, login.issuedAtMs));
        return json({ result: value, device_session: session });
    }

    private async startDeviceSession(config: RelayerConfig, identity: string, device: string, startedAtMs: number) {
        const viewer = await sha256Hex(`viewer|${config.marketContractId}|${identity}`);
        const scope = await sha256Hex(`${viewer}|${device}`);
        // A browser can observe the final removal and sign out before its status check.
        if (await this.reconcileRemoval(config, scope)) throw new Error('device_session_revoked');
        const session = await sha256Hex(crypto.getRandomValues(new Uint8Array(32)));
        const hash = await sha256Hex(session);
        await this.state.storage.transaction(async txn => {
            await txn.put(`session:login:${hash}`, { viewer, scope, startedAtMs });
            await this.deviceSession(txn, hash);
        });
        await this.ensureAlarm();
        return session;
    }

    /** Keep only the replay marker after delivery, rejection or expiry. */
    private async finishCkd(nonce: string, record?: TxRecord): Promise<void> {
        await this.state.storage.transaction(async (txn) => {
            const current = await txn.get<TxRecord>(`tx:ckd:${nonce}`);
            if (!current || (record && current.txHash !== record.txHash)) return;
            await txn.put(`ckd-done:${nonce}`, { atMs: this.now(), txHash: current.txHash });
            await txn.delete(`tx:ckd:${nonce}`);
        });
    }

    /** Rebuilds the one delegate a record (or a request of that kind) stands for. */
    private delegateFor(config: RelayerConfig, kind: RelayKind, record: { accountId: string; userPublicKey: string; fields: RelayFields }) {
        const base = { senderId: record.accountId, publicKey: record.userPublicKey };
        if (kind === 'upload') return uploadDelegate({ ...base, usdcContractId: config.usdcContractId, fields: record.fields as UploadFields });
        if (kind === 'upload_key') return uploadKeyDelegate({ ...base, marketContractId: config.marketContractId, fields: record.fields as UploadKeyFields });
        return purchaseDelegate({ ...base, usdcContractId: config.usdcContractId, fields: record.fields as PurchaseFields });
    }

    /** When the chain would refund or reject the relay even with a valid signature. */
    private static expiresAtMs(kind: RelayKind, fields: RelayFields): number {
        if (kind === 'upload') return uploadExpiresAtMs((fields as UploadFields).args.msg);
        if (kind === 'upload_key') return Number((fields as UploadKeyFields).args.expires_at_ms);
        return purchaseExpiresAtMs((fields as PurchaseFields).args.msg);
    }

    private static reply(kind: RelayKind, id: string, state: string, txHash: string | null, status = 200): Response {
        return json(kind === 'purchase' ? { purchaseId: id, state, txHash } : { uploadId: id, state, txHash }, status);
    }

    /**
     * A NEAR Auth relay: fast-auth `sign` turns the user's approval token into an MPC signature
     * over the delegate the user approved; the relayer then submits it as a signed delegate. The
     * delegate's own nonce means it can execute at most once, whatever the relayer retries.
     * The record is written with the limit charge, so one relay is charged once.
     */
    private async relayDelegate(config: RelayerConfig, body: Record<string, unknown>, kind: RelayKind): Promise<Response> {
        const identity = requireHex64(body.identityHash);
        const accountId = requireHex64(body.accountId);
        const userPublicKey = body.userPublicKey;
        const token = body.accessToken;
        if (typeof userPublicKey !== 'string' || typeof token !== 'string' || !body.fields || typeof body.bytes !== 'string') {
            throw new Error('invalid_request');
        }
        const fields: RelayFields = kind === 'upload' ? strip(parseUploadFields(body.fields, config.marketContractId))
            : kind === 'upload_key' ? parseUploadKeyFields(body.fields)
                : strip(parsePurchaseFields(body.fields, config.marketContractId));
        const { bytes } = this.delegateFor(config, kind, { accountId, userPublicKey, fields });
        if (!sameBytes(bytes, Uint8Array.from(atob(body.bytes), (char) => char.charCodeAt(0)))) throw new Error('invalid_request');
        const id = await sha256Hex(bytes);
        const counter = kind === 'purchase' ? 'purchase' : 'upload';
        const dailyLimit = kind === 'purchase' ? config.dailyPurchaseLimit : config.dailyUploadLimit;
        const identityLimit = kind === 'purchase' ? config.identityDailyPurchaseLimit : config.identityDailyUploadLimit;
        await this.state.storage.transaction(async (txn) => {
            const existing = await txn.get<PurchaseRecord>(`purchase:${id}`);
            if (existing?.state === 'signing' && !await txn.get(`tx:sign:${id}`)) {
                // Nothing was sent with the earlier token (e.g. mutations were disabled): use the newer one.
                await txn.put(`purchase:${id}`, { ...existing, token, updatedAtMs: this.now() });
                return;
            }
            if (existing && !(existing.state === 'failed' && existing.retryable)) return;
            const identityKey = `count:${this.day()}:${counter}:${identity}`;
            const used = BigInt(await txn.get<string>(identityKey) ?? '0');
            if (used >= BigInt(identityLimit)) throw new Error('identity_limit_reached');
            await this.consumeDaily(txn, `${counter}s`, 1n, BigInt(dailyLimit));
            await txn.put(identityKey, String(used + 1n));
            const record: PurchaseRecord = {
                state: 'signing', kind, identityHash: identity, accountId, userPublicKey, fields, token,
                createdAtMs: this.now(), updatedAtMs: this.now(),
            };
            await txn.put(`purchase:${id}`, record);
        });
        await this.ensureAlarm();
        return this.advancePurchase(config, id, kind);
    }

    /**
     * Moves a purchase on from its stored record, so the status route and the alarm need no token:
     * sign, verify and keep the MPC signature, relay, record the relay. Each step is idempotent.
     */
    private async advancePurchase(config: RelayerConfig, id: string, expect?: RelayKind): Promise<Response> {
        let record = await this.state.storage.get<PurchaseRecord>(`purchase:${id}`);
        const kind: RelayKind = record?.kind ?? 'purchase';
        // The upload status route reads upload and upload-key records; the purchase route only purchases.
        const family = (value: RelayKind) => (value === 'purchase' ? 'purchase' : 'upload');
        if (!record || (expect && family(expect) !== family(kind))) throw new Error(expect === 'purchase' || !expect ? 'purchase_not_found' : 'upload_not_found');
        if (record.state === 'failed') throw new Error(record.error ?? 'relay_failed');
        if (record.state === 'submitted') return RelayerControl.reply(kind, id, 'submitted', record.txHash ?? null);
        const { delegateAction, bytes } = this.delegateFor(config, kind, record);

        if (record.state === 'signing') {
            const token = record.token ?? '';
            let sign: { done: true; value: string | null } | { done: false };
            try {
                sign = await this.submit(config, `tx:sign:${id}`, config.provider.fastAuthContractId, `sign|${id}`,
                    () => [actions.functionCall('sign', {
                        guard_id: `jwt#${config.provider.issuer}`, verify_payload: token, sign_payload: Array.from(bytes), algorithm: 'eddsa',
                    }, FAST_AUTH_SIGN_GAS, ONE_YOCTO)], { recovery: 'resign' });
            } catch (error) {
                if (error instanceof Error && error.message === 'tx_failed') return this.failPurchase(id, 'approval_rejected', true);
                throw error;
            }
            if (!sign.done) return RelayerControl.reply(kind, id, 'signing', null, 202);
            let signature: Uint8Array;
            try {
                // A guard that rejects the token still lets `sign` succeed, with no signature in the value.
                signature = await this.verifiedMpcSignature(sign.value, bytes, record.userPublicKey);
            } catch {
                return this.failPurchase(id, 'approval_rejected', true);
            }
            // The signature is public once relayed; the token and the token-bearing sign record are not kept.
            record = await this.state.storage.transaction(async (txn) => {
                const current = await txn.get<PurchaseRecord>(`purchase:${id}`);
                if (!current || current.state !== 'signing') return current;
                const { token: _drop, ...rest } = current;
                const next: PurchaseRecord = { ...rest, state: 'relaying', signature: bytesToBase64(signature), updatedAtMs: this.now() };
                await txn.put(`purchase:${id}`, next);
                await txn.delete(`tx:sign:${id}`);
                return next;
            });
            if (!record) throw new Error(kind === 'purchase' ? 'purchase_not_found' : 'upload_not_found');
            if (record.state !== 'relaying') return this.advancePurchase(config, id, expect);
        }

        const signature = Uint8Array.from(atob(record.signature ?? ''), (char) => char.charCodeAt(0));
        // A relay first sent after a signature expired would only be refunded.
        if (!await this.state.storage.get(`tx:relay:${id}`)
            && RelayerControl.expiresAtMs(kind, record.fields) <= this.now() + RELAY_EXPIRY_MARGIN_MS) {
            return this.failPurchase(id, 'signature_expired', false);
        }
        let done: { done: boolean };
        try {
            done = await this.submit(config, `tx:relay:${id}`, record.accountId, `relay|${id}`,
                () => [actions.signedDelegate({ delegateAction, signature: new Signature({ keyType: 0, data: signature }) })],
                { recovery: 'resign' });
        } catch (error) {
            // A final failure of the relay transaction itself: the delegate expired or its nonce was used.
            if (error instanceof Error && error.message === 'tx_failed') return this.failPurchase(id, 'relay_failed', false);
            throw error;
        }
        const relay = await this.state.storage.get<TxRecord>(`tx:relay:${id}`);
        if (!done.done) return RelayerControl.reply(kind, id, 'relaying', relay?.txHash ?? null, 202);
        await this.state.storage.transaction(async (txn) => {
            const current = await txn.get<PurchaseRecord>(`purchase:${id}`);
            if (current?.state !== 'relaying') return;
            await txn.put(`purchase:${id}`, { ...current, state: 'submitted', txHash: relay?.txHash ?? null, updatedAtMs: this.now() });
        });
        // The relay landed; whether the Market accepted or refunded is read by the client (`get_ticket`, `get_media_job`).
        return RelayerControl.reply(kind, id, 'submitted', relay?.txHash ?? null);
    }

    /** Ends a purchase that is not done yet, keeping neither its token nor its sign record. */
    private async failPurchase(id: string, error: string, retryable: boolean): Promise<Response> {
        await this.state.storage.transaction(async (txn) => {
            const current = await txn.get<PurchaseRecord>(`purchase:${id}`);
            if (!current || current.state === 'submitted' || current.state === 'failed') return;
            const { token: _drop, ...rest } = current;
            const sign = await txn.get<TxRecord>(`tx:sign:${id}`);
            await txn.put(`purchase:${id}`, {
                ...rest, state: 'failed', error, retryable, updatedAtMs: this.now(), ...(sign ? { signTxHash: sign.txHash } : {}),
            });
            await txn.delete(`tx:sign:${id}`);
        });
        const current = await this.state.storage.get<PurchaseRecord>(`purchase:${id}`);
        // Another request may have finished it meanwhile.
        if (current?.state === 'submitted') return RelayerControl.reply(current.kind ?? 'purchase', id, 'submitted', current.txHash ?? null);
        throw new Error(current?.error ?? error);
    }

    private async verifiedMpcSignature(value: string | null, bytes: Uint8Array, userPublicKey: string): Promise<Uint8Array> {
        let signature: Uint8Array;
        try {
            const reply = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(value ?? ''), (char) => char.charCodeAt(0)))) as { signature?: unknown };
            if (!Array.isArray(reply.signature) || reply.signature.length !== 64) throw new Error('shape');
            signature = Uint8Array.from(reply.signature as number[]);
        } catch {
            throw new Error('mpc_signature_invalid');
        }
        const raw = baseDecode(userPublicKey.slice('ed25519:'.length));
        const key = await crypto.subtle.importKey('raw', raw as BufferSource, 'Ed25519', false, ['verify']);
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
        if (!await crypto.subtle.verify('Ed25519', key, signature as BufferSource, digest)) throw new Error('mpc_signature_invalid');
        return signature;
    }

    // --- Device links ------------------------------------------------------------------------

    private async deviceSession(storage: Pick<DurableObjectTransaction, 'get'>, hash: unknown,
        removing?: { target: string; linkedAtMs: unknown }) {
        const session = await storage.get<DeviceSession>(`session:login:${requireHex64(hash)}`);
        if (!session || this.now() - session.startedAtMs >= DEVICE_SESSION_TTL_MS) throw new Error('device_session_revoked');
        const cutoff = await storage.get<Removal>(`session:revoked:${session.scope}`);
        if (cutoff && session.startedAtMs <= cutoff.startedAtMs) {
            // Only the initiating tab can finish removing its own pre-existing links.
            if (!removing || hash !== cutoff.selfHash || this.now() - cutoff.startedAtMs >= SIGN_TIMEOUT_MS
                || typeof removing.linkedAtMs !== 'number' || removing.linkedAtMs >= cutoff.startedAtMs
                || await sha256Hex(`${session.viewer}|${removing.target}`) !== session.scope) throw new Error('device_session_revoked');
        }
        return session;
    }

    private async removalConfirmed(config: RelayerConfig, record: DeviceRecord) {
        const ticket = await retryFinalRead(() => this.near.view<{ ticket_id: string; device_epoch: number } | null>(
            config.marketContractId, 'get_ticket', { ticket_id: record.ticketId },
        ));
        return ticket?.ticket_id === record.ticketId && Number.isSafeInteger(ticket.device_epoch)
            && ticket.device_epoch > Number(record.args.device_epoch)
            && !ticketDevices(ticket).some(device => device.session_public_key === record.args.session_public_key);
    }

    // A tab may close before polling. Read the original removal's final effect without sending it again.
    private async reconcileRemoval(config: RelayerConfig, scope: string) {
        const id = await this.state.storage.get<string>('removing:' + scope);
        if (!id) return false;
        const record = await this.state.storage.get<DeviceRecord>('device:' + id);
        if (record?.state !== 'submitting' || record.revokeScope !== scope) return false;
        const tx = await this.state.storage.get<TxRecord>('tx:device:' + id);
        if (!tx || !await this.removalConfirmed(config, record)) return false;
        await this.confirmDeviceState(id, 'removed', tx.txHash);
        return true;
    }

    /**
     * Records a device link the front Worker pre-checked and charges the daily and per-ticket
     * limits in the same storage transaction, so a repeated or concurrent request of the same link
     * is charged once and submits one transaction.
     */
    private async linkDevice(config: RelayerConfig, body: Record<string, unknown>, revoke: boolean): Promise<Response> {
        const limits = config.devices;
        if (!limits) throw new Error('devices_disabled');
        const args = parseDeviceArgs(body.args, revoke);
        const { evicts, renewal } = body;
        // `evicts` comes from the chain, where a key added outside the web app may be shorter than the Bridge plays.
        if ((evicts !== null && (typeof evicts !== 'string' || !isCanonicalEd25519(evicts))) || typeof renewal !== 'boolean') {
            throw new Error('invalid_request');
        }
        const id = await deviceRequestId(args);
        const target = await sha256Hex(args.session_public_key);
        const loginHash = requireHex64(body.sessionHash);
        if (!revoke) {
            const session = await this.deviceSession(this.state.storage, loginHash);
            await this.reconcileRemoval(config, session.scope);
        }
        const already = await this.state.storage.transaction(async (txn) => {
            const session = await this.deviceSession(txn, loginHash, revoke ? { target, linkedAtMs: body.linkedAtMs } : undefined);
            const scope = await sha256Hex(`${session.viewer}|${target}`);
            // A final ticket read can already show the new epoch while the outbox is still polling.
            const pendingKeys = await pendingRemovalKeys(scope, args);
            for (const key of pendingKeys) {
                const pending = await txn.get<string>(key);
                if (pending && pending !== id) throw new Error('device_epoch_stale');
            }
            if (!revoke) {
                const cutoff = await txn.get<Removal>(await ticketSessionKey(args));
                if (session.scope !== scope || (cutoff && session.startedAtMs <= cutoff.startedAtMs)) throw new Error('device_session_revoked');
            }
            if (body.listed || body.removed) return body.removed ? 'removed' : 'listed';
            if (!config.mutationsEnabled) throw new Error('mutations_disabled');
            if (await txn.get(`device:${id}`)) return;
            const ticketKey = `count:${this.day()}:device:${args.ticket_id}`;
            const used = BigInt(await txn.get<string>(ticketKey) ?? '0');
            if (used >= BigInt(limits.ticketDailyLimit)) throw new Error('ticket_limit_reached');
            // Renewals keep tickets playing, so new links cannot use up their room. They limit themselves:
            // a renewed device is answered "listed" for the next 23 days, so at most 3 per ticket in that time.
            if (!renewal) await this.consumeDaily(txn, 'devices', 1n, BigInt(limits.dailyLimit));
            await txn.put(ticketKey, String(used + 1n));
            const record: DeviceRecord = {
                state: 'submitting', ticketId: args.ticket_id, args, evicts, renewal, txHash: null, createdAtMs: this.now(), updatedAtMs: this.now(),
                ...(revoke ? { revokeScope: scope, selfHash: scope === session.scope ? loginHash : undefined } : { loginHash }),
            };
            if (revoke) for (const key of pendingKeys) await txn.put(key, id);
            await txn.put(`device:${id}`, record);
        });
        if (already) return json({ deviceRequestId: id, state: already, txHash: null });
        await this.ensureAlarm();
        return this.advanceDevice(config, id);
    }

    /**
     * Submits a device action through the outbox. A missing removal is never signed again.
     * Its effect requires both a newer epoch and the absence of the selected device.
     */
    private async advanceDevice(config: RelayerConfig, id: string): Promise<Response> {
        // No `config.devices` check: a link already recorded still settles after the limits are removed.
        const record = await this.state.storage.get<DeviceRecord>(`device:${id}`);
        if (!record) throw new Error('device_request_not_found');
        if (record.state === 'failed') throw new Error(record.error ?? 'device_add_failed');
        if (record.state === 'submitted' || record.state === 'listed' || record.state === 'removed') return RelayerControl.deviceReply(id, record);
        try {
            return await this.submitDevice(config, id, record);
        } catch (error) {
            if (!(error instanceof Error) || error.message !== 'rpc_unavailable') throw error;
            // The client can still poll the original operation on a temporary read failure.
            const tx = await this.state.storage.get<TxRecord>(`tx:device:${id}`);
            return json({ deviceRequestId: id, state: 'pending', txHash: tx?.txHash ?? null }, 202);
        }
    }

    private async submitDevice(config: RelayerConfig, id: string, record: DeviceRecord) {
        const txKey = `tx:device:${id}`;
        // A send after the signature expired would only fail on chain: never the first, never a new signature.
        const signable = () => Number(record.args.expires_at_ms) > this.now() + RELAY_EXPIRY_MARGIN_MS;
        const previous = await this.state.storage.get<TxRecord>(txKey);
        if (!previous && !signable()) return this.failDevice(id, 'signature_expired');
        const revoke = record.args.certificate_sha256 === undefined;
        if (revoke && previous?.state === 'BROADCAST' && await this.removalConfirmed(config, record)) {
            return this.confirmDeviceState(id, 'removed', previous.txHash);
        }
        const effectDone = async () => {
            if (revoke) return this.removalConfirmed(config, record);
            const ticket = await this.near.view<{ ticket_id: string; device_epoch: number } | null>(config.marketContractId, 'get_ticket', { ticket_id: record.ticketId });
            return ticket !== null && ticketDevices(ticket).some((device) => device.session_public_key === record.args.session_public_key
                && Number(device.authorized_at_ms) >= record.createdAtMs - DEVICE_EFFECT_SLACK_MS);
        };
        let done: { done: boolean };
        const authorizeSend = revoke ? undefined : async () => {
            if (!record.loginHash) throw new Error('device_session_revoked');
            const session = await this.deviceSession(this.state.storage, record.loginHash);
            if (await this.state.storage.get(`removing:${session.scope}`)) throw new Error('device_epoch_stale');
        };
        try {
            done = await this.submit(config, txKey, config.marketContractId, `device|${id}|${JSON.stringify(record.args)}`,
                () => [deviceAction(record.args)], { recovery: 'check', effectDone, authorizeSend, removalExpiresAtMs: revoke ? Number(record.args.expires_at_ms) : undefined,
                    canResign: () => !revoke && signable() });
        } catch (error) {
            if (error instanceof Error && error.message === 'device_session_revoked') return this.failDevice(id, error.message);
            if (!(error instanceof Error) || error.message !== 'tx_failed') throw error;
            // The chain gives no reason; the pre-check, run again, usually names it (a moved epoch, a refund).
            if (revoke && await effectDone()) return this.confirmDeviceState(id, 'removed');
            const reason = await this.deviceFailure(config, record);
            return reason === 'listed' ? this.confirmDeviceState(id, 'listed') : this.failDevice(id, reason);
        }
        const tx = await this.state.storage.get<TxRecord>(txKey);
        if (revoke ? await effectDone() : done.done) {
            return this.confirmDeviceState(id, done.done ? 'submitted' : 'removed', tx?.txHash ?? null);
        }
        return json({ deviceRequestId: id, state: 'pending', txHash: tx?.txHash ?? null }, 202);
    }

    private static deviceReply(id: string, record: DeviceRecord): Response {
        return json({
            deviceRequestId: id, state: record.state, txHash: record.txHash,
            ...(record.evicts ? { evicts_session_public_key: record.evicts } : {}),
        });
    }

    /** The pre-check's reason for a failed transaction; `listed` when the device got linked by another request. */
    private async deviceFailure(config: RelayerConfig, record: DeviceRecord): Promise<string> {
        try {
            const check = await checkDeviceArgs(this.near, { marketContractId: config.marketContractId, args: record.args, nowMs: this.now() });
            if (check.listed) return 'listed';
        } catch (error) {
            if (error instanceof Error && DEVICE_FAILURES.has(error.message)) return error.message;
        }
        return record.args.certificate_sha256 === undefined ? 'device_revoke_failed' : 'device_add_failed';
    }

    private async confirmDeviceState(id: string, state: 'listed' | 'removed' | 'submitted', txHash: string | null = null): Promise<Response> {
        const current = await this.state.storage.transaction(async (txn) => {
            const record = await txn.get<DeviceRecord>(`device:${id}`);
            if (!record || record.state !== 'submitting') return record;
            const listed: DeviceRecord = { ...record, state, txHash, evicts: state === 'submitted' ? record.evicts : null, updatedAtMs: this.now() };
            delete listed.loginHash;
            delete listed.selfHash;
            delete listed.revokeScope;
            if (record.revokeScope) {
                const pending = await pendingRemovalKeys(record.revokeScope, record.args);
                for (const marker of pending) {
                    if (await txn.get(marker) !== id) throw new Error('device_epoch_stale');
                }
                const key = `session:revoked:${record.revokeScope}`;
                const previous = await txn.get<Removal>(key);
                const startedAtMs = record.selfHash && previous?.selfHash === record.selfHash ? previous.startedAtMs : listed.updatedAtMs;
                await txn.put(key, { startedAtMs, selfHash: record.selfHash });
                await txn.put(await ticketSessionKey(record.args), { startedAtMs });
                await txn.delete(pending);
            }
            await txn.put(`device:${id}`, listed);
            return listed;
        });
        if (!current) throw new Error('device_request_not_found');
        if (current.state === 'failed') throw new Error(current.error ?? 'device_add_failed');
        return RelayerControl.deviceReply(id, current);
    }

    private async failDevice(id: string, error: string): Promise<Response> {
        const current = await this.state.storage.transaction(async (txn) => {
            const record = await txn.get<DeviceRecord>(`device:${id}`);
            if (!record || record.state !== 'submitting') return record;
            const failed: DeviceRecord = { ...record, state: 'failed', error, updatedAtMs: this.now() };
            delete failed.loginHash;
            delete failed.selfHash;
            delete failed.revokeScope;
            if (record.revokeScope) {
                for (const marker of await pendingRemovalKeys(record.revokeScope, record.args)) {
                    if (await txn.get(marker) === id) await txn.delete(marker);
                }
            }
            await txn.put(`device:${id}`, failed);
            return failed;
        });
        // Another request may have finished it meanwhile.
        if (current?.state === 'submitted' || current?.state === 'listed' || current?.state === 'removed') return RelayerControl.deviceReply(id, current);
        throw new Error(current?.error ?? error);
    }

    private async createInvite(config: RelayerConfig, body: Record<string, unknown>): Promise<Response> {
        const codeHash = requireHex64(body.codeHash);
        const amount = body.amountMicro;
        if (typeof amount !== 'string' || !config.inviteAmountsMicro.includes(amount)) throw new Error('invalid_request');
        const record: InviteRecord = {
            amountMicro: amount, createdAtMs: this.now(), expiresAtMs: this.now() + config.inviteTtlMs, state: 'open',
        };
        await this.state.storage.transaction(async (txn) => {
            if (await txn.get(`invite:${codeHash}`)) throw new Error('invalid_request');
            await txn.put(`invite:${codeHash}`, record);
        });
        return json({ amountMicro: amount, expiresAtMs: record.expiresAtMs }, 201);
    }

    /** One code per identity, one identity per code; pays the credit in USDC from the relayer. */
    private async redeemInvite(config: RelayerConfig, body: Record<string, unknown>): Promise<Response> {
        const codeHash = requireHex64(body.codeHash);
        const identity = requireHex64(body.identityHash);
        const accountId = requireHex64(body.accountId);
        const invite = await this.state.storage.transaction(async (txn) => {
            const account = await txn.get<IdentityRecord>(`identity:${identity}`);
            if (!account?.ready || account.accountId !== accountId) throw new Error('account_required');
            const current = await txn.get<InviteRecord>(`invite:${codeHash}`);
            if (!current) throw new Error('invite_unavailable');
            if (current.state !== 'open') {
                if (current.identityHash === identity) return current;
                throw new Error('invite_unavailable');
            }
            if (current.expiresAtMs <= this.now()) throw new Error('invite_unavailable');
            if (await txn.get(`invite-identity:${identity}`)) throw new Error('invite_already_used');
            await this.consumeDaily(txn, 'invite_usdc_micro', BigInt(current.amountMicro), BigInt(config.dailyInviteUsdcMicroLimit));
            const reserved: InviteRecord = { ...current, state: 'reserved', identityHash: identity, accountId };
            await txn.put(`invite:${codeHash}`, reserved);
            await txn.put(`invite-identity:${identity}`, codeHash);
            return reserved;
        });
        if (invite.state === 'paid') return json({ accountId, amountMicro: invite.amountMicro, paid: true });

        const txKey = `tx:invite:${codeHash}`;
        let result: { done: boolean };
        try {
            // `manual`: a USDC transfer is never signed a second time without a human checking the chain.
            result = await this.submit(config, txKey, config.usdcContractId, `invite|${codeHash}|${accountId}|${invite.amountMicro}`,
                () => [actions.functionCall('ft_transfer', { receiver_id: accountId, amount: invite.amountMicro, memo: 'youtick invite credit' },
                    FT_TRANSFER_GAS, ONE_YOCTO)], { recovery: 'manual' });
        } catch (error) {
            if (error instanceof Error && error.message === 'tx_failed') await this.releaseFailedInvite(codeHash, identity, invite, txKey);
            throw error;
        }
        if (!result.done) return json({ accountId, amountMicro: invite.amountMicro, paid: false }, 202);
        await this.state.storage.transaction(async (txn) => {
            await txn.put(`invite:${codeHash}`, { ...invite, state: 'paid' });
            await txn.put(`invited-account:${accountId}`, { codeHash, paidAtMs: this.now() });
        });
        return json({ accountId, amountMicro: invite.amountMicro, paid: true });
    }

    /** Only a final on-chain failure of this exact transaction gives the code back. */
    private async releaseFailedInvite(codeHash: string, identity: string, invite: InviteRecord, txKey: string): Promise<void> {
        await this.withLock(() => this.state.storage.transaction(async (txn) => {
            const tx = await txn.get<TxRecord>(txKey);
            const current = await txn.get<InviteRecord>(`invite:${codeHash}`);
            if (tx?.state !== 'FAILED' || current?.state !== 'reserved' || current.identityHash !== identity) return;
            await txn.put(`invite:${codeHash}`, { ...invite, state: 'open', identityHash: undefined, accountId: undefined });
            await txn.delete(`invite-identity:${identity}`);
            await txn.delete(txKey);
        }));
    }

    private async inviteStatus(body: Record<string, unknown>): Promise<Response> {
        const accountId = requireHex64(body.accountId);
        return json({ accountId, invited: Boolean(await this.state.storage.get(`invited-account:${accountId}`)) });
    }

    // --- Spending limits --------------------------------------------------------------------

    private day(): string {
        return new Date(this.now()).toISOString().slice(0, 10);
    }

    private async consumeDaily(
        txn: Pick<DurableObjectTransaction, 'get' | 'put'>, counter: string, amount: bigint, limit: bigint,
    ): Promise<void> {
        const key = `count:${this.day()}:${counter}`;
        const used = BigInt(await txn.get<string>(key) ?? '0');
        if (used + amount > limit) throw new Error('daily_limit_reached');
        await txn.put(key, String(used + amount));
    }

    // --- Transaction outbox -----------------------------------------------------------------

    /**
     * Idempotent send keyed by `key`. Nonce reservation, signing and broadcast run under one lock
     * and the signed transaction is stored before it is sent. Afterwards the record changes only on
     * evidence: a final status, a send rejected for an expired block hash, or (per policy) a
     * transaction the chain does not know whose nonce has passed and whose effect is missing.
     */
    private async submit(
        config: RelayerConfig, key: string, receiverId: string, payload: string, build: () => Action[], policy: SubmitPolicy,
    ): Promise<{ done: true; value: string | null } | { done: false }> {
        const payloadSha256 = await sha256Hex(`${receiverId}|${payload}`);
        let record = await this.withLock(async () => {
            const existing = await this.state.storage.get<TxRecord>(key);
            if (existing) {
                if (existing.payloadSha256 !== payloadSha256) throw new Error('payload_conflict');
                if (existing.state !== 'FAILED' || !policy.retryFailed) return existing;
            }
            if (!config.mutationsEnabled) throw new Error('mutations_disabled');
            await policy.authorizeSend?.();
            return this.signAndBroadcast(config, key, receiverId, payloadSha256, build);
        });

        for (let attempt = 0; ; attempt += 1) {
            if (record.state === 'SUCCESS') return { done: true, value: record.value ?? null };
            if (record.state === 'FAILED') throw new Error('tx_failed');
            if (record.state === 'STUCK') throw new Error('tx_needs_review');
            const outcome = await this.near.txStatus(record.txHash, config.accountId);
            record = await this.withLock(() => this.reconcile(config, key, record, outcome, build, policy));
            if (record.state !== 'BROADCAST') continue;
            if (policy.recovery === 'poll' || policy.removalExpiresAtMs !== undefined || attempt >= POLL_DELAYS_MS.length) return { done: false };
            await this.sleep(POLL_DELAYS_MS[attempt]);
        }
    }

    private async reconcile(
        config: RelayerConfig, key: string, record: TxRecord, outcome: TxOutcome, build: () => Action[], policy: SubmitPolicy,
    ): Promise<TxRecord> {
        const current = await this.state.storage.get<TxRecord>(key);
        if (!current || current.txHash !== record.txHash || current.state !== 'BROADCAST') return current ?? record;
        if (outcome.kind === 'success' || outcome.kind === 'failed') return this.settle(key, current, outcome);
        if (policy.recovery === 'poll' || this.now() - current.broadcastAtMs < RESEND_AFTER_MS) return current;

        const accessKey = await this.near.accessKey(config.accountId, config.publicKey);
        if (accessKey.nonce < BigInt(current.nonce)) {
            // Our nonce is unused at final state, so this transaction has not landed yet.
            if (policy.removalExpiresAtMs !== undefined) {
                // Keep an unknown result pending. A missing, long-expired request with an unused nonce
                // and no final effect can release its lock without signing or sending anything.
                if (outcome.kind === 'not_found' && this.now() > policy.removalExpiresAtMs + LANDING_WINDOW_MS
                    && policy.effectDone && !await policy.effectDone()) return this.settle(key, current, { kind: 'failed' });
                return current;
            }
            if (!current.signedTxBase64) return current;
            try {
                await policy.authorizeSend?.();
            } catch (error) {
                // Keep polling an uncertain broadcast without sending the bytes again.
                if (error instanceof Error && error.message === 'device_session_revoked') return current;
                throw error;
            }
            const resent = await this.near.sendTx(current.signedTxBase64);
            if (resent.kind === 'success' || resent.kind === 'failed') return this.settle(key, current, resent);
            // An expired block hash means it can never land: safe to sign again for every policy.
            if (resent.kind === 'expired') return this.resign(config, key, current, build, policy);
            return current;
        }
        // The nonce has passed. Only "not found" after the landing window counts as not landed.
        if (outcome.kind !== 'not_found' || this.now() - current.broadcastAtMs < LANDING_WINDOW_MS) return current;
        if (policy.recovery === 'resign') return this.resign(config, key, current, build, policy);
        if (policy.recovery === 'check' && policy.effectDone) {
            if (await policy.effectDone()) return this.settle(key, current, { kind: 'success', value: null });
            return this.resign(config, key, current, build, policy);
        }
        console.warn(JSON.stringify({ event: 'relayer_tx_needs_review', kind: key.split(':')[1], txHash: current.txHash }));
        const stuck: TxRecord = { ...current, state: 'STUCK' };
        await this.state.storage.put(key, stuck);
        return stuck;
    }

    private async settle(key: string, current: TxRecord, outcome: { kind: 'success'; value: string | null } | { kind: 'failed' }): Promise<TxRecord> {
        const next: TxRecord = outcome.kind === 'success' ? { ...current, state: 'SUCCESS', value: outcome.value } : { ...current, state: 'FAILED' };
        // A receipt id is not the encrypted gate result. Only the waiting request may consume it.
        if (key.startsWith('tx:ckd:')) return outcome.kind === 'success' && !outcome.value ? current : next;
        await this.state.storage.put(key, next);
        return next;
    }

    private async resign(config: RelayerConfig, key: string, current: TxRecord, build: () => Action[], policy: SubmitPolicy): Promise<TxRecord> {
        // The earlier transaction did not land and a new one could only fail: nothing happened on chain.
        if (policy.canResign && !policy.canResign()) return this.settle(key, current, { kind: 'failed' });
        if (!config.mutationsEnabled) throw new Error('mutations_disabled');
        await policy.authorizeSend?.();
        console.warn(JSON.stringify({ event: 'relayer_tx_resigned', kind: key.split(':')[1], previous: current.txHash }));
        return this.signAndBroadcast(config, key, current.receiverId, current.payloadSha256, build);
    }

    private async signAndBroadcast(
        config: RelayerConfig, key: string, receiverId: string, payloadSha256: string, build: () => Action[],
    ): Promise<TxRecord> {
        const signer = KeyPairSigner.fromSecretKey(config.privateKey as `ed25519:${string}`);
        const publicKey = await signer.getPublicKey();
        if (publicKey.toString() !== config.publicKey) throw new Error('relayer_key_invalid');
        for (let attempt = 0; ; attempt += 1) {
            const accessKey = await this.near.accessKey(config.accountId, config.publicKey);
            if (!accessKey.fullAccess) throw new Error('relayer_key_invalid');
            const last = BigInt(await this.state.storage.get<string>('relayer:last-nonce') ?? '0');
            const nonce = (last > accessKey.nonce ? last : accessKey.nonce) + 1n;
            await this.state.storage.put('relayer:last-nonce', String(nonce));
            const transaction = createTransaction(config.accountId, publicKey, receiverId, nonce, build(), baseDecode(accessKey.blockHash));
            const signed = await signer.signTransaction(transaction);
            const signedTxBase64 = bytesToBase64(signed.signedTransaction.encode());
            let record: TxRecord = {
                state: 'BROADCAST', payloadSha256, receiverId, nonce: String(nonce), blockHash: accessKey.blockHash,
                ...(key.startsWith('tx:ckd:') ? {} : { signedTxBase64 }), txHash: baseEncode(signed.txHash),
                createdAtMs: this.now(), broadcastAtMs: this.now(),
            };
            // CKD retains the hash for polling, never the signed bytes containing the identity token.
            await this.state.storage.put(key, record);
            const outcome = await this.near.sendTx(signedTxBase64);
            // A brand-new transaction rejected for its nonce or block hash was never accepted: sign once more.
            if ((outcome.kind === 'invalid_nonce' || outcome.kind === 'expired') && attempt === 0) continue;
            if (outcome.kind === 'success' || outcome.kind === 'failed') record = await this.settle(key, record, outcome);
            return record;
        }
    }

    private withLock<T>(task: () => Promise<T>): Promise<T> {
        const run = this.lock.then(task, task);
        this.lock = run.catch(() => undefined);
        return run;
    }
}

/** Never accept a caller-provided method name or deposit. */
function deviceAction(args: DeviceArgs): Action {
    return actions.functionCall(args.certificate_sha256 === undefined ? 'revoke_device' : 'add_device', { ...args }, DEVICE_GAS, 0n);
}

/** Drops the parse helpers' extra lookup fields so the stored record holds the relayed fields only. */
function strip<T extends { args: unknown; nonce: string; max_block_height: string }>(fields: T): { args: T['args']; nonce: string; max_block_height: string } {
    return { args: fields.args, nonce: fields.nonce, max_block_height: fields.max_block_height };
}

function requireHex64(value: unknown): string {
    if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error('invalid_request');
    return value;
}
