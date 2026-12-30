import { STREAM_PROFILE } from '../../../protocol/paid-media-v1/stream';
import { KeyPair, SignedTransaction, baseEncode, encodeDelegateAction } from 'near-api-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleRecovery, type RecoveryEnv } from './managed-recovery';
import { RelayerControl } from './control';
import type { Env } from './env';
import { handle, ScreeningDetails } from './index';
import { privateNonce } from '../../../protocol/youtick-market-v2/private-login';
import { screeningNonce } from '../../../protocol/youtick-market-v2/screening';
import { ckdGateNonce, identityHash, type VerifiedIdentity } from './jwt';
import { createNearClient, type NearClient, type TxOutcome } from './near';
import vectors from '../../../protocol/youtick-market-v2/golden-vectors.json';

const ORIGIN = 'https://preview.youtick.net';
const RELAYER = 'relayer.youtick.testnet';
const USDC = 'usdc.fakes.testnet';
const GATE = 'ckd-gate.youtick.testnet';
const ISSUER = 'https://login.testnet.fast-auth.com/';
const ADMIN = 'a'.repeat(40);
const BLOCK_HASH = '11111111111111111111111111111111';
const PK1 = `bls12381g1:${'2'.repeat(66)}`;
const PK2 = `bls12381g2:${'3'.repeat(132)}`;
const DAY = 86_400_000;
const MARKET = 'v2-market.youtick.testnet';
/** Market V2's VAT signer for key version 1. */
const VAT_KEY = KeyPair.fromRandom('ed25519');
/** Buyers with a real key, so the fake fast-auth `sign` can produce a verifiable MPC signature. */
const buyers = new Map<string, KeyPair>();
const buyer = (sub: string) => { if (!buyers.has(sub)) buyers.set(sub, KeyPair.fromRandom('ed25519')); return buyers.get(sub)!; };

function createState() {
    const values = new Map<string, unknown>();
    let tail = Promise.resolve();
    const get = async <T>(key: string) => structuredClone(values.get(key)) as T | undefined;
    const put = async (key: string, value: unknown) => { values.set(key, structuredClone(value)); };
    const del = async (key: string | string[]) => (Array.isArray(key) ? key : [key]).filter((one) => values.delete(one)).length;
    const list = async <T>(options?: { prefix?: string }) => new Map(
        [...values.entries()].filter(([key]) => !options?.prefix || key.startsWith(options.prefix)).map(([key, value]) => [key, structuredClone(value) as T]),
    );
    const alarms: number[] = [];
    let scheduled: number | null = null;
    const storage = {
        get, put, list, delete: del,
        setAlarm: async (at: number) => { alarms.push(at); scheduled = at; },
        getAlarm: async () => scheduled,
        transaction: async <T>(callback: (txn: { get: typeof get; put: typeof put; delete: typeof del }) => Promise<T>) => {
            const run = tail.then(() => callback({ get, put, delete: del }));
            tail = run.then(() => undefined, () => undefined);
            return run;
        },
    };
    /** The runtime clears the scheduled alarm before it runs `alarm()`. */
    const fireAlarm = () => { scheduled = null; };
    return { state: { storage } as unknown as DurableObjectState, values, alarms, fireAlarm };
}

interface TicketDevice { session_public_key: string; certificate_sha256: string; authorized_at_ms: string; expires_at_ms: string }
interface TicketView {
    ticket_id: string; ticket_public_key: string; publication_id: string; status: string; device_epoch: number; devices: TicketDevice[];
}

interface SentTx { hash: string; nonce: bigint; signerId: string; receiverId: string; action: Record<string, unknown> }
const kind = (tx: SentTx) => Object.keys(tx.action).find((key) => key !== 'enum' && tx.action[key] != null);

/** Applies decoded relayer transactions to a tiny chain model. */
function createChain(market = MARKET) {
    const accounts = new Set<string>();
    const usdcRegistered = new Set<string>();
    const usdcTransfers: { receiver: string; amount: string }[] = [];
    const outcomes = new Map<string, TxOutcome>();
    const sent: SentTx[] = [];
    const chain = {
        accounts, usdcRegistered, usdcTransfers, outcomes, sent,
        keyNonce: 10n,
        // Test hooks.
        dropSends: false,
        rejectNextWithInvalidNonce: false,
        /** `tx` answers with an RPC error (unknown) instead of the real status. */
        statusUnavailable: false,
        expireResends: false,
        failMethod: '' as string,
        lastSigner: '' as string,
        ckdValue: { account_id: 'x', derivation_path: 'v1/x', response: { big_y: 'y', big_c: 'c' } } as unknown,
        usdcBalance: '100000000',
        userKeyNonce: 7n,
        /** fast-auth replies with a signature from the wrong key. */
        forgeMpc: false,
        relayed: [] as Record<string, unknown>[],
        publications: new Map<string, { publication_id: string; price_usdc: string; availability: string; profile_id?: string; profile_config_sha256?: string }>([
            ['job-001', { ...STREAM_PROFILE, publication_id: 'job-001', price_usdc: '5000000', availability: 'ACTIVE' }],
        ]),
        tickets: new Set<string>(),
        purchasesPaused: false,
        beta: null as null | { ends_at_ms: string; closed_at_ms: string | null },
        mediaJobs: new Map<string, Record<string, unknown>>(),
        /** Full ticket views (device links); `tickets` above only marks a ticket id as used. */
        ticketViews: new Map<string, TicketView>(),
        storageRunway: '1000000',
        /** Runs when a transaction reaches the chain, after the relayer's pre-checks. */
        beforeSend: () => undefined as void,
    };
    const near: NearClient = {
        async view<T>(contractId: string, method: string, args: Record<string, unknown>): Promise<T> {
            if (method === 'paused') return false as T;
            if (method === 'mpc_address') return 'v1.signer-prod.testnet' as T;
            if (method === 'mpc_domain_id') return 1 as T;
            if (method === 'derived_public_key') {
                const sub = String(args.path).split('#')[2];
                if (sub.startsWith('buyer')) return buyer(sub).getPublicKey().toString() as T;
                const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub)));
                return `ed25519:${baseEncode(digest)}` as T;
            }
            if (contractId === USDC && method === 'storage_balance_of') {
                return (usdcRegistered.has(String(args.account_id)) ? { total: '1', available: '0' } : null) as T;
            }
            if (contractId === USDC && method === 'storage_balance_bounds') return { min: '1250000000000000000000', max: null } as T;
            if (contractId === USDC && method === 'ft_balance_of') return chain.usdcBalance as T;
            if (method === 'get_publication') return (chain.publications.get(String(args.publication_id)) ?? null) as T;
            if (method === 'get_ticket' && chain.ticketViews.has(String(args.ticket_id))) return structuredClone(chain.ticketViews.get(String(args.ticket_id))) as T;
            if (contractId === market && method === 'get_ticket') return (chain.tickets.has(String(args.ticket_id)) ? { ticket_id: args.ticket_id } : null) as T;
            if (method === 'get_storage_reserve_status') return { reserve_runway_bytes: chain.storageRunway, reserve_covered: true } as T;
            if (contractId === market && method === 'get_governance_state') return { new_purchases_paused: chain.purchasesPaused } as T;
            if (contractId === market && method === 'get_public_testnet_beta_state') return chain.beta as T;
            if (contractId === market && method === 'get_vat_public_key') return (args.key_version === 1 ? VAT_KEY.getPublicKey().toString() : null) as T;
            if (contractId === market && method === 'resolve_studio_creator') {
                return await accountOf('youtick.studio.v1|' + args.creator_public_key) as T;
            }
            if (contractId === market && method === 'is_direct_studio_job') return chain.mediaJobs.has(String(args.job_id)) as T;
            if (contractId === market && method === 'get_media_job') return (chain.mediaJobs.get(String(args.job_id)) ?? null) as T;
            throw new Error(`unexpected view ${contractId}.${method}`);
        },
        async accountExists(accountId) { return accounts.has(accountId); },
        async accessKey(accountId) {
            if (accountId !== RELAYER && (chain as { userKeyMissing?: boolean }).userKeyMissing) throw new Error('access_key_missing');
            if (accountId !== RELAYER) return { nonce: chain.userKeyNonce, blockHash: BLOCK_HASH, blockHeight: 1_000, fullAccess: true };
            return { nonce: chain.keyNonce, blockHash: BLOCK_HASH, fullAccess: true };
        },
        async sendTx(signedTxBase64) {
            const signed = SignedTransaction.decode(Buffer.from(signedTxBase64, 'base64'));
            const hash = baseEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', signed.transaction.encode())));
            if (chain.rejectNextWithInvalidNonce) {
                chain.rejectNextWithInvalidNonce = false;
                chain.keyNonce += 5n;
                return { kind: 'invalid_nonce' };
            }
            const action = signed.transaction.actions[0] as unknown as Record<string, Record<string, unknown>>;
            chain.beforeSend();
            sent.push({ hash, nonce: BigInt(signed.transaction.nonce), signerId: signed.transaction.signerId, receiverId: signed.transaction.receiverId, action });
            const resend = sent.filter((tx) => tx.hash === hash).length > 1;
            if (resend && chain.expireResends) return { kind: 'expired' };
            if (chain.dropSends || outcomes.has(hash)) return { kind: 'unknown' };
            chain.keyNonce = BigInt(signed.transaction.nonce);
            const call = action.functionCall;
            const args = call ? JSON.parse(new TextDecoder().decode(Uint8Array.from(call.args as ArrayLike<number>))) : null;
            if (call && call.methodName === chain.failMethod) {
                outcomes.set(hash, { kind: 'failed' });
            } else if (action.transfer) {
                accounts.add(signed.transaction.receiverId);
                outcomes.set(hash, { kind: 'success', value: '' });
            } else if (call?.methodName === 'storage_deposit') {
                usdcRegistered.add(args.account_id);
                outcomes.set(hash, { kind: 'success', value: btoa('{}') });
            } else if (call?.methodName === 'ft_transfer') {
                usdcTransfers.push({ receiver: args.receiver_id, amount: args.amount });
                outcomes.set(hash, { kind: 'success', value: '' });
            } else if (call?.methodName === 'sign') {
                const payload = Uint8Array.from(args.sign_payload as number[]);
                const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', payload));
                const sub = [...buyers.entries()].find(([, key]) => key.getPublicKey().toString() === chain.lastSigner)?.[0];
                const signer = chain.forgeMpc ? KeyPair.fromRandom('ed25519') : buyer(sub ?? 'buyer');
                const { signature } = signer.sign(digest);
                outcomes.set(hash, { kind: 'success', value: btoa(JSON.stringify({ signature: Array.from(signature) })) });
            } else if (action.signedDelegate) {
                chain.relayed.push(action.signedDelegate as Record<string, unknown>);
                outcomes.set(hash, { kind: 'success', value: btoa('"5000000"') });
            } else if (call?.methodName === 'revoke_device') {
                const ticket = chain.ticketViews.get(args.ticket_id);
                if (!ticket || args.device_epoch !== String(ticket.device_epoch)) {
                    outcomes.set(hash, { kind: 'failed' });
                } else {
                    ticket.devices = ticket.devices.filter(device => device.session_public_key !== args.session_public_key);
                    ticket.device_epoch++;
                    outcomes.set(hash, { kind: 'success', value: '' });
                }
            } else if (call?.methodName === 'add_device') {
                // Market V2 `add_device`: current epoch only; drop expired devices and this key before checking capacity.
                const ticket = chain.ticketViews.get(args.ticket_id);
                if (!ticket || args.device_epoch !== String(ticket.device_epoch)) {
                    outcomes.set(hash, { kind: 'failed' });
                } else {
                    const devices = ticket.devices.filter((device) => Number(device.expires_at_ms) > clock && device.session_public_key !== args.session_public_key);
                    if (devices.length === 3) {
                        outcomes.set(hash, { kind: 'failed' });
                        return { kind: 'unknown' };
                    }
                    const device = {
                        session_public_key: args.session_public_key, certificate_sha256: args.certificate_sha256,
                        authorized_at_ms: String(clock), expires_at_ms: String(clock + 30 * DAY),
                    };
                    ticket.devices = [...devices, device];
                    outcomes.set(hash, { kind: 'success', value: btoa(JSON.stringify(device)) });
                }
            } else if (call && ['activate_card_upload', 'enroll_studio_recovery', 'enroll_google_studio', 'recover_studio'].includes(String(call.methodName))) {
                outcomes.set(hash, { kind: 'success', value: btoa('{}') });
            } else if (call?.methodName === 'request_key') {
                outcomes.set(hash, { kind: 'success', value: btoa(JSON.stringify(chain.ckdValue)) });
            }
            return { kind: 'unknown' };
        },
        async txStatus(txHash) {
            if (chain.statusUnavailable) return { kind: 'unknown' };
            return outcomes.get(txHash) ?? { kind: 'not_found' };
        },
    };
    return { chain, near };
}

let clock = Date.UTC(2026, 9, 7, 12);

function setup({ root, ...overrides }: Partial<Env> & { root?: string } = {}) {
    const { state, values, alarms, fireAlarm } = createState();
    const { chain, near } = createChain(overrides.MARKET_V2_CONTRACT_ID);
    const env: Env = {
        RELAYER_ENABLED: 'true', RELAYER_MUTATIONS_ENABLED: 'true', NEAR_NETWORK: 'testnet', NEAR_RPC_URL: 'https://rpc.test',
        RELAYER_ACCOUNT_ID: RELAYER, RELAYER_PRIVATE_KEY: KeyPair.fromRandom('ed25519').toString(), NEAR_AUTH_CLIENT_ID: 'client-1',
        CKD_GATE_ACCOUNT_IDS: GATE, USDC_CONTRACT_ID: USDC, MARKET_V2_CONTRACT_ID: MARKET, DAILY_PURCHASE_LIMIT: '5', IDENTITY_DAILY_PURCHASE_LIMIT: '2', ACCOUNT_FUNDING_YOCTO: '10000000000000000000000',
        DAILY_UPLOAD_LIMIT: '4', IDENTITY_DAILY_UPLOAD_LIMIT: '2',
        MAX_STORAGE_DEPOSIT_YOCTO: '10000000000000000000000', DAILY_ACCOUNT_LIMIT: '3', DAILY_CKD_LIMIT: '5',
        IDENTITY_DAILY_CKD_LIMIT: '2', DAILY_INVITE_USDC_MICRO_LIMIT: '15000000', INVITE_AMOUNTS_USDC_MICRO: '5000000,10000000',
        INVITE_TTL_DAYS: '30', ALLOWED_ORIGINS: ORIGIN, RELAYER_ADMIN_TOKEN: ADMIN,
        ...overrides,
    };
    const name = `relayer:${env.NEAR_NETWORK}:${env.RELAYER_ACCOUNT_ID}`;
    const id = { equals: (other: { name: string }) => other.name === name };
    const control = new RelayerControl(Object.assign(state, { id }), env, { near, now: () => clock, sleep: async () => undefined });
    env.RELAYER_CONTROL = {
        idFromName: vi.fn((name: string) => ({ name })),
        get: () => ({ fetch: (request: Request) => control.fetch(request) }),
    } as unknown as DurableObjectNamespace;
    // Tokens in tests are "sub|nonce"; the real verifier is covered in jwt.test.ts.
    const verify = vi.fn(async (token: unknown, options?: { audience?: string }): Promise<VerifiedIdentity> => {
        // Signing tokens in tests are JSON strings { sub, fatxn } for the guard audience.
        if (typeof token === 'string' && token.startsWith('{')) {
            const value = JSON.parse(token) as { sub: string; fatxn: number[]; audience?: string };
            if (options?.audience !== 'auth0.jwt.fast-auth.testnet' || value.audience === 'wrong') throw new Error('invalid_token');
            chain.lastSigner = buyer(value.sub).getPublicKey().toString();
            return { iss: ISSUER, sub: value.sub, exp: clock / 1000 + 600, nonce: null, fatxn: Uint8Array.from(value.fatxn) };
        }
        if (options?.audience) throw new Error('invalid_token');
        const [sub, nonce] = String(token).split('|');
        if (!sub || sub === 'bad') throw new Error('invalid_token');
        return { iss: ISSUER, sub, exp: clock / 1000 + 600, iat: Math.floor(clock / 1000), authTime: Math.floor(clock / 1000), nonce: nonce || null, fatxn: null };
    });
    const recovery: RecoveryEnv = {
        NEAR_NETWORK: 'testnet', MARKET_V2_CONTRACT_ID: MARKET, NEAR_AUTH_CLIENT_ID: 'client-1',
        ALLOWED_ORIGINS: ORIGIN, PRIVATE_LOGIN_ENABLED: 'true', PRIVATE_TICKET_KEY_V1: root,
        PRIVATE_TICKET_FINGERPRINT: '48abc4d5ba8da139bfe43933d7e413f26294cba6c32ce887be719c4eb5070668',
    };
    if (root) env.PRIVATE_TICKET_FINGERPRINT = recovery.PRIVATE_TICKET_FINGERPRINT;
    if (root) env.PRIVATE_TICKET_RECOVERY = {
        fetch: (request: Request) => handleRecovery(request, recovery, { verify, now: () => clock }),
    } as unknown as Fetcher;
    const call = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
        const response = await handle(new Request(`https://relayer.test${path}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...headers }, body: JSON.stringify(body),
        }), env, { verify, near, now: () => clock });
        return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const admin = (path: string, body?: unknown, method = 'POST') => handle(new Request(`https://relayer.test${path}`, {
        method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, { verify, near }).then(async (response) => ({ status: response.status, body: await response.json() as Record<string, unknown> }));
    const alarm = () => { fireAlarm(); return control.alarm(); };
    return { env, recovery, chain, values, alarms, control, alarm, call, admin, verify, near };
}

async function accountOf(sub: string): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub)));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

beforeEach(() => { clock += DAY; });

describe('off-chain ticket login', () => {
    const endpoint = '/v1/private-login';
    const secret = '81'.repeat(32);
    const opts = { PRIVATE_LOGIN_ENABLED: 'true', root: secret };
    const fingerprint = async (key: string) => {
        const digest = await crypto.subtle.digest('SHA-256', Uint8Array.from(key.match(/../g)!, h => parseInt(h, 16)));
        return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    };
    async function login(sub: string, byte: string, device?: string, key = secret) {
        const verifier = byte.repeat(64);
        const pin = await fingerprint(key);
        const nonce = await privateNonce({ network: 'testnet', market: MARKET, origin: ORIGIN, fingerprint: pin, verifier, device });
        return { id_token: sub + '|' + nonce, verifier, fingerprint: pin, device_key_hash: device, invite: false };
    }
    it('restores the same ticket root on another device with no chain reads, writes or stored secrets', async () => {
        const { call, near, chain, values } = setup({ ...opts, DAILY_DEVICE_LIMIT: '10', TICKET_DAILY_DEVICE_LIMIT: '3' });
        const view = vi.spyOn(near, 'view');
        const first = await login('viewer-a', '1', 'a'.repeat(64));
        const one = await call(endpoint, first);
        expect(one.status).toBe(200);
        expect(one.body.ticket_key).toMatch(/^[a-f0-9]{64}$/);
        const two = await call(endpoint, await login('viewer-a', '2', 'b'.repeat(64)));
        expect(two.body.ticket_key).toBe(one.body.ticket_key);
        expect(two.body.device_session).not.toBe(one.body.device_session);
        expect((await call('/v1/devices/session', { device_session: two.body.device_session })).status).toBe(200);
        const other = await call(endpoint, await login('viewer-b', '3', 'a'.repeat(64)));
        expect(other.body.ticket_key).not.toBe(one.body.ticket_key);
        expect(other.body.ticket_key).toBeTruthy();
        expect(chain.sent).toEqual([]);
        expect(view).not.toHaveBeenCalled();
        for (const value of ['viewer-a', first.id_token, first.verifier, secret, String(one.body.ticket_key), String(one.body.device_session)]) {
            expect(JSON.stringify([...values])).not.toContain(value);
        }
    });
    it('requires recent authentication even when a new token has just been issued', async () => {
        const { verify, call } = setup(opts);
        for (const [byte, authTime] of [['1', undefined], ['2', clock / 1000 - 300], ['3', clock / 1000 + 60]] as const) {
            const request = await login('viewer', byte);
            verify.mockResolvedValueOnce({ ...await verify(request.id_token), authTime });
            expect((await call(endpoint, request)).status).toBe(401);
        }
    });
    it('rejects replay, changed bindings, public tokens and unexpected key rotation', async () => {
        const { call, recovery, chain, verify, env } = setup(opts);
        const request = await login('user', 'a');
        expect((await call(endpoint, { ...request, verifier: 'c'.repeat(64) })).status).toBe(401);
        expect((await call(endpoint, { ...request, id_token: 'user|' + 'x'.repeat(43) })).status).toBe(401);
        expect((await call(endpoint, { ...request, invite: true })).status).toBe(401);
        expect((await call(endpoint, { ...request, device_key_hash: 'f'.repeat(64) })).status).toBe(400);
        expect((await call('/v1/accounts', { id_token: request.id_token })).status).toBe(401);
        expect((await call('/v1/invites/redeem', { id_token: request.id_token, code: 'yt_' + 'a'.repeat(24) })).status).toBe(401);
        const identity = await verify(request.id_token);
        for (const change of [{ iat: clock / 1000 - 301 }, { iat: undefined }, { fatxn: Uint8Array.of(1) }]) {
            verify.mockResolvedValueOnce({ ...identity, ...change });
            expect((await call(endpoint, request)).status).toBe(401);
        }
        expect((await Promise.all([call(endpoint, request), call(endpoint, request)])).map(r => r.status).sort()).toEqual([200, 401]);
        recovery.PRIVATE_TICKET_KEY_V1 = '82'.repeat(32);
        expect((await call(endpoint, await login('user', 'b'))).status).toBe(503);
        expect((await call(endpoint, await login('user', 'b', undefined, recovery.PRIVATE_TICKET_KEY_V1))).status).toBe(503);
        env.PRIVATE_TICKET_FINGERPRINT = recovery.PRIVATE_TICKET_FINGERPRINT = await fingerprint(recovery.PRIVATE_TICKET_KEY_V1);
        expect((await call(endpoint, await login('user', 'b', undefined, recovery.PRIVATE_TICKET_KEY_V1))).status).toBe(503);
        expect(chain.sent).toEqual([]);
    });
    it('keeps v1 readable on a pinned rotation and refuses replacement or downgrade', async () => {
        const { call, env, recovery, chain } = setup(opts);
        const original = await call(endpoint, await login('viewer', '1'));
        const first = await fingerprint(secret);
        const rotate = async (next?: string) => {
            recovery.PRIVATE_TICKET_KEY_V2 = next;
            const pin = next ? await accountOf(JSON.stringify(['youtick.private.roots.v2', first, await fingerprint(next)])) : first;
            env.PRIVATE_TICKET_FINGERPRINT = recovery.PRIVATE_TICKET_FINGERPRINT = pin;
            const verifier = '2'.repeat(64);
            const nonce = await privateNonce({ network: 'testnet', market: MARKET, origin: ORIGIN, fingerprint: pin, verifier });
            return call(endpoint, { id_token: 'viewer|' + nonce, verifier, fingerprint: pin, invite: false });
        };
        expect((await rotate(secret)).status).toBe(503);
        const rotated = await rotate('82'.repeat(32));
        expect(rotated.status).toBe(200);
        expect(rotated.body.ticket_key).toBeUndefined();
        expect(rotated.body.ticket_key_v1 === original.body.ticket_key).toBe(true);
        expect(rotated.body.ticket_key_v2).toBeTruthy();
        expect(rotated.body.ticket_key_v1 === rotated.body.ticket_key_v2).toBe(false);
        expect((await rotate('83'.repeat(32))).status).toBe(503);
        expect((await rotate()).status).toBe(503);
        expect(chain.sent).toHaveLength(0);
    });

    it('refuses mismatched service bindings without exposing grant metadata or signing', async () => {
        for (const change of [{ NEAR_NETWORK: 'mainnet' }, { MARKET_V2_CONTRACT_ID: 'other.testnet' },
            { PRIVATE_TICKET_FINGERPRINT: '0'.repeat(64) },
            { ALLOWED_ORIGINS: 'https://other.test' }, { NEAR_AUTH_CLIENT_ID: 'other' }, { PRIVATE_LOGIN_ENABLED: 'false' }]) {
            const { recovery, call, chain, env, values } = setup(opts);
            expect(env).not.toHaveProperty('PRIVATE_TICKET_KEY_V1');
            expect(recovery).not.toHaveProperty('RELAYER_PRIVATE_KEY');
            Object.assign(recovery, change);
            expect(await call(endpoint, await login('user', '7'))).toEqual({ status: 503, body: { error: 'private_login_unavailable' } });
            expect(chain.sent).toHaveLength(0);
            expect(values.size).toBe(0);
        }
    });
    it('allows an explicit credit invitation, never funds from stale public sign-in', async () => {
        const { admin, call, chain } = setup(opts);
        const { body: { code } } = await admin('/internal/invites', { amount_usdc_micro: '5000000' });
        const stale = { id_token: 'fan|' + 'x'.repeat(43) };
        expect((await call('/v1/accounts', stale)).status).toBe(401);
        expect((await call('/v1/invites/redeem', { ...stale, code })).status).toBe(401);
        expect(chain.sent).toHaveLength(0);
        const request = await login('fan', 'b');
        const nonce = await privateNonce({ network: 'testnet', market: MARKET, origin: ORIGIN, invite: true,
            fingerprint: request.fingerprint, verifier: request.verifier });
        const proof = { id_token: 'fan|' + nonce };
        expect((await call(endpoint, { ...request, ...proof, invite: true })).status).toBe(200);
        expect((await call('/v1/accounts', proof)).status).toBe(200);
        expect((await call('/v1/invites/redeem', { ...proof, code })).body.paid).toBe(true);
        expect(chain.usdcTransfers).toHaveLength(1);
    });
    it('keeps USDC purchase status readable but refuses new USDC tickets in private mode', async () => {
        const { call, chain, verify } = setup(opts);
        expect(await call('/v1/purchases', {})).toEqual({ status: 503, body: { error: 'crypto_tickets_disabled' } });
        expect((await call('/v1/purchases/status', { purchase_id: '3'.repeat(64) })).status).toBe(404);
        expect(verify).not.toHaveBeenCalled();
        expect(chain.sent).toEqual([]);
    });
    it('defaults to closed and never falls back to the public gate', async () => {
        for (const env of [{}, { PRIVATE_LOGIN_ENABLED: 'true' }, { ...opts, root: 'bad' },
            { ...opts, RELAYER_MUTATIONS_ENABLED: 'false' }]) {
            expect((await setup(env).call(endpoint, await login('user', '1'))).status).toBe(503);
        }
        expect((await setup(opts).call('/v1/ckd', {})).status).toBe(503);
    });
});

describe('accounts', () => {
    it.each([
        ['node timeout', () => Response.json({ error: { cause: { name: 'TIMEOUT_ERROR' } } }), 2, 200],
        ['service unavailable', () => new Response(null, { status: 503 }), 2, 200],
        ['authorization denied', () => new Response(null, { status: 403 }), 1, 503],
        ['contract failure', () => Response.json({ error: { cause: { name: 'CONTRACT_EXECUTION_ERROR' } } }), 1, 503],
        ['malformed reply', () => Response.json({ result: { result: [-1] } }), 1, 503],
    ] as const)('limits identity read retries before funding: %s', async (_, failure, reads, expectedStatus) => {
        const { call, chain, near, verify } = setup();
        const fetcher = vi.fn().mockImplementationOnce(failure).mockResolvedValueOnce(Response.json({
            result: { result: [...new TextEncoder().encode('false')] },
        }));
        const client = createNearClient('https://rpc.test', fetcher);
        const view = near.view;
        near.view = (id, method, args) => method === 'paused' ? client.view(id, method, args) : view(id, method, args);
        const result = await call('/v1/accounts', { id_token: 'fan' });
        expect(result.status).toBe(expectedStatus);
        expect(fetcher).toHaveBeenCalledTimes(reads);
        expect(verify).toHaveBeenCalledOnce();
        expect(chain.sent.map(kind)).toEqual(expectedStatus === 200 ? ['transfer', 'functionCall'] : []);
    });

    it('verifies returning users without resolving the same account again during an RPC outage', async () => {
        const { call, near, chain, verify } = setup();
        const account = await call('/v1/accounts', { id_token: 'fan' });
        expect(account.body.ready).toBe(true);
        const view = vi.spyOn(near, 'view').mockRejectedValue(new Error('rpc_unavailable'));
        expect(await call('/v1/accounts', { id_token: 'fan|fresh' })).toEqual(account);
        expect(view).not.toHaveBeenCalled();
        expect((await call('/v1/accounts', { id_token: 'bad' })).status).toBe(401);
        expect((await call('/v1/accounts', { id_token: 'another' })).status).toBe(503);
        expect(verify).toHaveBeenCalledTimes(4);
        expect(chain.sent).toHaveLength(2);
    });

    it('does not use an incomplete registration as a ready account', async () => {
        const { call, values, near } = setup();
        values.set('identity:' + await identityHash({ iss: ISSUER, sub: 'fan' }), {
            accountId: await accountOf('fan'), ready: false, createdAtMs: clock,
        });
        vi.spyOn(near, 'view').mockRejectedValue(new Error('rpc_unavailable'));
        expect((await call('/v1/accounts', { id_token: 'fan' })).status).toBe(503);
    });

    it('funds a card creator once without USDC, then registers only on explicit USDC setup', async () => {
        const { call, chain, near } = setup();
        const accountId = await accountOf('artist');
        const activate = (purpose: string) => call('/v1/accounts', {
            id_token: 'artist|yt-' + purpose + '-' + 'a'.repeat(32), purpose, account_id: accountId,
        });
        const views = vi.spyOn(near, 'view');
        expect((await activate('upload')).body).toMatchObject({ accountId, ready: true });
        expect((await activate('upload')).status).toBe(200);
        expect(views.mock.calls.some(([contract]) => contract === USDC)).toBe(false);
        expect(chain.sent.map(kind)).toEqual(['transfer']);
        expect(chain.usdcRegistered.has(accountId)).toBe(false);
        expect((await call('/v1/invites/redeem', { id_token: 'artist', code: 'yt_' + 'w'.repeat(24) })).body.error).toBe('account_required');
        expect((await activate('usdc')).body).toMatchObject({ accountId, ready: true });
        expect((await activate('upload')).status).toBe(200);
        expect((await activate('usdc')).status).toBe(200);
        expect(chain.sent.map(kind)).toEqual(['transfer', 'functionCall']);
        expect(chain.usdcRegistered.has(accountId)).toBe(true);
    });

    it('rejects wrong setup purpose, mismatched identity and replay of a public CKD token before funding', async () => {
        const { call, chain } = setup();
        const id_token = 'fan|yt-upload-' + 'a'.repeat(32);
        const account_id = await accountOf('fan');
        expect((await call('/v1/accounts', { id_token, account_id, purpose: 'unknown' })).status).toBe(400);
        expect((await call('/v1/accounts', { id_token, account_id, purpose: 'usdc' })).status).toBe(401);
        expect((await call('/v1/accounts', { id_token })).status).toBe(401);
        expect((await call('/v1/accounts', { id_token, account_id: 'a'.repeat(64), purpose: 'upload' })).status).toBe(409);
        const nonce = await ckdGateNonce(GATE, PK1, PK2);
        const ckd = { gate_account_id: GATE, args: { jwt: 'fan|' + nonce, app_public_key: { pk1: PK1, pk2: PK2 } } };
        expect((await call('/v1/ckd', ckd)).status).toBe(200);
        expect((await call('/v1/accounts', { id_token: ckd.args.jwt })).status).toBe(401);
        expect(chain.sent.map(tx => tx.receiverId)).toEqual([GATE]);
    });

    it('opens the implicit account and registers it with USDC once per identity', async () => {
        const { call, chain } = setup();
        const accountId = await accountOf('fan');
        expect(await call('/v1/accounts', { id_token: 'fan' })).toEqual({ status: 200, body: { accountId, ready: true } });
        expect(chain.sent.map((tx) => [tx.receiverId, kind(tx)])).toEqual([[accountId, 'transfer'], [USDC, 'functionCall']]);
        expect(String((chain.sent[1].action.functionCall as Record<string, unknown>).deposit)).toBe('1250000000000000000000');
        expect(await call('/v1/accounts', { id_token: 'fan' })).toEqual({ status: 200, body: { accountId, ready: true } });
        expect(chain.sent).toHaveLength(2);
    });

    it('skips work that is already done on chain and enforces the daily account limit', async () => {
        const { call, chain } = setup();
        const existing = await accountOf('wallet-user');
        chain.accounts.add(existing);
        chain.usdcRegistered.add(existing);
        expect((await call('/v1/accounts', { id_token: 'wallet-user' })).body).toEqual({ accountId: existing, ready: true });
        expect(chain.sent).toEqual([]);
        await call('/v1/accounts', { id_token: 'a' });
        await call('/v1/accounts', { id_token: 'b' });
        expect(await call('/v1/accounts', { id_token: 'c' })).toEqual({ status: 429, body: { error: 'daily_limit_reached' } });
    });

    it('fails closed before identity or spending when the limiter is unavailable', async () => {
        const { env, call, verify, chain } = setup();
        env.RELAYER_RATE_LIMITER = { limit: async () => { throw new Error('unavailable'); } } as unknown as RateLimit;
        expect(await call('/v1/accounts', { id_token: 'fan' })).toEqual({ status: 503, body: { error: 'dependency_unavailable' } });
        expect(verify).not.toHaveBeenCalled();
        expect(chain.sent).toEqual([]);
    });

    it('applies the per-IP limiter when it is bound', async () => {
        const { env, call } = setup();
        const limit = vi.fn(async () => ({ success: false }));
        env.RELAYER_RATE_LIMITER = { limit } as unknown as RateLimit;
        expect(await call('/v1/accounts', { id_token: 'fan' }, { 'CF-Connecting-IP': '203.0.113.9' }))
            .toEqual({ status: 429, body: { error: 'rate_limited' } });
        expect(limit).toHaveBeenCalledWith({ key: '/v1/accounts:ip:203.0.113.9' });
    });

    it('rejects foreign origins, bad tokens, extra fields and disabled configuration', async () => {
        const { call, env } = setup();
        expect((await call('/v1/accounts', { id_token: 'fan' }, { Origin: 'https://evil.example' })).status).toBe(403);
        expect(await call('/v1/accounts', { id_token: 'bad' })).toMatchObject({ status: 401, body: { error: 'invalid_token' } });
        expect((await call('/v1/accounts', { id_token: 'fan', extra: 1 })).status).toBe(400);
        const disabled = await handle(new Request('https://relayer.test/v1/accounts', { method: 'POST' }), { ...env, RELAYER_ENABLED: 'false' });
        expect(disabled.status).toBe(503);
        const noMutations = setup({ RELAYER_MUTATIONS_ENABLED: 'false' });
        expect(await noMutations.call('/v1/accounts', { id_token: 'fan' })).toMatchObject({ status: 503, body: { error: 'mutations_disabled' } });
    });
});

describe('CKD requests', () => {
    async function ckdBody(sub: string, gate = GATE) {
        const nonce = await ckdGateNonce(gate, PK1, PK2);
        return { gate_account_id: gate, args: { jwt: `${sub}|${nonce}`, app_public_key: { pk1: PK1, pk2: PK2 } } };
    }

    it('delivers one pending CKD result when a shared alarm runs before the browser poll', async () => {
        const { call, chain, alarm, values } = setup();
        const body = await ckdBody('fan');
        chain.statusUnavailable = true;
        expect((await call('/v1/ckd', body)).status).toBe(202);
        const pending = [...values.entries()].find(([key]) => key.startsWith('tx:ckd:'))![1];
        chain.statusUnavailable = false;
        clock += 3000;
        await alarm();
        expect(await call('/v1/ckd', body)).toEqual({ status: 200, body: { result: chain.ckdValue } });
        expect(await call('/v1/ckd', body)).toEqual({ status: 409, body: { error: 'ckd_already_requested' } });
        expect(pending).not.toHaveProperty('signedTxBase64');
        expect(pending).not.toHaveProperty('value');
        expect(chain.sent).toHaveLength(1);
    });

    it('keeps overlapping CKD requests single-use without charging the daily limit twice', async () => {
        const { call, chain, values } = setup();
        const body = await ckdBody('fan');
        const results = await Promise.all([call('/v1/ckd', body), call('/v1/ckd', body)]);
        expect(results.map(r => r.status).sort()).toEqual([200, 202]);
        expect(results.filter(r => r.body.result)).toHaveLength(1);
        expect(chain.sent).toHaveLength(1);
        expect([...values.entries()].filter(([k]) => k.startsWith('count:') && k.includes(':ckd')).map(([, v]) => v))
            .toEqual(['1', '1']);
        expect((await call('/v1/ckd', body)).status).toBe(409);
    });

    it('waits for the gate result instead of consuming a receipt id as an empty CKD response', async () => {
        const { call, chain, near } = setup();
        const body = await ckdBody('fan');
        const status = near.txStatus;
        near.txStatus = async () => ({ kind: 'success', value: null });
        expect((await call('/v1/ckd', body)).status).toBe(202);
        near.txStatus = status;
        expect((await call('/v1/ckd', body)).body.result).toEqual(chain.ckdValue);
        expect(chain.sent).toHaveLength(1);
    });

    it('does not sign a second CKD request after the landing window or accept another identity', async () => {
        const { call, chain } = setup();
        const body = await ckdBody('fan');
        chain.dropSends = true;
        expect((await call('/v1/ckd', body)).status).toBe(202);
        expect((await call('/v1/ckd', await ckdBody('other'))).status).toBe(409);
        clock += 4 * 60_000;
        chain.keyNonce += 2n;
        expect((await call('/v1/ckd', body)).status).toBe(202);
        expect(chain.sent).toHaveLength(1);
    });

    it('expires an abandoned CKD lookup without polling forever or allowing another send', async () => {
        const { call, chain, alarm, near, values } = setup();
        const body = await ckdBody('fan');
        chain.dropSends = true;
        expect((await call('/v1/ckd', body)).status).toBe(202);
        const status = vi.spyOn(near, 'txStatus');
        clock += 10 * 60_000;
        await alarm();
        expect(status).not.toHaveBeenCalled();
        expect((await call('/v1/ckd', body)).status).toBe(409);
        expect(chain.sent).toHaveLength(1);
        const marker = [...values.entries()].find(([key]) => key.startsWith('ckd-done:'));
        expect(marker?.[1]).toMatchObject({ txHash: chain.sent[0].hash });
    });

    it('submits request_key to the gate and returns the on_ckd value once', async () => {
        const { call, chain, values } = setup();
        const body = await ckdBody('fan');
        expect(await call('/v1/ckd', body)).toEqual({ status: 200, body: { result: chain.ckdValue } });
        const [tx] = chain.sent;
        expect(tx.receiverId).toBe(GATE);
        const fn = tx.action.functionCall as Record<string, unknown>;
        expect(fn.methodName).toBe('request_key');
        expect(BigInt(fn.gas as bigint)).toBe(150_000_000_000_000n);
        expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(fn.args as ArrayLike<number>)))).toEqual(body.args);
        // The signed transaction (with the id_token) is not kept once the result is returned.
        expect([...values.keys()].some((key) => key.startsWith('tx:ckd:'))).toBe(false);
        expect(await call('/v1/ckd', body)).toEqual({ status: 409, body: { error: 'ckd_already_requested' } });
    });

    it('requires the nonce binding, a trusted gate and stays within per-identity limits', async () => {
        const { call } = setup();
        const body = await ckdBody('fan');
        expect((await call('/v1/ckd', { ...body, args: { ...body.args, jwt: 'fan|other-nonce' } })).status).toBe(401);
        expect((await call('/v1/ckd', await ckdBody('fan', 'other-gate.testnet'))).status).toBe(400);
        expect((await call('/v1/ckd', { ...body, args: { ...body.args, account_id: 'x.testnet' } })).status).toBe(400);
        for (const pk1 of [PK1.replace('g1', 'g2'), `${PK1}0`]) {
            expect((await call('/v1/ckd', { ...body, args: { ...body.args, app_public_key: { pk1, pk2: PK2 } } })).status).toBe(400);
        }
        const pk = (n: number) => `bls12381g1:${String(n).repeat(66)}`;
        for (const n of [4, 5]) {
            const nonce = await ckdGateNonce(GATE, pk(n), PK2);
            expect((await call('/v1/ckd', { gate_account_id: GATE, args: { jwt: `fan|${nonce}`, app_public_key: { pk1: pk(n), pk2: PK2 } } })).status).toBe(200);
        }
        const nonce = await ckdGateNonce(GATE, pk(6), PK2);
        expect(await call('/v1/ckd', { gate_account_id: GATE, args: { jwt: `fan|${nonce}`, app_public_key: { pk1: pk(6), pk2: PK2 } } }))
            .toEqual({ status: 429, body: { error: 'identity_limit_reached' } });
    });
});

describe('invites', () => {
    async function createInvite(admin: ReturnType<typeof setup>['admin'], amount = '5000000') {
        const created = await admin('/internal/invites', { amount_usdc_micro: amount });
        expect(created.status).toBe(201);
        expect(created.body.code).toMatch(/^yt_[A-Za-z0-9_-]{24}$/);
        return String(created.body.code);
    }

    it('pays the credit once, records the creator and keeps only the code hash', async () => {
        const { call, admin, chain, values } = setup();
        const code = await createInvite(admin);
        expect([...values.values()].some((value) => JSON.stringify(value).includes(code))).toBe(false);
        expect(await call('/v1/invites/redeem', { id_token: 'creator', code })).toEqual({ status: 409, body: { error: 'account_required' } });
        await call('/v1/accounts', { id_token: 'creator' });
        const accountId = await accountOf('creator');
        expect(await call('/v1/invites/redeem', { id_token: 'creator', code }))
            .toEqual({ status: 200, body: { accountId, amountMicro: '5000000', paid: true } });
        expect(chain.usdcTransfers).toEqual([{ receiver: accountId, amount: '5000000' }]);
        const transfer = chain.sent.at(-1)!.action.functionCall as Record<string, unknown>;
        expect(BigInt(transfer.deposit as bigint)).toBe(1n);
        // Idempotent for the same identity; no second transfer.
        expect((await call('/v1/invites/redeem', { id_token: 'creator', code })).body).toMatchObject({ paid: true });
        expect(chain.usdcTransfers).toHaveLength(1);
        expect(await admin(`/internal/invited-accounts/${accountId}`, undefined, 'GET')).toEqual({ status: 200, body: { accountId, invited: true } });
        expect((await admin(`/internal/invited-accounts/${await accountOf('nobody')}`, undefined, 'GET')).body).toMatchObject({ invited: false });
    });

    it('allows one code per identity and one identity per code, and refuses expired or unknown codes', async () => {
        const { call, admin } = setup();
        const [first, second, third] = [await createInvite(admin), await createInvite(admin), await createInvite(admin, '10000000')];
        await call('/v1/accounts', { id_token: 'creator' });
        await call('/v1/accounts', { id_token: 'other' });
        expect((await call('/v1/invites/redeem', { id_token: 'creator', code: first })).status).toBe(200);
        expect(await call('/v1/invites/redeem', { id_token: 'creator', code: second })).toEqual({ status: 409, body: { error: 'invite_already_used' } });
        expect(await call('/v1/invites/redeem', { id_token: 'other', code: first })).toEqual({ status: 409, body: { error: 'invite_unavailable' } });
        expect(await call('/v1/invites/redeem', { id_token: 'other', code: `yt_${'A'.repeat(24)}` })).toEqual({ status: 409, body: { error: 'invite_unavailable' } });
        // 5 + 10 USDC would exceed the 15 USDC daily limit only with another 5; here it fits exactly.
        expect((await call('/v1/invites/redeem', { id_token: 'other', code: third })).status).toBe(200);
        clock += 31 * DAY;
        await call('/v1/accounts', { id_token: 'late' });
        expect(await call('/v1/invites/redeem', { id_token: 'late', code: second })).toEqual({ status: 409, body: { error: 'invite_unavailable' } });
    });

    it('returns the code when the transfer fails on chain and enforces the daily credit limit', async () => {
        const { call, admin, chain } = setup({ DAILY_INVITE_USDC_MICRO_LIMIT: '5000000' });
        const code = await createInvite(admin);
        await call('/v1/accounts', { id_token: 'creator' });
        chain.failMethod = 'ft_transfer';
        expect(await call('/v1/invites/redeem', { id_token: 'creator', code })).toEqual({ status: 502, body: { error: 'tx_failed' } });
        chain.failMethod = '';
        clock += DAY;
        expect((await call('/v1/invites/redeem', { id_token: 'creator', code })).body).toMatchObject({ paid: true });
        const another = await createInvite(admin);
        await call('/v1/accounts', { id_token: 'second' });
        expect(await call('/v1/invites/redeem', { id_token: 'second', code: another })).toEqual({ status: 429, body: { error: 'daily_limit_reached' } });
    });

    it('protects the internal endpoints with the admin token and allowed amounts', async () => {
        const { admin, env } = setup();
        const denied = await handle(new Request('https://relayer.test/internal/invites', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' }, body: '{"amount_usdc_micro":"5000000"}',
        }), env);
        expect(denied.status).toBe(401);
        expect((await admin('/internal/invites', { amount_usdc_micro: '7000000' })).status).toBe(400);
    });
});

describe('NEAR Auth purchases', () => {
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
    const hex = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');

    /** A `buy_ticket_v2` message Market V2 would accept, signed like apps/web and the payment service do. */
    async function purchaseMessage(overrides: { publication?: string; gross?: string; ticket?: KeyPair; vatSigner?: KeyPair; expiresAtMs?: number } = {}) {
        const ticket = overrides.ticket ?? KeyPair.fromRandom('ed25519');
        const ticketId = await hex(ticket.getPublicKey().data);
        const publication = overrides.publication ?? 'job-001';
        const gross = overrides.gross ?? '5000000';
        const expires = String(overrides.expiresAtMs ?? clock + 10 * 60_000);
        const session = KeyPair.fromRandom('ed25519').getPublicKey().toString();
        const certificate = 'ab'.repeat(32);
        const lines = (fields: string[]) => new TextEncoder().encode(fields.join('\n'));
        const device = ticket.sign(lines(['youtick.market-v2.ticket-sig.v1', 'testnet', MARKET, 'purchase_device', ticketId, expires, publication, session, certificate]));
        const vat = (overrides.vatSigner ?? VAT_KEY).sign(lines(['youtick.market-v2.vat.v1', 'testnet', MARKET, ticketId, publication, gross, '833334', expires, '1']));
        return {
            ticketId,
            msg: JSON.stringify({
                action: 'buy_ticket_v2', publication_id: publication, ticket_public_key: ticket.getPublicKey().toString(),
                device: { session_public_key: session, certificate_sha256: certificate, expires_at_ms: expires, signature: b64(device.signature) },
                vat: { vat_usdc_micro: '833334', expires_at_ms: expires, key_version: '1', signature: b64(vat.signature) },
            }),
        };
    }

    async function purchase(sub: string, overrides: {
        amount?: string; receiver?: string; msg?: string; nonce?: string; maxBlockHeight?: string; tamper?: boolean; audience?: string;
    } = {}) {
        const msg = overrides.msg ?? (await purchaseMessage({ gross: overrides.amount })).msg;
        const fields = {
            args: { receiver_id: overrides.receiver ?? MARKET, amount: overrides.amount ?? '5000000', msg },
            nonce: overrides.nonce ?? '8', max_block_height: overrides.maxBlockHeight ?? '1100',
        };
        const { purchaseDelegate } = await import('./purchase');
        const accountId = Array.from(buyer(sub).getPublicKey().data, (b) => b.toString(16).padStart(2, '0')).join('');
        const { bytes } = purchaseDelegate({ senderId: accountId, publicKey: buyer(sub).getPublicKey().toString(), usdcContractId: USDC, fields });
        const fatxn = Array.from(bytes);
        if (overrides.tamper) fatxn[fatxn.length - 40] ^= 1;
        return { body: { access_token: JSON.stringify({ sub, fatxn, audience: overrides.audience }), ...fields }, accountId, bytes };
    }

    it('signs through fast-auth, verifies the MPC signature and relays exactly the approved delegate', async () => {
        const { call, chain, values } = setup();
        const request = await purchase('buyer-1');
        const first = await call('/v1/purchases', request.body);
        expect(first).toMatchObject({ status: 200, body: { state: 'submitted', purchaseId: await hex(request.bytes) } });
        const sign = chain.sent.find((tx) => (tx.action.functionCall as Record<string, unknown> | undefined)?.methodName === 'sign')!;
        expect(sign.receiverId).toBe('fast-auth.testnet');
        const signArgs = JSON.parse(new TextDecoder().decode(Uint8Array.from((sign.action.functionCall as { args: ArrayLike<number> }).args)));
        expect(signArgs).toMatchObject({ guard_id: `jwt#${ISSUER}`, algorithm: 'eddsa', sign_payload: Array.from(request.bytes) });
        const relay = chain.sent.at(-1)!;
        expect(relay.receiverId).toBe(request.accountId);
        expect(Array.from(encodeDelegateAction(chain.relayed[0].delegateAction as never))).toEqual(Array.from(request.bytes));
        // The approval token does not stay in storage once the signature exists.
        expect([...values.keys()].some((key) => key.startsWith('tx:sign:'))).toBe(false);
        expect(JSON.stringify([...values.values()])).not.toContain('fatxn');
        // A retry of the same approval and the status route are idempotent: same relay, no new transaction.
        const sentBefore = chain.sent.length;
        const expected = { status: 200, body: { purchaseId: first.body.purchaseId, state: 'submitted', txHash: relay.hash } };
        expect(await call('/v1/purchases', request.body)).toEqual(expected);
        expect(await call('/v1/purchases/status', { purchase_id: first.body.purchaseId })).toEqual(expected);
        expect(chain.sent).toHaveLength(sentBefore);
    });

    it('sponsors nothing but a buy_ticket_v2 transfer to this Market that matches the approval', async () => {
        const { call, chain } = setup();
        const cases: [Parameters<typeof purchase>[1], number, string][] = [
            [{ receiver: 'other-market.testnet' }, 400, 'invalid_request'],
            [{ msg: JSON.stringify({ action: 'withdraw', publication_id: 'job-001' }) }, 400, 'invalid_request'],
            [{ tamper: true }, 400, 'approval_mismatch'],
            [{ audience: 'wrong' }, 401, 'invalid_token'],
            [{ nonce: '7' }, 409, 'delegate_stale'],
            [{ maxBlockHeight: '2201' }, 409, 'delegate_stale'],
            [{ amount: '200000000' }, 409, 'insufficient_balance'],
        ];
        for (const [overrides, status, error] of cases) {
            expect(await call('/v1/purchases', (await purchase('buyer-2', overrides)).body)).toEqual({ status, body: { error } });
        }
        expect(chain.sent).toEqual([]);
        const login = await call('/v1/purchases', { ...(await purchase('buyer-2')).body, access_token_extra: 1 });
        expect(login.status).toBe(400);
    });

    it('bounds the delegate nonce before anything is signed', async () => {
        const { call, chain } = setup();
        // NEAR rejects a delegate nonce at or above block_height * 1e6 (the fake key is read at height 1,000).
        expect(await call('/v1/purchases', (await purchase('buyer-5', { nonce: '1000000000' })).body))
            .toEqual({ status: 409, body: { error: 'delegate_stale' } });
        expect(await call('/v1/purchases', (await purchase('buyer-5', { nonce: '999999999' })).body)).toMatchObject({ status: 200 });
        // Above u64 the delegate cannot even be encoded.
        const tooLarge = (await purchase('buyer-5')).body;
        expect(await call('/v1/purchases', { ...tooLarge, nonce: String(1n << 64n) })).toEqual({ status: 400, body: { error: 'invalid_request' } });
        expect(chain.relayed).toHaveLength(1);
    });

    it('refuses before signing a purchase Market V2 would refund', async () => {
        const { call, chain } = setup();
        const used = KeyPair.fromRandom('ed25519');
        chain.tickets.add((await purchaseMessage({ ticket: used })).ticketId);
        chain.publications.set('job-retired', { publication_id: 'job-retired', price_usdc: '5000000', availability: 'ACTIVE' });
        chain.publications.set('job-paused', { ...STREAM_PROFILE, publication_id: 'job-paused', price_usdc: '5000000', availability: 'SALES_SUSPENDED' });
        chain.publications.set('job-cheap', { ...STREAM_PROFILE, publication_id: 'job-cheap', price_usdc: '4000000', availability: 'ACTIVE' });
        // The Market's base64 decoder rejects non-zero trailing bits that `atob` ignores.
        const valid = JSON.parse((await purchaseMessage()).msg) as { device: { signature: string }; vat: { signature: string } };
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        const position = alphabet.indexOf(valid.vat.signature[85]);
        valid.vat.signature = `${valid.vat.signature.slice(0, 85)}${alphabet[position ^ 1]}==`;
        const duplicate = (await purchaseMessage()).msg;
        const cases: [string, number, string][] = [
            [(await purchaseMessage({ publication: 'job-retired' })).msg, 409, 'publication_unavailable'],
            [(await purchaseMessage({ publication: 'job-paused' })).msg, 409, 'publication_unavailable'],
            [(await purchaseMessage({ publication: 'job-missing' })).msg, 409, 'publication_unavailable'],
            [(await purchaseMessage({ ticket: used })).msg, 409, 'ticket_exists'],
            [(await purchaseMessage({ expiresAtMs: clock + 30_000 })).msg, 409, 'signature_expired'],
            [(await purchaseMessage({ expiresAtMs: clock + 2 * 3_600_000 })).msg, 400, 'purchase_invalid'],
            [(await purchaseMessage({ vatSigner: KeyPair.fromRandom('ed25519') })).msg, 400, 'purchase_invalid'],
            [JSON.stringify({ ...JSON.parse((await purchaseMessage()).msg), extra: 1 }), 400, 'purchase_invalid'],
            [JSON.stringify(valid), 400, 'purchase_invalid'],
            // JSON.parse keeps the last duplicate; the Market's serde refuses the message.
            [duplicate.replace('"publication_id":"job-001"', '"publication_id":"other","publication_id":"job-001"'), 400, 'purchase_invalid'],
            [duplicate.replace('"key_version":"1"', '"key_version":"2","key_version":"1"'), 400, 'purchase_invalid'],
            [JSON.stringify(JSON.parse(duplicate), null, 1), 400, 'purchase_invalid'],
        ];
        for (const [msg, status, error] of cases) {
            expect(await call('/v1/purchases', (await purchase('buyer-6', { msg })).body)).toEqual({ status, body: { error } });
        }
        expect(await call('/v1/purchases', (await purchase('buyer-6', { amount: '4000000', msg: (await purchaseMessage({ publication: 'job-cheap', gross: '4000000' })).msg })).body))
            .toEqual({ status: 409, body: { error: 'publication_unavailable' } });
        // Market-wide: purchases paused by governance, or a public testnet beta that has ended.
        chain.purchasesPaused = true;
        expect(await call('/v1/purchases', (await purchase('buyer-6')).body)).toEqual({ status: 503, body: { error: 'purchases_paused' } });
        chain.purchasesPaused = false;
        chain.beta = { ends_at_ms: String(clock - 1), closed_at_ms: null };
        expect(await call('/v1/purchases', (await purchase('buyer-6')).body)).toEqual({ status: 503, body: { error: 'purchases_paused' } });
        chain.beta = { ends_at_ms: String(clock + DAY), closed_at_ms: String(clock - 1) };
        expect(await call('/v1/purchases', (await purchase('buyer-6')).body)).toEqual({ status: 503, body: { error: 'purchases_paused' } });
        chain.beta = { ends_at_ms: String(clock + DAY), closed_at_ms: null };
        expect(await call('/v1/purchases', (await purchase('buyer-6', { nonce: '9' })).body)).toMatchObject({ status: 200 });
        chain.sent.length = 0;
        // The amount must be the publication price, signed into the VAT attestation.
        chain.publications.set('job-001', { ...STREAM_PROFILE, publication_id: 'job-001', price_usdc: '6000000', availability: 'ACTIVE' });
        expect(await call('/v1/purchases', (await purchase('buyer-6')).body)).toEqual({ status: 409, body: { error: 'price_mismatch' } });
        expect(chain.sent).toEqual([]);
    });

    it('finishes a pending purchase from the status route, with no token and after the nonce moved', async () => {
        const { call, chain, verify } = setup();
        chain.statusUnavailable = true;
        const pending = await call('/v1/purchases', (await purchase('buyer-7')).body);
        expect(pending).toMatchObject({ status: 202, body: { state: 'signing' } });
        const id = pending.body.purchaseId as string;
        expect(id).toMatch(/^[0-9a-f]{64}$/);
        chain.statusUnavailable = false;
        // The signing token has expired and the user's key nonce reached the delegate's: neither matters here.
        chain.userKeyNonce = 8n;
        verify.mockClear();
        expect(await call('/v1/purchases/status', { purchase_id: id })).toMatchObject({ status: 200, body: { purchaseId: id, state: 'submitted' } });
        expect(verify).not.toHaveBeenCalled();
        expect(chain.relayed).toHaveLength(1);
        expect(await call('/v1/purchases/status', { purchase_id: 'f'.repeat(64) })).toEqual({ status: 404, body: { error: 'purchase_not_found' } });
        expect(await call('/v1/purchases/status', { purchase_id: id, access_token: 'x' })).toEqual({ status: 400, body: { error: 'invalid_request' } });
    });

    it('isolates the transaction queue by signer and ignores a previous account’s alarm', async () => {
        const { env, call, chain, alarm } = setup();
        chain.statusUnavailable = true;
        expect((await call('/v1/purchases', (await purchase('buyer-8')).body)).status).toBe(202);
        expect(env.RELAYER_CONTROL!.idFromName).toHaveBeenCalledWith(`relayer:testnet:${RELAYER}`);
        chain.statusUnavailable = false;
        env.RELAYER_ACCOUNT_ID = 'new-relayer.testnet';
        await alarm();
        expect(chain.relayed).toHaveLength(0);
        env.RELAYER_ACCOUNT_ID = RELAYER;
        await alarm();
        expect(chain.relayed).toHaveLength(1);
    });

    it('relays an approved purchase from the alarm when the client stops asking, and drops it after a day', async () => {
        const { call, chain, values, alarm, alarms } = setup();
        chain.statusUnavailable = true;
        const pending = await call('/v1/purchases', (await purchase('buyer-8')).body);
        expect(pending.status).toBe(202);
        // A second purchase keeps the earliest alarm instead of moving it later.
        clock += 60_000;
        expect((await call('/v1/purchases', (await purchase('buyer-8', { nonce: '9' })).body)).status).toBe(202);
        expect(alarms).toHaveLength(1);
        chain.statusUnavailable = false;
        await alarm();
        const id = pending.body.purchaseId as string;
        expect(values.get(`purchase:${id}`)).toMatchObject({ state: 'submitted' });
        expect(chain.relayed).toHaveLength(2);
        clock += 25 * 60 * 60_000;
        await alarm();
        expect([...values.keys()].filter((key) => key.startsWith('purchase:') || key.startsWith('tx:relay:'))).toEqual([]);
    });

    it('expires a purchase whose signature is not confirmed in time, without starting the same bytes again', async () => {
        const { call, chain, values, alarm } = setup();
        chain.statusUnavailable = true;
        const message = (await purchaseMessage({ expiresAtMs: clock + 50 * 60_000 })).msg;
        const request = await purchase('buyer-9', { msg: message });
        const pending = await call('/v1/purchases', request.body);
        const id = pending.body.purchaseId as string;
        const signHash = (values.get(`tx:sign:${id}`) as { txHash: string }).txHash;
        clock += 11 * 60_000;
        await alarm();
        // The sign may have landed unseen; its hash is kept and the same bytes are not signed again.
        expect(values.get(`purchase:${id}`)).toMatchObject({ state: 'failed', error: 'approval_expired', retryable: false, signTxHash: signHash });
        expect(JSON.stringify([...values.entries()])).not.toContain('fatxn');
        expect(await call('/v1/purchases/status', { purchase_id: id })).toEqual({ status: 409, body: { error: 'approval_expired' } });
        chain.statusUnavailable = false;
        const sent = chain.sent.length;
        expect(await call('/v1/purchases', request.body)).toEqual({ status: 409, body: { error: 'approval_expired' } });
        expect(chain.sent).toHaveLength(sent);
        // A new approval has new bytes; the shared delegate nonce still lets only one of them execute.
        expect(await call('/v1/purchases', (await purchase('buyer-9', { msg: message, maxBlockHeight: '1101' })).body))
            .toMatchObject({ status: 200, body: { state: 'submitted' } });
    });

    it('does not relay once the message signatures are about to expire', async () => {
        const { call, chain } = setup();
        chain.statusUnavailable = true;
        const pending = await call('/v1/purchases', (await purchase('buyer-12', { msg: (await purchaseMessage({ expiresAtMs: clock + 3 * 60_000 })).msg })).body);
        expect(pending.status).toBe(202);
        clock += 3 * 60_000;
        chain.statusUnavailable = false;
        expect(await call('/v1/purchases/status', { purchase_id: pending.body.purchaseId })).toEqual({ status: 409, body: { error: 'signature_expired' } });
        expect(chain.relayed).toEqual([]);
    });

    it('uses a newer approval token when nothing was sent with the earlier one', async () => {
        const { call, chain, env } = setup({ RELAYER_MUTATIONS_ENABLED: 'false' });
        const request = await purchase('buyer-13');
        expect(await call('/v1/purchases', request.body)).toEqual({ status: 503, body: { error: 'mutations_disabled' } });
        env.RELAYER_MUTATIONS_ENABLED = 'true';
        const token = JSON.stringify({ ...JSON.parse(request.body.access_token), audience: 'renewed' });
        expect(await call('/v1/purchases', { ...request.body, access_token: token })).toMatchObject({ status: 200 });
        const sign = chain.sent.find((tx) => (tx.action.functionCall as Record<string, unknown> | undefined)?.methodName === 'sign')!;
        const args = JSON.parse(new TextDecoder().decode(Uint8Array.from((sign.action.functionCall as { args: ArrayLike<number> }).args)));
        expect(args.verify_payload).toBe(token);
    });

    it('charges the limits once for concurrent requests of one purchase', async () => {
        const { call, values } = setup();
        const request = await purchase('buyer-10');
        const results = await Promise.all([call('/v1/purchases', request.body), call('/v1/purchases', request.body)]);
        expect(results.map((result) => result.status)).toEqual([200, 200]);
        const day = new Date(clock).toISOString().slice(0, 10);
        expect(values.get(`count:${day}:purchases`)).toBe('1');
    });

    it('refuses an MPC signature that does not verify against the buyer key, and limits purchases per identity', async () => {
        const forged = setup();
        forged.chain.forgeMpc = true;
        const request = await purchase('buyer-3');
        expect(await forged.call('/v1/purchases', request.body)).toEqual({ status: 409, body: { error: 'approval_rejected' } });
        expect(forged.chain.relayed).toEqual([]);
        expect([...forged.values.keys()].some((key) => key.startsWith('tx:sign:'))).toBe(false);
        // The status route reports the same final answer instead of signing again.
        const sent = forged.chain.sent.length;
        const id = [...forged.values.keys()].find((key) => key.startsWith('purchase:'))!.slice('purchase:'.length);
        expect(await forged.call('/v1/purchases/status', { purchase_id: id })).toEqual({ status: 409, body: { error: 'approval_rejected' } });
        expect(forged.chain.sent).toHaveLength(sent);

        const limited = setup();
        for (const nonce of ['8', '9']) expect((await limited.call('/v1/purchases', (await purchase('buyer-4', { nonce })).body)).status).toBe(200);
        expect(await limited.call('/v1/purchases', (await purchase('buyer-4', { nonce: '10' })).body))
            .toEqual({ status: 429, body: { error: 'identity_limit_reached' } });
    });

    it('tells a missing access key apart from an unavailable RPC', async () => {
        const reply = (body: unknown) => createNearClient('https://rpc.test', async () => Response.json(body));
        const missing = { jsonrpc: '2.0', id: 1, error: { name: 'HANDLER_ERROR', cause: { name: 'UNKNOWN_ACCESS_KEY' } } };
        await expect(reply(missing).accessKey('a.testnet', 'ed25519:x')).rejects.toThrow('access_key_missing');
        await expect(reply({ jsonrpc: '2.0', id: 1, error: { name: 'INTERNAL_ERROR' } }).accessKey('a.testnet', 'ed25519:x')).rejects.toThrow('rpc_unavailable');
    });

    it('reports a missing NEAR Auth access key as an account that is not ready', async () => {
        const { call, chain } = setup();
        const near = chain as unknown as { userKeyMissing?: boolean };
        near.userKeyMissing = true;
        expect(await call('/v1/purchases', (await purchase('buyer-11')).body)).toEqual({ status: 409, body: { error: 'account_not_ready' } });
    });
});

describe('NEAR Auth uploads', () => {
    const hex = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
    const accountOfBuyer = (sub: string) => Array.from(buyer(sub).getPublicKey().data, (b) => b.toString(16).padStart(2, '0')).join('');
    const PROFILE_HASH = STREAM_PROFILE.profile_config_sha256;

    /** A `create_paid_job` message Market V2 would accept, in protocol key order; 2 GB costs 0.6 USDC. */
    function uploadMessage(overrides: Partial<Record<string, string>> = {}) {
        const uploadKey = KeyPair.fromRandom('ed25519').getPublicKey().toString();
        return JSON.stringify({
            action: 'create_paid_job', job_id: 'lp-0f8c2a4e-5b6d-4c7e-8f90-a1b2c3d4e5f6', title: 'Stüdyo kaydı', price_usdc: '5000000',
            expected_source_bytes: '2000000000', profile_id: 'paid-media-v1', profile_config_sha256: PROFILE_HASH,
            upload_public_key: uploadKey, upload_key_expires_at_ms: String(clock + DAY), ...overrides,
        });
    }

    async function upload(sub: string, overrides: { amount?: string; receiver?: string; msg?: string; tamper?: boolean } = {}) {
        const fields = {
            args: { receiver_id: overrides.receiver ?? MARKET, amount: overrides.amount ?? '5000000', msg: overrides.msg ?? uploadMessage() },
            nonce: '8', max_block_height: '1100',
        };
        const { uploadDelegate } = await import('./upload');
        const accountId = accountOfBuyer(sub);
        const { bytes } = uploadDelegate({ senderId: accountId, publicKey: buyer(sub).getPublicKey().toString(), usdcContractId: USDC, fields });
        const fatxn = Array.from(bytes);
        if (overrides.tamper) fatxn[fatxn.length - 40] ^= 1;
        return { body: { access_token: JSON.stringify({ sub, fatxn }), ...fields }, accountId, bytes, msg: JSON.parse(fields.args.msg) as Record<string, string> };
    }

    async function uploadKey(sub: string, overrides: Partial<{ job_id: string; new_public_key: string; expires_at_ms: string }> = {}) {
        const fields = {
            args: {
                job_id: 'lp-0f8c2a4e-5b6d-4c7e-8f90-a1b2c3d4e5f6', new_public_key: KeyPair.fromRandom('ed25519').getPublicKey().toString(),
                expires_at_ms: String(clock + DAY), ...overrides,
            },
            nonce: '9', max_block_height: '1100',
        };
        const { uploadKeyDelegate } = await import('./upload');
        const accountId = accountOfBuyer(sub);
        const { bytes } = uploadKeyDelegate({ senderId: accountId, publicKey: buyer(sub).getPublicKey().toString(), marketContractId: MARKET, fields });
        return { body: { access_token: JSON.stringify({ sub, fatxn: Array.from(bytes) }), ...fields }, accountId, bytes };
    }

    const authorizedJob = (creatorId: string, msg: Record<string, string>, amount = '5000000') => ({
        job_id: msg.job_id, creator_id: creatorId, profile_id: msg.profile_id, profile_config_sha256: msg.profile_config_sha256, title: msg.title,
        price_usdc: msg.price_usdc, expected_source_bytes: msg.expected_source_bytes, generation: 1, status: 'Authorized', created_at_ms: clock,
        published_at_ms: null, fee_asset: 'USDC', fee_amount: amount, fee_usd_micro: amount, upload_public_key: msg.upload_public_key,
        upload_key_expires_at_ms: msg.upload_key_expires_at_ms, fee_quote_hash: null,
    });

    it('signs the upload fee transfer through fast-auth and relays exactly the approved delegate', async () => {
        const { call, chain, values } = setup();
        const request = await upload('buyer-u1');
        const first = await call('/v1/uploads', request.body);
        expect(first).toMatchObject({ status: 200, body: { state: 'submitted', uploadId: await hex(request.bytes) } });
        expect(first.body).not.toHaveProperty('purchaseId');
        const sign = chain.sent.find((tx) => (tx.action.functionCall as Record<string, unknown> | undefined)?.methodName === 'sign')!;
        const signArgs = JSON.parse(new TextDecoder().decode(Uint8Array.from((sign.action.functionCall as { args: ArrayLike<number> }).args)));
        expect(signArgs).toMatchObject({ guard_id: `jwt#${ISSUER}`, algorithm: 'eddsa', sign_payload: Array.from(request.bytes) });
        expect(chain.sent.at(-1)!.receiverId).toBe(request.accountId);
        expect(Array.from(encodeDelegateAction(chain.relayed[0].delegateAction as never))).toEqual(Array.from(request.bytes));
        const relayed = chain.relayed[0].delegateAction as { receiverId: string; actions: { functionCall: { methodName: string; gas: bigint; deposit: bigint } }[] };
        expect(relayed.receiverId).toBe(USDC);
        expect(relayed.actions[0].functionCall).toMatchObject({ methodName: 'ft_transfer_call', gas: 100_000_000_000_000n, deposit: 1n });
        expect(JSON.stringify([...values.values()])).not.toContain('fatxn');
        const sentBefore = chain.sent.length;
        const expected = { status: 200, body: { uploadId: first.body.uploadId, state: 'submitted', txHash: chain.sent.at(-1)!.hash } };
        expect(await call('/v1/uploads', request.body)).toEqual(expected);
        expect(await call('/v1/uploads/status', { upload_id: first.body.uploadId })).toEqual(expected);
        // Upload records are not purchases.
        expect(await call('/v1/purchases/status', { purchase_id: first.body.uploadId })).toEqual({ status: 404, body: { error: 'purchase_not_found' } });
        expect(chain.sent).toHaveLength(sentBefore);
    });

    it('requires the same upload price as the upgraded 261215 Market', async () => {
        const receiver = 'v2-market-261215.youtick-dev-v3.testnet';
        const { call, chain } = setup({ MARKET_V2_CONTRACT_ID: receiver });
        const msg = uploadMessage({ expected_source_bytes: '6589339' });
        for (const amount of ['500000', '4999999', '5000001']) {
            const wrong = await upload('buyer-u2', { receiver, msg, amount });
            expect(await call('/v1/uploads', wrong.body)).toEqual({ status: 409, body: { error: 'fee_mismatch' } });
        }
        expect(chain.relayed).toEqual([]);
        const paid = await upload('buyer-u2', { receiver, msg, amount: '5000000' });
        expect((await call('/v1/uploads', paid.body)).status).toBe(200);
    });

    it('refuses before signing an upload Market V2 would refund or reject', async () => {
        const { call, chain } = setup();
        const creator = accountOfBuyer('buyer-u2');
        const base = await upload('buyer-u2');
        const expired = uploadMessage({ upload_key_expires_at_ms: String(clock + 30_000) });
        const longTitle = uploadMessage({ title: 'ş'.repeat(101) });
        // Market V2 rejects the provider-named V1 profile id.
        const v1Profile = uploadMessage({ profile_id: 'paid-media-livepeer-v1' });
        const unordered = JSON.stringify({ job_id: base.msg.job_id, ...base.msg });
        const cases: [Parameters<typeof upload>[1], number, string][] = [
            [{ receiver: 'other-market.testnet' }, 400, 'invalid_request'],
            [{ msg: JSON.stringify({ action: 'buy_ticket_v2', publication_id: 'job-001' }) }, 400, 'invalid_request'],
            [{ tamper: true }, 400, 'approval_mismatch'],
            [{ amount: '500000' }, 409, 'fee_mismatch'],
            [{ msg: expired }, 409, 'upload_key_expired'],
            [{ msg: longTitle }, 400, 'upload_invalid'],
            [{ msg: v1Profile }, 400, 'upload_invalid'],
            [{ msg: unordered }, 400, 'upload_invalid'],
        ];
        for (const [overrides, status, error] of cases) {
            expect(await call('/v1/uploads', (await upload('buyer-u2', overrides)).body)).toEqual({ status, body: { error } });
        }
        chain.usdcBalance = '599999';
        expect(await call('/v1/uploads', base.body)).toEqual({ status: 409, body: { error: 'insufficient_balance' } });
        chain.usdcBalance = '100000000';
        chain.purchasesPaused = true;
        expect(await call('/v1/uploads', base.body)).toEqual({ status: 503, body: { error: 'uploads_paused' } });
        chain.purchasesPaused = false;
        chain.beta = { ends_at_ms: String(clock + DAY), closed_at_ms: null };
        expect(await call('/v1/uploads', base.body)).toEqual({ status: 409, body: { error: 'quote_required' } });
        chain.beta = null;
        chain.mediaJobs.set(base.msg.job_id, authorizedJob(creator, base.msg));
        expect(await call('/v1/uploads', base.body)).toEqual({ status: 409, body: { error: 'job_exists' } });
        chain.mediaJobs.set(base.msg.job_id, { ...authorizedJob(creator, base.msg), title: 'other' });
        expect(await call('/v1/uploads', base.body)).toEqual({ status: 409, body: { error: 'job_conflict' } });
        chain.mediaJobs.set(base.msg.job_id, authorizedJob(accountOfBuyer('buyer-u3'), base.msg));
        expect(await call('/v1/uploads', base.body)).toEqual({ status: 409, body: { error: 'job_conflict' } });
        expect(chain.sent).toEqual([]);
    });

    it('refuses a profile hash outside UPLOAD_PROFILE_HASH_ALLOWLIST before signing, and allows a listed one (M2-G7)', async () => {
        const STREAM_HASH = PROFILE_HASH;
        const { call, chain } = setup({ UPLOAD_PROFILE_HASH_ALLOWLIST: ` ${STREAM_HASH} , ${'b'.repeat(64)}` });
        // A retired descriptor cannot be funded.
        expect(await call('/v1/uploads', (await upload('buyer-p1', { msg: uploadMessage({ profile_config_sha256: '96197f502ab9777df0e1c1360803461c3f7e2809495ad575bfe338bc69f5bf77' }) })).body)).toEqual({ status: 400, body: { error: 'profile_not_allowed' } });
        expect(chain.sent).toEqual([]);
        const listed = await upload('buyer-p1', { msg: uploadMessage({ profile_config_sha256: STREAM_HASH }) });
        expect(await call('/v1/uploads', listed.body)).toMatchObject({ status: 200, body: { state: 'submitted' } });
        // A malformed message is still upload_invalid, whatever the allowlist says.
        expect(await call('/v1/uploads', (await upload('buyer-p2', { msg: uploadMessage({ profile_config_sha256: 'A'.repeat(64) }) })).body))
            .toEqual({ status: 400, body: { error: 'upload_invalid' } });
    });

    it('refuses every non-Stream profile before signing even without a restrictive allowlist', async () => {
        for (const value of [undefined, '', ' , ', 'c'.repeat(64)]) {
            const { call, chain } = setup({ UPLOAD_PROFILE_HASH_ALLOWLIST: value });
            const any = await upload('buyer-p3', { msg: uploadMessage({ profile_config_sha256: 'c'.repeat(64) }) });
            expect(await call('/v1/uploads', any.body)).toEqual({ status: 400, body: { error: 'profile_not_allowed' } });
            expect(chain.sent).toEqual([]);
        }
    });

    it('closes uploads, and only uploads, for a malformed UPLOAD_PROFILE_HASH_ALLOWLIST instead of allowing every hash (M2-G7)', async () => {
        for (const value of ['a'.repeat(63), 'A'.repeat(64), `${'a'.repeat(64)};${'b'.repeat(64)}`, `${'a'.repeat(64)},nope`]) {
            const { call, chain } = setup({ UPLOAD_PROFILE_HASH_ALLOWLIST: value });
            expect(await call('/v1/uploads', (await upload('buyer-p4')).body)).toEqual({ status: 503, body: { error: 'uploads_misconfigured' } });
            expect(chain.sent).toEqual([]);
            // The rest of the relayer still answers (not relayer_disabled).
            expect((await call('/v1/uploads/status', { upload_id: 'd'.repeat(64) })).body).not.toEqual({ error: 'relayer_disabled' });
            expect((await call('/v1/uploads/status', { upload_id: 'd'.repeat(64) })).status).not.toBe(503);
        }
    });

    it('limits uploads per identity and per day, apart from purchases', async () => {
        const { call, chain } = setup();
        expect((await call('/v1/uploads', (await upload('buyer-u4', { msg: uploadMessage({ job_id: 'job-a' }) })).body)).status).toBe(200);
        expect((await call('/v1/uploads', (await upload('buyer-u4', { msg: uploadMessage({ job_id: 'job-b' }) })).body)).status).toBe(200);
        expect(await call('/v1/uploads', (await upload('buyer-u4', { msg: uploadMessage({ job_id: 'job-c' }) })).body))
            .toEqual({ status: 429, body: { error: 'identity_limit_reached' } });
        // Purchases have their own counter.
        expect(chain.relayed).toHaveLength(2);
        expect((await call('/v1/uploads', (await upload('buyer-u5', { msg: uploadMessage({ job_id: 'job-d' }) })).body)).status).toBe(200);
        expect((await call('/v1/uploads', (await upload('buyer-u6', { msg: uploadMessage({ job_id: 'job-e' }) })).body)).status).toBe(200);
        expect(await call('/v1/uploads', (await upload('buyer-u7', { msg: uploadMessage({ job_id: 'job-f' }) })).body))
            .toEqual({ status: 429, body: { error: 'daily_limit_reached' } });
    });

    it('relays replace_upload_key for the creator of an authorized job only', async () => {
        const { call, chain } = setup();
        const creator = accountOfBuyer('buyer-u8');
        const request = await uploadKey('buyer-u8');
        expect(await call('/v1/upload-keys', request.body)).toEqual({ status: 404, body: { error: 'job_not_found' } });
        const retired = authorizedJob(creator, JSON.parse(uploadMessage()) as Record<string, string>);
        chain.mediaJobs.set(request.body.args.job_id, { ...retired, profile_config_sha256: '0'.repeat(64) });
        expect(await call('/v1/upload-keys', request.body)).toEqual({ status: 400, body: { error: 'profile_not_allowed' } });
        expect(chain.sent).toEqual([]);
        chain.mediaJobs.set(request.body.args.job_id, authorizedJob(accountOfBuyer('buyer-u9'), JSON.parse(uploadMessage()) as Record<string, string>));
        expect(await call('/v1/upload-keys', request.body)).toEqual({ status: 409, body: { error: 'job_conflict' } });
        chain.mediaJobs.set(request.body.args.job_id, { ...authorizedJob(creator, JSON.parse(uploadMessage()) as Record<string, string>), status: 'Published' });
        expect(await call('/v1/upload-keys', request.body)).toEqual({ status: 409, body: { error: 'job_published' } });
        chain.mediaJobs.set(request.body.args.job_id, authorizedJob(creator, JSON.parse(uploadMessage()) as Record<string, string>));
        expect(await call('/v1/upload-keys', (await uploadKey('buyer-u8', { expires_at_ms: String(clock + 1_000) })).body))
            .toEqual({ status: 409, body: { error: 'upload_key_expired' } });
        expect(chain.sent).toEqual([]);
        const first = await call('/v1/upload-keys', request.body);
        expect(first).toMatchObject({ status: 200, body: { state: 'submitted', uploadId: await hex(request.bytes) } });
        expect(Array.from(encodeDelegateAction(chain.relayed[0].delegateAction as never))).toEqual(Array.from(request.bytes));
        const relayed = chain.relayed[0].delegateAction as { receiverId: string; actions: { functionCall: { methodName: string; deposit: bigint } }[] };
        expect(relayed.receiverId).toBe(MARKET);
        expect(relayed.actions[0].functionCall).toMatchObject({ methodName: 'replace_upload_key', deposit: 0n });
        expect(await call('/v1/uploads/status', { upload_id: first.body.uploadId })).toMatchObject({ status: 200, body: { state: 'submitted' } });
        // A key replacement shares the identity's upload counter.
        expect((await call('/v1/uploads', (await upload('buyer-u8', { msg: uploadMessage({ job_id: 'job-g' }) })).body)).status).toBe(200);
        expect(await call('/v1/uploads', (await upload('buyer-u8', { msg: uploadMessage({ job_id: 'job-h' }) })).body))
            .toEqual({ status: 429, body: { error: 'identity_limit_reached' } });
    });
});

describe('transaction outbox', () => {
    it('reconciles a lost broadcast by resending the same signed transaction, never a new signature', async () => {
        const { call, chain } = setup();
        chain.dropSends = true;
        expect(await call('/v1/accounts', { id_token: 'fan' })).toMatchObject({ status: 202, body: { ready: false } });
        const first = chain.sent[0];
        // Still within the in-flight window: no resend.
        expect((await call('/v1/accounts', { id_token: 'fan' })).status).toBe(202);
        expect(new Set(chain.sent.map((tx) => tx.hash))).toEqual(new Set([first.hash]));
        chain.dropSends = false;
        clock += 60_000;
        expect((await call('/v1/accounts', { id_token: 'fan' })).body).toMatchObject({ ready: true });
        expect(chain.sent.filter((tx) => kind(tx) === 'transfer').every((tx) => tx.hash === first.hash)).toBe(true);
        expect(chain.accounts.size).toBe(1);
    });

    it('signs again only when the transaction can no longer land', async () => {
        const { call, chain } = setup();
        chain.dropSends = true;
        await call('/v1/accounts', { id_token: 'fan' });
        const first = chain.sent[0];
        chain.keyNonce = first.nonce + 3n;
        clock += 60_000;
        expect((await call('/v1/accounts', { id_token: 'fan' })).status).toBe(202);
        expect(chain.sent.every((tx) => tx.hash === first.hash)).toBe(true);
        chain.dropSends = false;
        clock += 4 * 60_000;
        expect((await call('/v1/accounts', { id_token: 'fan' })).body).toMatchObject({ ready: true });
        const transfers = chain.sent.filter((tx) => kind(tx) === 'transfer');
        expect(transfers.at(-1)!.hash).not.toBe(first.hash);
        expect(transfers.at(-1)!.nonce).toBeGreaterThan(first.nonce + 3n);
    });

    it('signs once more after a validation-time nonce rejection', async () => {
        const { call, chain } = setup();
        chain.rejectNextWithInvalidNonce = true;
        expect((await call('/v1/accounts', { id_token: 'fan' })).body).toMatchObject({ ready: true });
        expect(chain.sent[0].nonce).toBe(16n);
    });

    it('never pays an invite twice when the status RPC fails after the transfer landed', async () => {
        const { call, admin, chain } = setup();
        const code = String((await admin('/internal/invites', { amount_usdc_micro: '5000000' })).body.code);
        await call('/v1/accounts', { id_token: 'creator' });
        await call('/v1/accounts', { id_token: 'other' });
        chain.statusUnavailable = true;
        expect((await call('/v1/invites/redeem', { id_token: 'creator', code })).status).toBe(202);
        clock += 30 * 60_000;
        expect((await call('/v1/invites/redeem', { id_token: 'creator', code })).status).toBe(202);
        expect(await call('/v1/invites/redeem', { id_token: 'other', code })).toEqual({ status: 409, body: { error: 'invite_unavailable' } });
        expect(chain.usdcTransfers).toHaveLength(1);
        chain.statusUnavailable = false;
        expect((await call('/v1/invites/redeem', { id_token: 'creator', code })).body).toMatchObject({ paid: true });
        expect(chain.usdcTransfers).toHaveLength(1);
    });

    it('hands an invite transfer the chain does not know to manual review instead of signing again', async () => {
        const { call, admin, chain } = setup();
        const code = String((await admin('/internal/invites', { amount_usdc_micro: '5000000' })).body.code);
        await call('/v1/accounts', { id_token: 'creator' });
        chain.dropSends = true;
        expect((await call('/v1/invites/redeem', { id_token: 'creator', code })).status).toBe(202);
        const transfer = chain.sent.at(-1)!;
        chain.keyNonce = transfer.nonce + 1n;
        clock += 10 * 60_000;
        expect(await call('/v1/invites/redeem', { id_token: 'creator', code })).toEqual({ status: 503, body: { error: 'tx_needs_review' } });
        expect(chain.sent.filter((tx) => (tx.action.functionCall as Record<string, unknown> | undefined)?.methodName === 'ft_transfer'))
            .toHaveLength(1);
    });

    it('signs again when the resend reports an expired block hash', async () => {
        const { call, chain } = setup();
        chain.dropSends = true;
        await call('/v1/accounts', { id_token: 'fan' });
        const first = chain.sent[0];
        chain.dropSends = false;
        chain.expireResends = true;
        clock += 60_000;
        expect((await call('/v1/accounts', { id_token: 'fan' })).body).toMatchObject({ ready: true });
        const transfers = chain.sent.filter((tx) => kind(tx) === 'transfer');
        expect(new Set(transfers.map((tx) => tx.hash)).size).toBe(2);
        expect(transfers.at(-1)!.hash).not.toBe(first.hash);
        expect(chain.accounts.size).toBe(1);
    });

    it('settles funding from chain state instead of signing again when the account already exists', async () => {
        const { call, chain } = setup();
        chain.dropSends = true;
        await call('/v1/accounts', { id_token: 'fan' });
        chain.keyNonce = chain.sent[0].nonce + 1n;
        chain.accounts.add(await accountOf('fan'));
        chain.dropSends = false;
        clock += 10 * 60_000;
        expect((await call('/v1/accounts', { id_token: 'fan' })).body).toMatchObject({ ready: true });
        expect(chain.sent.filter((tx) => kind(tx) === 'transfer')).toHaveLength(1);
    });

    it('keeps no id_token after a failed CKD request and strips it from stale ones', async () => {
        const { call, chain, values, control } = setup();
        chain.failMethod = 'request_key';
        const nonce = await ckdGateNonce(GATE, PK1, PK2);
        expect((await call('/v1/ckd', { gate_account_id: GATE, args: { jwt: `fan|${nonce}`, app_public_key: { pk1: PK1, pk2: PK2 } } })).status).toBe(502);
        expect(JSON.stringify([...values.entries()])).not.toContain(nonce.slice(0, 20) + '"');
        expect([...values.keys()].filter((key) => key.startsWith('tx:ckd:'))).toEqual([]);
        expect(values.has(`ckd-done:${nonce}`)).toBe(true);

        chain.failMethod = '';
        chain.statusUnavailable = true;
        const pk1 = `bls12381g1:${'4'.repeat(66)}`;
        const pending = await ckdGateNonce(GATE, pk1, PK2);
        expect((await call('/v1/ckd', { gate_account_id: GATE, args: { jwt: `fan|${pending}`, app_public_key: { pk1, pk2: PK2 } } })).status).toBe(202);
        const legacy = values.get(`tx:ckd:${pending}`) as Record<string, unknown>;
        expect(legacy.signedTxBase64).toBeUndefined();
        values.set(`tx:ckd:${pending}`, { ...legacy, signedTxBase64: 'old-fixture' });
        clock += 11 * 60_000;
        await control.alarm();
        expect(values.has(`tx:ckd:${pending}`)).toBe(false);
        expect(values.get(`ckd-done:${pending}`)).toEqual({ atMs: clock, txHash: legacy.txHash });
    });

    it('stores no raw subject or id_token outside in-flight CKD transactions', async () => {
        const { call, values } = setup();
        await call('/v1/accounts', { id_token: 'secret-subject-42' });
        expect(JSON.stringify([...values.entries()])).not.toContain('secret-subject');
        expect([...values.keys()]).toContain(`identity:${await identityHash({ iss: ISSUER, sub: 'secret-subject-42' })}`);
    });
});

describe('device links', () => {
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
    const hex = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)), (b) => b.toString(16).padStart(2, '0')).join('');
    const CERT = 'cd'.repeat(32);
    const day = () => new Date(clock).toISOString().slice(0, 10);
    /** A device key the Bridge would play: 43-44 base58 characters, as apps/web `loadDeviceKey` makes. */
    const sessionKey = (): string => {
        const key = KeyPair.fromRandom('ed25519').getPublicKey().toString();
        return key.length >= 'ed25519:'.length + 43 ? key : sessionKey();
    };
    const device = (session: string, authorizedAtMs: number): TicketDevice => ({
        session_public_key: session, certificate_sha256: CERT, authorized_at_ms: String(authorizedAtMs), expires_at_ms: String(authorizedAtMs + 30 * DAY),
    });
    /** A canonical 32-byte key of 42 base58 characters, which the Bridge would never play. */
    const shortKey = (): string => {
        const raw = crypto.getRandomValues(new Uint8Array(32));
        raw.set([0, 0, 0]);
        const key = `ed25519:${baseEncode(raw)}`;
        return key.length === 'ed25519:'.length + 42 ? key : shortKey();
    };
    // Device protocol tests start with a signed-in browser. Session issuance is tested through /v1/ckd below.
    const deviceSetup = (overrides: Partial<Env> = {}) => {
        const h = setup({ DAILY_DEVICE_LIMIT: '5', TICKET_DAILY_DEVICE_LIMIT: '3', ...overrides });
        const fixtureSession = async (session: string) => {
            const device = await hex(new TextEncoder().encode(session));
            const hash = await hex(new TextEncoder().encode(device));
            const scope = await accountOf('fixture|' + device);
            if (!h.values.has('session:login:' + hash)) h.values.set('session:login:' + hash, { viewer: 'fixture', scope, startedAtMs: clock });
            return { device, hash };
        };
        const call: typeof h.call = async (path, body, headers) => {
            if (path !== '/v1/devices' && path !== '/v1/devices/revoke') return h.call(path, body, headers);
            const fields = body as Record<string, unknown>;
            const session = await fixtureSession(path === '/v1/devices' ? String(fields.session_public_key) : 'desktop');
            return h.call(path, { ...fields, device_session: session.device }, headers);
        };
        return { ...h, call, fixtureSession };
    };
    const addDevices = (chain: ReturnType<typeof setup>['chain']) =>
        chain.sent.filter((tx) => (tx.action.functionCall as { methodName?: string } | undefined)?.methodName === 'add_device');

    /** A purchased ticket on chain whose purchase device was linked a day ago. */
    async function ticketOnChain(chain: ReturnType<typeof setup>['chain'], overrides: Partial<TicketView> = {}) {
        const ticket = KeyPair.fromRandom('ed25519');
        const ticketId = await hex(ticket.getPublicKey().data);
        const view: TicketView = {
            ticket_id: ticketId, ticket_public_key: ticket.getPublicKey().toString(), publication_id: 'job-001', status: 'purchased',
            device_epoch: 0, devices: [device(sessionKey(), clock - DAY)], ...overrides,
        };
        chain.ticketViews.set(ticketId, view);
        return { ticket, ticketId, view };
    }

    /** `add_device` arguments signed by the ticket key, as apps/web `buildAddDeviceArgs` builds them. */
    function linkArgs(ticket: KeyPair, ticketId: string, overrides: {
        session?: string; epoch?: string; expiresAtMs?: number; action?: string; contract?: string;
    } = {}) {
        const session = overrides.session ?? sessionKey();
        const epoch = overrides.epoch ?? '0';
        const expires = String(overrides.expiresAtMs ?? clock + 10 * 60_000);
        const message = ['youtick.market-v2.ticket-sig.v1', 'testnet', overrides.contract ?? MARKET, overrides.action ?? 'add_device', ticketId, expires,
            session, CERT, epoch].join('\n');
        return {
            ticket_id: ticketId, session_public_key: session, certificate_sha256: CERT, device_epoch: epoch, expires_at_ms: expires,
            signature: b64(ticket.sign(new TextEncoder().encode(message)).signature),
        };
    }

    function revokeArgs(ticket: KeyPair, ticketId: string, session: string) {
        const expires = String(clock + 600_000);
        const message = ['youtick.market-v2.ticket-sig.v1', 'testnet', MARKET, 'revoke_device', ticketId, expires, session, '0'].join('\n');
        return { ticket_id: ticketId, session_public_key: session, device_epoch: '0', expires_at_ms: expires,
            signature: b64(ticket.sign(new TextEncoder().encode(message)).signature) };
    }

    it('keeps a signed-in browser active but rejects a new link after five minutes', async () => {
        const { chain, call, fixtureSession } = deviceSetup();
        const { ticket, ticketId } = await ticketOnChain(chain);
        const session = sessionKey();
        const { device } = await fixtureSession(session);
        clock += 300_000;
        expect((await call('/v1/devices/session', { device_session: device })).status).toBe(200);
        expect((await call('/v1/devices', linkArgs(ticket, ticketId, { session }))).status).toBe(401);
        expect(chain.sent).toHaveLength(0);
    });

    it.each(['nonce lookup', 'nonce retry', 'renewal expiry'])('checks freshness after a delayed %s', async phase => {
        const { chain, call, near, fixtureSession } = deviceSetup();
        const session = sessionKey();
        const { ticket, ticketId } = await ticketOnChain(chain, {
            devices: phase === 'renewal expiry' ? [device(session, clock - 30 * DAY + 301_000)] : [],
        });
        await fixtureSession(session);
        clock += 299_000;
        const args = linkArgs(ticket, ticketId, { session });
        for (const extra of [{ listed: true }, { renewal: true }]) {
            expect((await call('/v1/devices', { ...args, ...extra })).status).toBe(400);
        }
        const accessKey = near.accessKey;
        chain.rejectNextWithInvalidNonce = phase === 'nonce retry';
        near.accessKey = async (...args) => {
            if (!chain.rejectNextWithInvalidNonce) clock += 3_000;
            return accessKey(...args);
        };
        expect((await call('/v1/devices', args)).status).toBe(401);
        expect(addDevices(chain)).toHaveLength(0);
    });

    it('does not relay a new epoch link with a ticket signature alone after removal', async () => {
        const { call, chain } = setup({ DAILY_DEVICE_LIMIT: '5', TICKET_DAILY_DEVICE_LIMIT: '3' });
        const { ticket, ticketId } = await ticketOnChain(chain, { device_epoch: 1, devices: [] });
        const response = await call('/v1/devices', linkArgs(ticket, ticketId, { epoch: '1' }));
        expect(response.status).toBe(401);
        expect(chain.sent).toHaveLength(0);
    });

    it('ends every login on the removed browser for this viewer and rejects a fresh ticket signature until sign-in', async () => {
        const { call, chain, values } = setup({ DAILY_DEVICE_LIMIT: '5', TICKET_DAILY_DEVICE_LIMIT: '4', IDENTITY_DAILY_CKD_LIMIT: '5' });
        const phone = sessionKey();
        const mac = sessionKey();
        const { ticket, ticketId, view } = await ticketOnChain(chain, { devices: [device(mac, clock), device(phone, clock)] });
        let next = 1;
        const login = async (sub: string, browser: string) => {
            const pk1 = 'bls12381g1:' + String(++next).repeat(66);
            const nonce = await ckdGateNonce(GATE, pk1, PK2);
            const args = { jwt: sub + '|' + nonce, app_public_key: { pk1, pk2: PK2 } };
            const result = await call('/v1/ckd', { gate_account_id: GATE, args, device_key_hash: await hex(new TextEncoder().encode(browser)) });
            expect(result.status).toBe(200);
            expect(result.body.device_session).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));
            return result.body.device_session as string;
        };
        const active = (session: string) => call('/v1/devices/session', { device_session: session });
        const left = await login('viewer', phone);
        const right = await login('viewer', phone);
        const other = await login('other', phone);
        const desktop = await login('viewer', mac);
        expect((await active(left)).status).toBe(200);
        expect(JSON.stringify([...values])).not.toContain(left);
        expect(JSON.stringify([...values])).not.toContain(phone);
        clock += 1000;
        const remove = { ...revokeArgs(ticket, ticketId, phone), device_session: desktop };
        expect((await call('/v1/devices/revoke', remove)).status).toBe(200);
        expect(view.device_epoch).toBe(1);
        const link = linkArgs(ticket, ticketId, { session: phone, epoch: '1' });
        for (const old of [left, right]) {
            expect(await active(old)).toEqual({ status: 401, body: { error: 'device_session_revoked' } });
            expect((await call('/v1/devices', { ...link, device_session: old })).status).toBe(401);
        }
        expect((await active(other)).status).toBe(200);
        expect((await active(desktop)).status).toBe(200);
        expect((await call('/v1/devices', { ...link, device_session: other })).status).toBe(401);
        expect((await call('/v1/devices', link)).status).toBe(401);
        expect((await call('/v1/devices', { ...link, device_session: desktop })).status).toBe(401);
        expect(addDevices(chain)).toHaveLength(0);
        clock += 1000;
        const fresh = await login('viewer', phone);
        expect((await call('/v1/devices', { ...link, device_session: fresh })).status).toBe(200);
        expect((await active(left)).status).toBe(401);
        expect(addDevices(chain)).toHaveLength(1);
        expect(view.devices).toHaveLength(2);
        const action = addDevices(chain)[0].action.functionCall as { args: ArrayLike<number> };
        expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(action.args)))).toEqual(link);
    });

    it('resolves an abandoned removal before handing out another private session', async () => {
        const secret = '81'.repeat(32);
        const fingerprint = await hex(new Uint8Array(32).fill(0x81));
        const { call, chain, near } = setup({ PRIVATE_LOGIN_ENABLED: 'true', root: secret,
            DAILY_DEVICE_LIMIT: '5', TICKET_DAILY_DEVICE_LIMIT: '4' });
        const phone = sessionKey();
        const login = async (browser: string, byte: string) => {
            const verifier = byte.repeat(64);
            const device = await accountOf(browser);
            const nonce = await privateNonce({ network: 'testnet', market: MARKET, origin: ORIGIN, fingerprint, verifier, device });
            return call('/v1/private-login', { id_token: 'viewer|' + nonce, device_key_hash: device, fingerprint, verifier, invite: false });
        };
        const desktop = await login(sessionKey(), '1');
        const { ticket, ticketId } = await ticketOnChain(chain, { devices: [device(phone, clock)] });
        const view = near.view;
        chain.beforeSend = () => { near.view = async () => { throw new Error('rpc_unavailable'); }; };
        await call('/v1/devices/revoke', { ...revokeArgs(ticket, ticketId, phone), device_session: desktop.body.device_session });
        chain.beforeSend = () => undefined;
        near.view = view;
        clock += 2000;
        // Proof issued before the final cutoff must not create a seemingly usable login.
        expect((await login(phone, '2')).status).toBe(401);
        clock += 2000;
        const fresh = await login(phone, '3');
        expect(fresh.status).toBe(200);
        const link = linkArgs(ticket, ticketId, { session: phone, epoch: '1' });
        expect((await call('/v1/devices', { ...link, device_session: fresh.body.device_session })).status).toBe(200);
        expect(chain.sent).toHaveLength(2);
    });

    it('only lets the initiating self-removal finish existing tickets, never later links', async () => {
        const { call, chain } = setup({ DAILY_DEVICE_LIMIT: '5', TICKET_DAILY_DEVICE_LIMIT: '4' });
        const phone = sessionKey();
        const login = async (pk1: string) => {
            const nonce = await ckdGateNonce(GATE, pk1, PK2);
            const result = await call('/v1/ckd', { gate_account_id: GATE, device_key_hash: await accountOf(phone),
                args: { jwt: 'fan|' + nonce, app_public_key: { pk1, pk2: PK2 } } });
            expect(result.status).toBe(200);
            return result.body.device_session as string;
        };
        const old = await login(PK1);
        const remove = async (linkedAt: number) => {
            const { ticket, ticketId } = await ticketOnChain(chain, { devices: [device(phone, linkedAt)] });
            return call('/v1/devices/revoke', { ...revokeArgs(ticket, ticketId, phone), device_session: old });
        };
        const first = clock;
        chain.failMethod = 'revoke_device';
        expect((await remove(first)).status).toBe(502);
        expect((await call('/v1/devices/session', { device_session: old })).status).toBe(200);
        chain.failMethod = '';
        clock += 1000;
        expect((await remove(first)).status).toBe(200);
        expect((await call('/v1/devices/session', { device_session: old })).status).toBe(401);
        clock += 2000;
        const fresh = await login('bls12381g1:' + '4'.repeat(66));
        expect((await remove(first)).status).toBe(200);
        expect((await call('/v1/devices/session', { device_session: fresh })).status).toBe(200);
        expect((await remove(clock)).status).toBe(401);
        clock += 601_000;
        expect((await remove(first)).status).toBe(401);
    });

    it('rejects delayed and pending sign-ins started before removal and keeps the browser binding on polls', async () => {
        const { chain, call, verify } = setup({ DAILY_DEVICE_LIMIT: '5', TICKET_DAILY_DEVICE_LIMIT: '3', IDENTITY_DAILY_CKD_LIMIT: '5' });
        const phone = sessionKey();
        const request = async (pk1: string, browser: string) => ({
            gate_account_id: GATE, device_key_hash: await accountOf(browser),
            args: { jwt: 'fan|' + await ckdGateNonce(GATE, pk1, PK2), app_public_key: { pk1, pk2: PK2 } },
        });
        const auth = await call('/v1/ckd', await request(PK1, sessionKey()));
        const pending = await request('bls12381g1:' + '4'.repeat(66), phone);
        const delayed = await request('bls12381g1:' + '5'.repeat(66), phone);
        const earlier = await verify(delayed.args.jwt);
        chain.statusUnavailable = true;
        expect((await call('/v1/ckd', pending)).status).toBe(202);
        chain.statusUnavailable = false;
        const { ticket, ticketId } = await ticketOnChain(chain, { devices: [device(phone, clock)] });
        clock += 2000;
        expect((await call('/v1/devices/revoke', { ...revokeArgs(ticket, ticketId, phone), device_session: auth.body.device_session })).status).toBe(200);
        clock += 2000;
        expect((await call('/v1/ckd', { ...pending, device_key_hash: '0'.repeat(64) })).status).toBe(409);
        expect((await call('/v1/ckd', pending)).status).toBe(401);
        verify.mockResolvedValueOnce({ ...earlier, iat: undefined });
        expect((await call('/v1/ckd', delayed)).status).toBe(401);
        verify.mockResolvedValueOnce(earlier);
        expect((await call('/v1/ckd', delayed)).status).toBe(401);
    });

    it('requires a scoped removal signature and refuses stale, altered or cross-action requests before spending gas', async () => {
        const { call, chain } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        const target = view.devices[0].session_public_key;
        const args = revokeArgs(ticket, ticketId, target);
        const path = '/v1/devices/revoke';
        expect((await call(path, linkArgs(ticket, ticketId))).status).toBe(400);
        expect((await call('/v1/devices', args)).status).toBe(400);
        expect((await call(path, { ...args, session_public_key: sessionKey() })).status).toBe(400);
        expect((await call(path, { ...args, signature: linkArgs(ticket, ticketId, { session: target }).signature })).status).toBe(400);
        expect((await call(path, revokeArgs(KeyPair.fromRandom('ed25519'), ticketId, target))).status).toBe(400);
        view.device_epoch++;
        expect(await call(path, args)).toMatchObject({ status: 409, body: { error: 'device_epoch_stale' } });
        expect((await setup().call(path, args)).status).toBe(503);
        expect(chain.sent).toHaveLength(0);
    });

    it('reports a concurrent removal as completed only after the device is absent at a newer epoch', async () => {
        const { call, chain } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        const args = revokeArgs(ticket, ticketId, view.devices[0].session_public_key);
        chain.beforeSend = () => { view.device_epoch++; view.devices = []; };
        const reply = await call('/v1/devices/revoke', args);
        expect(reply).toMatchObject({ status: 200, body: { state: 'removed', txHash: null } });
        expect(await call('/v1/devices/status', { device_request_id: reply.body.deviceRequestId })).toEqual(reply);
        expect(chain.sent).toHaveLength(1);
    });

    it('charges removals to the existing device limits and leaves other sessions alone', async () => {
        const { call, chain } = deviceSetup({ TICKET_DAILY_DEVICE_LIMIT: '1' });
        const keep = sessionKey();
        const remove = sessionKey();
        const { ticket, ticketId, view } = await ticketOnChain(chain, { devices: [device(keep, clock), device(remove, clock)] });
        expect((await call('/v1/devices/revoke', revokeArgs(ticket, ticketId, remove))).status).toBe(200);
        expect(view.devices.map(entry => entry.session_public_key)).toEqual([keep]);
        expect(await call('/v1/devices', linkArgs(ticket, ticketId, { epoch: '1' }))).toMatchObject({ status: 429 });
        expect(chain.sent).toHaveLength(1);
    });

    it('does not retry a pending link on another ticket after this browser was removed', async () => {
        const { call, chain } = deviceSetup();
        const phone = sessionKey();
        const first = await ticketOnChain(chain, { devices: [device(phone, clock - DAY)] });
        const second = await ticketOnChain(chain, { devices: [] });
        chain.dropSends = true;
        const pending = await call('/v1/devices', linkArgs(second.ticket, second.ticketId, { session: phone }));
        expect(pending.status).toBe(202);
        chain.dropSends = false;
        clock += 1000;
        expect((await call('/v1/devices/revoke', revokeArgs(first.ticket, first.ticketId, phone))).status).toBe(200);
        clock += 4 * 60_000;
        const status = await call('/v1/devices/status', { device_request_id: pending.body.deviceRequestId });
        expect(status).toEqual({ status: 401, body: { error: 'device_session_revoked' } });
        expect(addDevices(chain)).toHaveLength(1);
        expect(second.view.devices).toHaveLength(0);
    });

    it('retries only the failed temporary device read, never the signed action', async () => {
        const { near, call, chain } = deviceSetup();
        const { ticket, ticketId } = await ticketOnChain(chain);
        const view = near.view;
        const request = vi.fn(async () => new Response(null, { status: 503 }));
        const live = createNearClient('https://rpc.test', request);
        near.view = (id, method, args) => method === 'get_publication' && !request.mock.calls.length
            ? live.view(id, method, args) : view(id, method, args);
        expect((await call('/v1/devices', linkArgs(ticket, ticketId))).status).toBe(200);
        expect(request).toHaveBeenCalledOnce();
        expect(chain.sent).toHaveLength(1);
        near.view = live.view;
        request.mockClear();
        expect((await call('/v1/devices', linkArgs(ticket, ticketId))).status).toBe(503);
        expect(request).toHaveBeenCalledTimes(2);
        expect(chain.sent).toHaveLength(1);
    });

    it('waits out two short throttles before linking once, but stops on a long cooldown', async () => {
        const { near, call, chain } = deviceSetup();
        const { ticket, ticketId } = await ticketOnChain(chain);
        const view = near.view;
        const throttle = vi.fn(async () => new Response(null, { status: 429 }));
        const rpc = createNearClient('https://rpc.test', throttle);
        near.view = (id, method, args) => method === 'get_ticket' && throttle.mock.calls.length < 2
            ? rpc.view(id, method, args) : view(id, method, args);
        expect((await call('/v1/devices', linkArgs(ticket, ticketId))).status).toBe(200);
        expect(throttle).toHaveBeenCalledTimes(2);
        expect(chain.sent).toHaveLength(1);
        throttle.mockClear().mockImplementation(async () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
        near.view = rpc.view;
        expect((await call('/v1/devices', linkArgs(ticket, ticketId))).status).toBe(503);
        expect(throttle).toHaveBeenCalledOnce();
        expect(chain.sent).toHaveLength(1);
    });

    it('uses final removal even when the transaction status is unavailable', async () => {
        const { call, chain, fixtureSession, values } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        const phone = view.devices[0].session_public_key;
        const session = await fixtureSession(phone);
        chain.statusUnavailable = true;
        const reply = await call('/v1/devices/revoke', revokeArgs(ticket, ticketId, phone));
        expect(reply).toMatchObject({ status: 200, body: { state: 'removed', txHash: chain.sent[0].hash } });
        expect((await call('/v1/devices/session', { device_session: session.device })).status).toBe(401);
        expect([...values.keys()].some(k => k.startsWith('removing:'))).toBe(false);
        expect(chain.sent).toHaveLength(1);
    });

    it('returns a pollable removal after a failed confirmation read and releases the lock on final state', async () => {
        const { near, call, chain, fixtureSession, values } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        const target = view.devices[0].session_public_key;
        const session = await fixtureSession(target);
        const original = near.view;
        chain.beforeSend = () => { near.view = async () => { throw new Error('rpc_unavailable'); }; };
        const response = await call('/v1/devices/revoke', revokeArgs(ticket, ticketId, target));
        expect(response).toMatchObject({ status: 202, body: { state: 'pending', deviceRequestId: expect.any(String) } });
        near.view = original;
        chain.beforeSend = () => undefined;
        expect((await call('/v1/devices/session', { device_session: session.device })).status).toBe(401);
        expect((await call('/v1/devices/status', { device_request_id: response.body.deviceRequestId })).status).toBe(200);
        expect(chain.sent).toHaveLength(1);
        expect([...values.keys()].some(k => k.startsWith('removing:'))).toBe(false);
        clock += 2_000;
        values.delete('session:login:' + session.hash);
        expect((await call('/v1/devices', linkArgs(ticket, ticketId, { epoch: '1', session: target }))).status).toBe(200);
        expect(chain.sent).toHaveLength(2);
    });

    it('signs out only after the final ticket confirms removal, even when the original caller stops polling', async () => {
        const { call, chain, fixtureSession, alarm, values } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        const phone = view.devices[0].session_public_key;
        const session = await fixtureSession(phone);
        const active = () => call('/v1/devices/session', { device_session: session.device });
        chain.dropSends = true;
        const removal = await call('/v1/devices/revoke', revokeArgs(ticket, ticketId, phone));
        chain.outcomes.set(String(removal.body.txHash), { kind: 'success', value: '' });
        expect((await call('/v1/devices/status', { device_request_id: removal.body.deviceRequestId })).status).toBe(202);
        expect((await active()).status).toBe(200);
        view.device_epoch++;
        view.devices = [];
        chain.dropSends = false;
        const link = linkArgs(ticket, ticketId, { session: phone, epoch: '1' });
        // The final ticket now proves removal. An old login must not wait for the housekeeping alarm.
        expect((await call('/v1/devices', link)).status).toBe(401);
        expect(addDevices(chain)).toHaveLength(0);
        await alarm();
        expect((await active()).status).toBe(401);
        expect((await call('/v1/devices', link)).status).toBe(401);
        clock += 31 * DAY;
        await alarm();
        expect([...values.keys()].filter(key => key.startsWith('session:'))).toEqual([]);
    });

    it('keeps the same request id across unavailable reads of an uncertain broadcast', async () => {
        const { call, chain, near } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        const target = view.devices[0];
        chain.dropSends = true;
        const response = await call('/v1/devices/revoke', revokeArgs(ticket, ticketId, target.session_public_key));
        const poll = () => call('/v1/devices/status', { device_request_id: response.body.deviceRequestId });
        const read = near.view;
        near.view = async () => { throw new Error('rpc_unavailable'); };
        expect(await poll()).toEqual(response);
        near.view = read;
        clock += 60_000;
        expect(await poll()).toEqual(response);
        expect(chain.sent).toHaveLength(1);
        view.device_epoch++;
        view.devices = [];
        expect((await poll()).status).toBe(200);
        expect(chain.sent).toHaveLength(1);
    });

    it('releases an expired, missing revoke request without replaying it or signing out the device', async () => {
        const { call, chain, fixtureSession, values } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        const phone = view.devices[0].session_public_key;
        const session = await fixtureSession(phone);
        chain.dropSends = true;
        const pending = await call('/v1/devices/revoke', revokeArgs(ticket, ticketId, phone));
        clock += 15 * 60_000;
        expect((await call('/v1/devices/status', { device_request_id: pending.body.deviceRequestId })).status).toBe(409);
        expect(chain.sent).toHaveLength(1);
        expect([...values.keys()].some(k => k.startsWith('removing:'))).toBe(false);
        expect((await call('/v1/devices/session', { device_session: session.device })).status).toBe(200);
    });

    it('keeps removal pending for a stale or unrelated ticket and confirms it before any resend', async () => {
        const { call, chain, fixtureSession, values } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        const target = view.devices[0];
        const session = await fixtureSession(target.session_public_key);
        const active = () => call('/v1/devices/session', { device_session: session.device });
        chain.dropSends = true;
        const pending = await call('/v1/devices/revoke', revokeArgs(ticket, ticketId, target.session_public_key));
        view.devices = [];
        expect((await active()).status).toBe(200);
        view.device_epoch = 1;
        view.ticket_id = '1'.repeat(64);
        expect((await active()).status).toBe(200);
        view.ticket_id = ticketId;
        view.devices = [target];
        expect((await active()).status).toBe(200);
        expect([...values.keys()].filter(k => k.startsWith('removing:'))).toHaveLength(2);
        view.devices = [];
        clock += 60_000;
        const status = await call('/v1/devices/status', { device_request_id: pending.body.deviceRequestId });
        expect(status).toMatchObject({ status: 200, body: { state: 'removed', txHash: pending.body.txHash } });
        expect((await active()).status).toBe(401);
        expect(chain.sent).toHaveLength(1);
    });

    it('confirms a lost removal from a newer epoch with the target absent and never removes a later link', async () => {
        const { call, chain } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        const target = view.devices[0].session_public_key;
        chain.dropSends = true;
        const pending = await call('/v1/devices/revoke', revokeArgs(ticket, ticketId, target));
        expect(pending.status).toBe(202);
        view.device_epoch++;
        view.devices = [];
        chain.keyNonce = chain.sent[0].nonce;
        chain.dropSends = false;
        clock += 4 * 60_000;
        const poll = () => call('/v1/devices/status', { device_request_id: pending.body.deviceRequestId });
        expect(await poll()).toMatchObject({ status: 200, body: { state: 'removed', txHash: pending.body.txHash } });
        view.devices = [device(target, clock)];
        expect((await poll()).status).toBe(200);
        expect(chain.sent).toHaveLength(1);
        expect(view.devices).toHaveLength(1);
    });

    it('never re-signs an uncertain removal after the viewer links the same device again', async () => {
        const { call, chain } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        const target = view.devices[0].session_public_key;
        chain.dropSends = true;
        const pending = await call('/v1/devices/revoke', revokeArgs(ticket, ticketId, target));
        expect(pending.status).toBe(202);
        chain.keyNonce = chain.sent[0].nonce;
        chain.dropSends = false;
        clock += 4 * 60_000;
        view.device_epoch++;
        view.devices = [device(target, clock)];
        expect(await call('/v1/devices/status', { device_request_id: pending.body.deviceRequestId }))
            .toMatchObject({ status: 409, body: { error: 'device_epoch_stale' } });
        expect(chain.sent).toHaveLength(1);
        expect(view.devices).toHaveLength(1);
    });

    it('submits one add_device from the relayer account to the Market, with no deposit and fixed gas', async () => {
        const { call, chain, values } = deviceSetup();
        const { ticket, ticketId } = await ticketOnChain(chain);
        const args = linkArgs(ticket, ticketId);
        const linked = await call('/v1/devices', args);
        expect(linked).toMatchObject({ status: 200, body: { state: 'submitted', deviceRequestId: expect.stringMatching(/^[0-9a-f]{64}$/) } });
        expect(linked.body).not.toHaveProperty('evicts_session_public_key');
        expect(chain.sent).toHaveLength(1);
        const [tx] = addDevices(chain);
        expect([tx.signerId, tx.receiverId, linked.body.txHash]).toEqual([RELAYER, MARKET, tx.hash]);
        const functionCall = tx.action.functionCall as { args: ArrayLike<number>; gas: bigint; deposit: bigint };
        expect([String(functionCall.gas), String(functionCall.deposit)]).toEqual(['30000000000000', '0']);
        expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(functionCall.args)))).toEqual(args);
        expect(chain.ticketViews.get(ticketId)!.devices.map((entry) => entry.session_public_key)).toContain(args.session_public_key);
        // The status route reads the record; a repeat finds the device listed. Neither sends or counts again.
        expect(await call('/v1/devices/status', { device_request_id: linked.body.deviceRequestId })).toEqual(linked);
        expect(await call('/v1/devices', args)).toEqual({
            status: 200, body: { deviceRequestId: linked.body.deviceRequestId, state: 'listed', txHash: null },
        });
        expect(chain.sent).toHaveLength(1);
        expect([values.get(`count:${day()}:devices`), values.get(`count:${day()}:device:${ticketId}`)]).toEqual(['1', '1']);
    });

    it('accepts the protocol vectors: a link at epoch 0, the revoked device again at epoch 1 and a renewal', async () => {
        const before = clock;
        try {
            const { fixture } = vectors;
            clock = Number(fixture.issued_at_ms) - 1;
            const { call, chain, values, fixtureSession } = deviceSetup({ MARKET_V2_CONTRACT_ID: fixture.contract_id, TICKET_DAILY_DEVICE_LIMIT: '4' });
            const ticket = vectors.key_derivation.tickets[0];
            const purchaseSession = vectors.purchase.msg.device.session_public_key;
            // The purchase device expires within seven days, so its renewal is sent.
            const view: TicketView = {
                ticket_id: ticket.ticket_id, ticket_public_key: ticket.public_key, publication_id: fixture.publication_id, status: 'watched_in_escrow',
                device_epoch: 0, devices: [device(purchaseSession, clock - 24 * DAY)],
            };
            chain.ticketViews.set(ticket.ticket_id, view);
            expect(await call('/v1/devices', vectors.calls.add_device_args)).toMatchObject({ status: 200, body: { state: 'submitted' } });
            const revoked = vectors.calls.revoke_device_args.session_public_key;
            const remove = () => call('/v1/devices/revoke', vectors.calls.revoke_device_args);
            const removed = await remove();
            expect(removed).toMatchObject({ status: 200, body: { state: 'submitted' } });
            expect(chain.sent[1]).toMatchObject({ receiverId: fixture.contract_id, action: { functionCall: { methodName: 'revoke_device', deposit: 0n } } });
            expect(view.devices.map(entry => entry.session_public_key)).toEqual([purchaseSession]);
            expect(view.device_epoch).toBe(1);
            expect(await remove()).toMatchObject({ status: 200, body: { state: 'removed', deviceRequestId: removed.body.deviceRequestId } });
            expect(chain.sent).toHaveLength(2);
            expect(await call('/v1/devices', vectors.calls.add_device_args)).toEqual({ status: 409, body: { error: 'device_epoch_stale' } });
            expect((await call('/v1/devices', vectors.device_link.link_at_epoch_1.add_device_args)).status).toBe(401);
            // Model a fresh login before exercising the next wire vector.
            clock++;
            values.delete('session:login:' + (await fixtureSession(revoked)).hash);
            for (const name of ['link_at_epoch_1', 'renewal'] as const) {
                const linked = await call('/v1/devices', vectors.device_link[name].add_device_args);
                expect(linked).toMatchObject({ status: 200, body: { state: 'submitted' } });
                expect(linked.body).not.toHaveProperty('evicts_session_public_key');
            }
            const after = chain.ticketViews.get(ticket.ticket_id)!;
            expect(after.device_epoch).toBe(1);
            expect(after.devices.map((entry) => [entry.session_public_key, entry.expires_at_ms])).toEqual([
                [revoked, vectors.device_link.link_at_epoch_1.device_added.data[0].expires_at_ms],
                [purchaseSession, vectors.device_link.renewal.device_added.data[0].expires_at_ms],
            ]);
            expect(addDevices(chain)).toHaveLength(3);
        } finally {
            clock = before;
        }
    });

    it('refuses before any transaction what Market V2 would reject', async () => {
        const { call, chain, values } = deviceSetup();
        const { ticket, ticketId } = await ticketOnChain(chain);
        const refunded = await ticketOnChain(chain, { status: 'refunded' });
        const voided = await ticketOnChain(chain, { status: 'voided' });
        chain.publications.set('job-removed', { ...STREAM_PROFILE, publication_id: 'job-removed', price_usdc: '5000000', availability: 'TAKEDOWN' });
        const removed = await ticketOnChain(chain, { publication_id: 'job-removed' });
        const unknown = KeyPair.fromRandom('ed25519');
        const valid = linkArgs(ticket, ticketId);
        // The Market's base64 decoder rejects non-zero trailing bits that `atob` ignores.
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        const trailing = `${valid.signature.slice(0, 85)}${alphabet[alphabet.indexOf(valid.signature[85]) ^ 1]}==`;
        const short = shortKey();
        const cases: [Record<string, unknown>, number, string][] = [
            [linkArgs(KeyPair.fromRandom('ed25519'), ticketId), 400, 'device_invalid'],
            [linkArgs(ticket, ticketId, { action: 'revoke_device' }), 400, 'device_invalid'],
            [linkArgs(ticket, ticketId, { contract: 'other-market.testnet' }), 400, 'device_invalid'],
            [linkArgs(ticket, ticketId, { epoch: '1' }), 409, 'device_epoch_stale'],
            [linkArgs(ticket, ticketId, { epoch: '00' }), 400, 'device_invalid'],
            [linkArgs(ticket, ticketId, { expiresAtMs: clock + 30_000 }), 409, 'signature_expired'],
            [linkArgs(ticket, ticketId, { expiresAtMs: clock + 2 * 3_600_000 }), 400, 'device_invalid'],
            [linkArgs(ticket, ticketId, { session: short }), 400, 'device_invalid'],
            [{ ...valid, signature: trailing }, 400, 'device_invalid'],
            [{ ...valid, extra: '1' }, 400, 'invalid_request'],
            [{ ...valid, device_epoch: 0 }, 400, 'invalid_request'],
            [Object.fromEntries(Object.entries(valid).filter(([key]) => key !== 'certificate_sha256')), 400, 'invalid_request'],
            [linkArgs(unknown, await hex(unknown.getPublicKey().data)), 404, 'ticket_not_found'],
            [linkArgs(refunded.ticket, refunded.ticketId), 409, 'ticket_not_playable'],
            [linkArgs(voided.ticket, voided.ticketId), 409, 'ticket_not_playable'],
            [linkArgs(removed.ticket, removed.ticketId), 409, 'publication_unavailable'],
        ];
        for (const [body, status, error] of cases) {
            expect(await call('/v1/devices', body)).toEqual({ status, body: { error } });
        }
        // `add_device` asserts the storage runway even for a renewal.
        chain.storageRunway = '25999';
        expect(await call('/v1/devices', valid)).toEqual({ status: 503, body: { error: 'storage_unavailable' } });
        expect(chain.sent).toEqual([]);
        expect([...values.keys()].filter((key) => key.startsWith('count:') || key.startsWith('device:'))).toEqual([]);
    });

    it('sends nothing for a device linked for more than seven days, and renews one that expires sooner', async () => {
        const { call, chain } = deviceSetup();
        const fresh = sessionKey();
        const expiring = sessionKey();
        const { ticket, ticketId } = await ticketOnChain(chain, { devices: [device(fresh, clock - 20 * DAY), device(expiring, clock - 24 * DAY)] });
        expect(await call('/v1/devices', linkArgs(ticket, ticketId, { session: fresh }))).toMatchObject({ status: 200, body: { state: 'listed' } });
        expect(chain.sent).toEqual([]);
        const renewed = await call('/v1/devices', linkArgs(ticket, ticketId, { session: expiring }));
        expect(renewed).toMatchObject({ status: 200, body: { state: 'submitted' } });
        expect(renewed.body).not.toHaveProperty('evicts_session_public_key');
        // A renewal keeps the device count and the epoch, and moves the device to the end with 30 new days.
        const view = chain.ticketViews.get(ticketId)!;
        expect([view.device_epoch, view.devices.map((entry) => entry.session_public_key)]).toEqual([0, [fresh, expiring]]);
        expect(view.devices[1].expires_at_ms).toBe(String(clock + 30 * DAY));
    });

    it('ignores expired devices and blocks a fourth link without evicting any device', async () => {
        const { call, chain } = deviceSetup();
        const [oldest, middle, newest, expired] = [sessionKey(), sessionKey(), sessionKey(), sessionKey()];
        const { ticket, ticketId } = await ticketOnChain(chain, {
            devices: [device(expired, clock - 31 * DAY), device(oldest, clock - 3 * DAY), device(middle, clock - 2 * DAY)],
        });
        expect((await call('/v1/devices', linkArgs(ticket, ticketId, { session: newest }))).body).not.toHaveProperty('evicts_session_public_key');
        const fourth = linkArgs(ticket, ticketId);
        expect(await call('/v1/devices', fourth)).toMatchObject({ status: 409, body: { error: 'eviction_not_confirmed' } });
        expect(addDevices(chain)).toHaveLength(1);
        const view = chain.ticketViews.get(ticketId)!;
        expect([view.device_epoch, view.devices.map((entry) => entry.session_public_key)]).toEqual([0, [oldest, middle, newest]]);
    });

    it('keeps the three approved devices if another link takes the final slot before execution', async () => {
        const { call, chain } = deviceSetup();
        const original = [device(sessionKey(), clock), device(sessionKey(), clock)];
        const { ticket, ticketId, view } = await ticketOnChain(chain, { devices: original });
        const approved = [...original, device(sessionKey(), clock)];
        chain.beforeSend = () => { view.devices = [...approved]; };
        const args = linkArgs(ticket, ticketId);
        expect(await call('/v1/devices', args)).toMatchObject({ status: 409, body: { error: 'eviction_not_confirmed' } });
        expect(view.devices).toEqual(approved);
        expect(view.device_epoch).toBe(0);
        expect((await call('/v1/devices', args)).status).toBe(409);
        expect(addDevices(chain)).toHaveLength(1);
    });

    it('sends one transaction and charges once for concurrent requests of one link', async () => {
        const { call, chain, values } = deviceSetup();
        const { ticket, ticketId } = await ticketOnChain(chain);
        const args = linkArgs(ticket, ticketId);
        const [first, second] = await Promise.all([call('/v1/devices', args), call('/v1/devices', args)]);
        expect(first).toMatchObject({ status: 200, body: { state: 'submitted' } });
        expect(second).toEqual(first);
        expect(addDevices(chain)).toHaveLength(1);
        expect([values.get(`count:${day()}:devices`), values.get(`count:${day()}:device:${ticketId}`)]).toEqual(['1', '1']);
    });

    it('limits device links per ticket and per day', async () => {
        const { call, chain } = deviceSetup({ DAILY_DEVICE_LIMIT: '3', TICKET_DAILY_DEVICE_LIMIT: '2' });
        const first = await ticketOnChain(chain, { devices: [] });
        const second = await ticketOnChain(chain);
        const third = await ticketOnChain(chain);
        for (let index = 0; index < 2; index += 1) {
            expect((await call('/v1/devices', linkArgs(first.ticket, first.ticketId))).status).toBe(200);
        }
        expect(await call('/v1/devices', linkArgs(first.ticket, first.ticketId))).toEqual({ status: 429, body: { error: 'ticket_limit_reached' } });
        expect((await call('/v1/devices', linkArgs(second.ticket, second.ticketId))).status).toBe(200);
        expect(await call('/v1/devices', linkArgs(third.ticket, third.ticketId))).toEqual({ status: 429, body: { error: 'daily_limit_reached' } });
        expect(addDevices(chain)).toHaveLength(3);
        clock += DAY;
        expect((await call('/v1/devices', linkArgs(third.ticket, third.ticketId))).status).toBe(200);
    });

    it('answers devices_disabled without the device limits while the other routes keep working', async () => {
        for (const overrides of [{}, { DAILY_DEVICE_LIMIT: '5' }, { DAILY_DEVICE_LIMIT: '5', TICKET_DAILY_DEVICE_LIMIT: '0' }]) {
            const { call, chain } = setup(overrides);
            const { ticket, ticketId } = await ticketOnChain(chain);
            expect(await call('/v1/devices', linkArgs(ticket, ticketId))).toEqual({ status: 503, body: { error: 'devices_disabled' } });
            expect(await call('/v1/devices/status', { device_request_id: 'a'.repeat(64) })).toEqual({ status: 503, body: { error: 'devices_disabled' } });
            expect(await call('/v1/accounts', { id_token: 'fan' })).toMatchObject({ status: 200, body: { ready: true } });
            expect(addDevices(chain)).toEqual([]);
        }
    });

    it('signs nothing while mutations are off, checks origins and reports unknown requests', async () => {
        const { call, chain, values } = deviceSetup({ RELAYER_MUTATIONS_ENABLED: 'false' });
        const { ticket, ticketId } = await ticketOnChain(chain);
        const args = linkArgs(ticket, ticketId);
        expect(await call('/v1/devices', args)).toEqual({ status: 503, body: { error: 'mutations_disabled' } });
        expect(await call('/v1/devices', args, { Origin: 'https://evil.example' })).toEqual({ status: 403, body: { error: 'origin_denied' } });
        expect(await call('/v1/devices/status', { device_request_id: 'a'.repeat(64) })).toEqual({ status: 404, body: { error: 'device_request_not_found' } });
        expect(await call('/v1/devices/status', { device_request_id: 'A'.repeat(64) })).toEqual({ status: 400, body: { error: 'invalid_request' } });
        expect(await call('/v1/devices/status', { device_request_id: 'a'.repeat(64), extra: 1 })).toEqual({ status: 400, body: { error: 'invalid_request' } });
        expect(chain.sent).toEqual([]);
        expect([...values.keys()].filter((key) => key.startsWith('count:') || key.startsWith('device:'))).toEqual([]);
    });

    it('settles a lost broadcast from the ticket instead of signing again, and signs again when the device is missing', async () => {
        const { call, chain } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        chain.dropSends = true;
        const landed = linkArgs(ticket, ticketId);
        const pending = await call('/v1/devices', landed);
        expect(pending).toMatchObject({ status: 202, body: { state: 'pending', txHash: addDevices(chain)[0].hash } });
        // The transaction landed, but the chain no longer knows it: the ticket lists the device since this request.
        view.devices = [...chain.ticketViews.get(ticketId)!.devices, device(landed.session_public_key, clock)];
        chain.ticketViews.set(ticketId, view);
        chain.keyNonce = addDevices(chain)[0].nonce;
        chain.dropSends = false;
        clock += 4 * 60_000;
        expect(await call('/v1/devices/status', { device_request_id: pending.body.deviceRequestId }))
            .toMatchObject({ status: 200, body: { state: 'submitted' } });
        expect(addDevices(chain)).toHaveLength(1);

        chain.dropSends = true;
        const lost = linkArgs(ticket, ticketId);
        const second = await call('/v1/devices', lost);
        expect(second.status).toBe(202);
        const dropped = addDevices(chain)[1];
        chain.keyNonce = dropped.nonce;
        chain.dropSends = false;
        clock += 4 * 60_000;
        expect(await call('/v1/devices/status', { device_request_id: second.body.deviceRequestId }))
            .toMatchObject({ status: 200, body: { state: 'submitted' } });
        expect(addDevices(chain).map((tx) => tx.hash).slice(1)).toEqual([dropped.hash, expect.not.stringMatching(dropped.hash)]);
        expect(chain.ticketViews.get(ticketId)!.devices.filter((entry) => entry.session_public_key === lost.session_public_key)).toHaveLength(1);
    });

    it('names the reason when add_device fails on chain, and never sends that link again', async () => {
        const { call, chain } = deviceSetup();
        const { ticket, ticketId, view } = await ticketOnChain(chain);
        // Another link evicted a device between the pre-check and this transaction.
        chain.beforeSend = () => { chain.ticketViews.get(ticketId)!.device_epoch = 1; };
        expect(await call('/v1/devices', linkArgs(ticket, ticketId))).toEqual({ status: 409, body: { error: 'device_epoch_stale' } });
        chain.beforeSend = () => undefined;
        view.device_epoch = 1;
        chain.ticketViews.set(ticketId, view);

        chain.failMethod = 'add_device';
        const args = linkArgs(ticket, ticketId, { epoch: '1' });
        const failed = await call('/v1/devices', args);
        expect(failed).toEqual({ status: 502, body: { error: 'device_add_failed' } });
        chain.failMethod = '';
        expect(await call('/v1/devices', args)).toEqual(failed);
        expect(addDevices(chain)).toHaveLength(2);
    });

    it('finishes a link from the alarm when the client stops asking, and drops it after a day', async () => {
        const { call, chain, alarm } = deviceSetup();
        const { ticket, ticketId } = await ticketOnChain(chain);
        chain.statusUnavailable = true;
        const pending = await call('/v1/devices', linkArgs(ticket, ticketId));
        expect(pending.status).toBe(202);
        chain.statusUnavailable = false;
        await alarm();
        const status = { device_request_id: pending.body.deviceRequestId };
        expect(await call('/v1/devices/status', status)).toMatchObject({ status: 200, body: { state: 'submitted', txHash: pending.body.txHash } });
        clock += DAY + 60_000;
        await alarm();
        expect(await call('/v1/devices/status', status)).toEqual({ status: 404, body: { error: 'device_request_not_found' } });
        expect(addDevices(chain)).toHaveLength(1);
    });

    it('fails a link whose signature expired before anything was sent', async () => {
        const { call, chain, control, values, fixtureSession } = deviceSetup();
        const { ticket, ticketId } = await ticketOnChain(chain);
        const args = linkArgs(ticket, ticketId, { expiresAtMs: clock + 70_000 });
        // The front pre-check passed; the Durable Object sees it 45 seconds later, too close to the expiry to land.
        clock += 45_000;
        const response = await control.fetch(new Request('https://relayer-control/device', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ args, evicts: null, renewal: false, sessionHash: (await fixtureSession(args.session_public_key)).hash }),
        }));
        expect([response.status, await response.json()]).toEqual([409, { error: 'signature_expired' }]);
        expect(addDevices(chain)).toEqual([]);
        expect([...values.values()].some((value) => (value as { state?: string }).state === 'failed')).toBe(true);
    });

    it('keeps renewals out of the daily limit that new links can use up', async () => {
        const { call, chain, values } = deviceSetup({ DAILY_DEVICE_LIMIT: '1', TICKET_DAILY_DEVICE_LIMIT: '3' });
        const first = await ticketOnChain(chain);
        const other = await ticketOnChain(chain);
        expect((await call('/v1/devices', linkArgs(first.ticket, first.ticketId))).status).toBe(200);
        expect(await call('/v1/devices', linkArgs(other.ticket, other.ticketId))).toEqual({ status: 429, body: { error: 'daily_limit_reached' } });
        const expiring = sessionKey();
        const renewing = await ticketOnChain(chain, { devices: [device(expiring, clock - 24 * DAY)] });
        expect(await call('/v1/devices', linkArgs(renewing.ticket, renewing.ticketId, { session: expiring })))
            .toMatchObject({ status: 200, body: { state: 'submitted' } });
        // Still charged per ticket; not against the shared daily count.
        expect([values.get(`count:${day()}:devices`), values.get(`count:${day()}:device:${renewing.ticketId}`)]).toEqual(['1', '1']);
    });

    it('answers listed when the link failed because another request linked the same device first', async () => {
        const { call, chain } = deviceSetup();
        const [a, b] = [sessionKey(), sessionKey()];
        const { ticket, ticketId } = await ticketOnChain(chain, { devices: [device(a, clock - 3 * DAY), device(b, clock - 2 * DAY)] });
        const args = linkArgs(ticket, ticketId);
        // Another tab removed one device and linked this one first.
        chain.beforeSend = () => {
            const view = chain.ticketViews.get(ticketId)!;
            view.devices = [view.devices[1], device(args.session_public_key, clock)];
            view.device_epoch = 1;
        };
        const linked = await call('/v1/devices', args);
        expect(linked).toMatchObject({ status: 200, body: { state: 'listed', txHash: null } });
        expect(await call('/v1/devices/status', { device_request_id: linked.body.deviceRequestId })).toEqual(linked);
        expect(addDevices(chain)).toHaveLength(1);
    });

    it('settles a pending link after the device limits are removed', async () => {
        const { env, call, chain, alarm, values } = deviceSetup();
        const { ticket, ticketId } = await ticketOnChain(chain);
        chain.statusUnavailable = true;
        const pending = await call('/v1/devices', linkArgs(ticket, ticketId));
        expect(pending.status).toBe(202);
        chain.statusUnavailable = false;
        delete env.DAILY_DEVICE_LIMIT;
        await alarm();
        expect(await call('/v1/devices/status', { device_request_id: pending.body.deviceRequestId })).toEqual({ status: 503, body: { error: 'devices_disabled' } });
        expect((values.get(`device:${pending.body.deviceRequestId}`) as { state: string }).state).toBe('submitted');
    });

    it('removes a short but canonical session key only with an explicit revocation', async () => {
        const { call, chain } = deviceSetup();
        const short = shortKey();
        const { ticket, ticketId } = await ticketOnChain(chain, {
            devices: [device(short, clock - 3 * DAY), device(sessionKey(), clock - 2 * DAY), device(sessionKey(), clock - DAY)],
        });
        expect((await call('/v1/devices', linkArgs(ticket, ticketId))).status).toBe(409);
        expect((await call('/v1/devices/revoke', revokeArgs(ticket, ticketId, short))).status).toBe(200);
        expect(chain.ticketViews.get(ticketId)!.devices).toHaveLength(2);
    });

    it('never signs a link again once its signature has expired', async () => {
        const { call, chain } = deviceSetup();
        const { ticket, ticketId } = await ticketOnChain(chain);
        chain.dropSends = true;
        const pending = await call('/v1/devices', linkArgs(ticket, ticketId));
        expect(pending.status).toBe(202);
        chain.keyNonce = addDevices(chain)[0].nonce;
        chain.dropSends = false;
        clock += 11 * 60_000;
        expect(await call('/v1/devices/status', { device_request_id: pending.body.deviceRequestId }))
            .toEqual({ status: 409, body: { error: 'signature_expired' } });
        expect(addDevices(chain)).toHaveLength(1);
    });
});

const direct = {
    DIRECT_LOGIN_ENABLED: 'true', GOOGLE_CLIENT_ID: '123-test.apps.googleusercontent.com',
    NEAR_AUTH_CLIENT_ID: undefined, CKD_GATE_ACCOUNT_IDS: undefined,
    DAILY_DEVICE_LIMIT: '10', TICKET_DAILY_DEVICE_LIMIT: '3', PRIVATE_TICKET_FINGERPRINT: '7'.repeat(64),
    PRIVATE_TICKET_RECOVERY: {} as Fetcher,
};
const signStudio = (key: KeyPair, ...parts: string[]) => {
    const text = ['youtick.studio.v1', 'testnet', MARKET, ...parts].join('\n');
    return Buffer.from(key.sign(new TextEncoder().encode(text)).signature).toString('base64');
};

const directPermission = {
    receiver_id: MARKET, method_names: ['activate_card_upload', 'add_device', 'revoke_device'], allowance: '100000000000000000000000',
};

describe('direct Studio sponsorship', () => {
    it('refuses a full-access signer, an extra method or the wrong receiver before creator onboarding', async () => {
        const { call, near, chain, values } = setup(direct);
        const key = KeyPair.fromRandom('ed25519');
        const creator_public_key = key.getPublicKey().toString();
        const creator = await accountOf('youtick.studio.v1|' + creator_public_key);
        const device_session = '8'.repeat(64);
        values.set('session:login:' + await accountOf(device_session),
            { account: await accountOf('first'), scope: await accountOf('browser'), viewer: 'fixture', startedAtMs: clock });
        const signature = signStudio(key, 'register', creator, await accountOf(device_session));
        for (const permission of ['FullAccess', { FunctionCall: { ...directPermission, receiver_id: 'wrong.testnet' } },
            { FunctionCall: { ...directPermission, allowance: null } }, { FunctionCall: { ...directPermission, method_names: [] } },
            { FunctionCall: { ...directPermission, method_names: [...directPermission.method_names, 'withdraw_creator_balance'] } }]) {
            near.accessKey = async () => ({ fullAccess: permission === 'FullAccess', permission, nonce: 1n, blockHash: BLOCK_HASH });
            const result = await call('/v1/studio/register', { creator_public_key, signature, device_session });
            expect(result.status).toBe(503);
        }
        expect(chain.sent).toHaveLength(0);
    });
    it.each(['CARD_USD', 'USDC'])('requires the enrolled account and exact %s authorization, even under replay', async asset => {
        const { call, chain, values, near } = setup(direct);
        near.accessKey = async () => ({ fullAccess: false, permission: { FunctionCall: directPermission }, nonce: 1n, blockHash: BLOCK_HASH });
        const owner = KeyPair.fromRandom('ed25519');
        const creator_public_key = owner.getPublicKey().toString();
        const creator = await accountOf('youtick.studio.v1|' + creator_public_key);
        const device_session = 'a'.repeat(64);
        const hash = await accountOf(device_session);
        const other = 'b'.repeat(64);
        const insert = async (token: string, viewer: string) => values.set('session:login:' + await accountOf(token),
            { account: await accountOf(viewer), scope: await accountOf('device|' + viewer), viewer, startedAtMs: clock });
        await insert(device_session, 'one');
        await insert(other, 'two');
        const register = (key: KeyPair, token: string, id: string, sessionHash: string) => call('/v1/studio/register', {
            device_session: token, creator_public_key: key.getPublicKey().toString(), signature: signStudio(key, 'register', id, sessionHash),
        });
        expect((await register(owner, other, creator, hash)).status).toBe(401);
        expect(await register(owner, device_session, creator, hash)).toEqual({ status: 200, body: { creator_id: creator } });
        expect((await register(owner, other, creator, await accountOf(other))).status).toBe(409);
        const different = KeyPair.fromRandom('ed25519');
        const changed = await accountOf('youtick.studio.v1|' + different.getPublicKey().toString());
        expect((await register(different, device_session, changed, hash)).status).toBe(409);
        const job_id = 'studio-01';
        const prior = asset === 'USDC' ? different.getPublicKey().toString() : '';
        const reference = asset === 'USDC' ? null : '5'.repeat(64);
        const job = { ...STREAM_PROFILE, job_id, creator_id: creator, fee_asset: asset, status: 'Authorized',
            fee_quote_hash: reference, upload_public_key: prior, upload_key_expires_at_ms: '0' };
        chain.mediaJobs.set(job_id, job);
        const new_public_key = KeyPair.fromRandom('ed25519').getPublicKey().toString();
        const expires_at_ms = String(clock + 3_600_000);
        const signature = signStudio(owner, 'activate_card_upload', creator, job_id, reference ?? 'USDC', prior, new_public_key, expires_at_ms);
        const args = { job_id, creator_public_key, new_public_key, expires_at_ms, signature };
        const activate = (extra = {}) => call('/v1/studio/activate', { device_session, ...args, ...extra });
        expect((await activate({ device_session: other })).status).toBe(409);
        expect((await activate({ expires_at_ms: String(clock + 3600001) })).status).toBe(401);
        expect((await activate({ method: 'withdraw_creator_balance' })).status).toBe(400);
        job.status = 'Voided';
        expect((await activate()).status).toBe(409);
        job.status = 'Authorized';
        expect(chain.sent).toHaveLength(0);
        expect((await Promise.all([activate(), activate()])).map(r => r.status)).toEqual([200, 200]);
        expect(chain.sent).toHaveLength(1);
        const sent = chain.sent[0].action.functionCall as { args: ArrayLike<number>; methodName: string; deposit: bigint };
        expect(sent.methodName).toBe('activate_card_upload');
        expect(String(sent.deposit)).toBe('0');
        expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(sent.args)))).toEqual(args);
        await call('/v1/identity/logout', { device_session });
        expect((await activate()).status).toBe(401);
        expect(chain.sent).toHaveLength(1);
    });
});

describe('direct Studio recovery', () => {
    const enabled = { ...direct, STUDIO_RECOVERY_ENABLED: 'true' };
    const methods = [...directPermission.method_names, 'enroll_studio_recovery', 'recover_studio'];
    const key = () => KeyPair.fromRandom('ed25519');
    const pub = (signer: KeyPair) => signer.getPublicKey().toString();
    const ownerToken = '3'.repeat(64), otherToken = '4'.repeat(64);
    const session = { device_session: ownerToken };

    async function fixture() {
        const h = setup(enabled);
        const owner = key(), backup = key(), replacement = key();
        const creator = await accountOf('youtick.studio.v1|' + pub(owner));
        const active = { paid: true, available: true, methods, authority: null as null | {
            creator_public_key: string; recovery_public_key: string; epoch: number;
        } };
        const authority = { creator_public_key: pub(owner), recovery_public_key: pub(backup), epoch: 0 };
        const original = h.near.view;
        h.near.view = async <T>(contract: string, method: string, args: Record<string, unknown>) => {
            if (contract !== MARKET) throw new Error('unexpected_contract');
            if (method === 'resolve_studio_creator') {
                if (args.creator_public_key === active.authority?.creator_public_key) return creator as T;
                if (args.creator_public_key === pub(owner) && active.authority) return null as T;
            }
            if (method === 'get_studio_authority' && args.creator_id === creator) return active.authority as T;
            if (method === 'can_enroll_studio_recovery' && args.creator_id === creator) return active.paid as T;
            if (method === 'is_studio_key_available') return active.available as T;
            return original<T>(contract, method, args);
        };
        h.near.accessKey = async () => ({ fullAccess: false, nonce: 1n, blockHash: BLOCK_HASH,
            permission: { FunctionCall: { ...directPermission, method_names: active.methods } } });
        for (const token of [ownerToken, otherToken]) {
            h.values.set('session:login:' + await accountOf(token), { account: await accountOf('account|' + token),
                viewer: await accountOf('viewer|' + token), scope: await accountOf('scope|' + token), startedAtMs: clock });
        }
        const register = async (actor = owner) => h.call('/v1/studio/register', { ...session, creator_public_key: pub(actor),
            signature: signStudio(actor, 'register', creator, await accountOf(ownerToken)) });
        const expires_at_ms = String(clock + 240_000);
        const enrollMessage = ['enroll_studio_recovery', creator, pub(owner), pub(backup), expires_at_ms];
        const enrollment = { creator_public_key: pub(owner), recovery_public_key: pub(backup), expires_at_ms,
            signature: signStudio(owner, ...enrollMessage), recovery_signature: signStudio(backup, ...enrollMessage) };
        const recoverMessage = ['recover_studio', creator, '0', pub(owner), pub(replacement), expires_at_ms];
        const change = { creator_id: creator, epoch: 0, new_public_key: pub(replacement), expires_at_ms,
            signature: signStudio(backup, ...recoverMessage), new_signature: signStudio(replacement, ...recoverMessage) };
        const enroll = (extra = {}) => h.call('/v1/studio/enroll', { ...session, ...enrollment, ...extra });
        const recover = (extra = {}) => h.call('/v1/studio/recover', { ...session, ...change, ...extra });
        return { ...h, active, authority, creator, owner, backup, replacement, register, enrollment, change, enroll, recover };
    }

    it('returns only the current viewer binding and refuses disabled, extra-field or stale requests', async () => {
        const path = '/v1/studio/status';
        expect((await setup(direct).call(path, session)).status).toBe(503);
        const { register, call, creator, chain } = await fixture();
        expect(await call(path, session)).toEqual({ status: 200, body: { creator_id: null } });
        expect((await register()).status).toBe(200);
        expect(await call(path, session)).toEqual({ status: 200, body: { creator_id: creator } });
        expect((await call(path, { device_session: otherToken })).body.creator_id).toBeNull();
        expect((await call(path, { ...session, creator_id: creator })).status).toBe(400);
        clock += 300_000;
        expect((await call(path, session)).status).toBe(401);
        expect(chain.sent).toHaveLength(0);
    });

    it('sponsors only a separately enabled Google enrollment with two purpose-bound signatures', async () => {
        const { call, register, backup, owner, creator, enrollment, enroll, active, authority, chain, env } = await fixture();
        const path = '/v1/studio/enroll-google';
        const fields = ['enroll_google_studio', creator, pub(owner), pub(backup), enrollment.expires_at_ms];
        const managed = { ...enrollment, signature: signStudio(owner, ...fields), recovery_signature: signStudio(backup, ...fields) };
        const send = (extra = {}) => call(path, { ...session, ...managed, ...extra });
        expect((await register()).status).toBe(200);
        expect((await send()).status).toBe(503);
        env.GOOGLE_STUDIO_RECOVERY_ENABLED = 'true';
        expect((await send()).status).toBe(503); // the old five-method key is insufficient
        active.methods = [...methods, 'enroll_google_studio'];
        expect((await send({ device_session: otherToken })).status).toBe(409);
        expect((await send(enrollment)).status).toBe(401);
        expect((await enroll(managed)).status).toBe(401);
        expect((await send({ signature: enrollment.signature })).status).toBe(401);
        expect((await send({ recovery_signature: enrollment.recovery_signature })).status).toBe(401);
        expect((await send({ credential: 'unused' })).status).toBe(400);
        active.authority = authority;
        expect((await send()).status).toBe(409);
        active.authority = null;
        expect(chain.sent).toHaveLength(0);
        // The replacement authorization gets its own idempotency entry.
        const expires_at_ms = String(clock + 200_000);
        const args = [...fields.slice(0, -1), expires_at_ms];
        const proof = { expires_at_ms, signature: signStudio(owner, ...args), recovery_signature: signStudio(backup, ...args) };
        expect((await Promise.all([send(proof), send(proof)])).map(result => result.status)).toEqual([200, 200]);
        expect(chain.sent).toHaveLength(1);
        const signed = chain.sent[0].action.functionCall as { methodName: string; args: ArrayLike<number>; deposit: bigint };
        expect(signed.methodName).toBe('enroll_google_studio');
        expect(String(signed.deposit)).toBe('0');
        expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(signed.args)))).toEqual({ ...managed, ...proof });
    });

    it('restricts the Google ceremony to the fresh registered account, browser and verified binding', async () => {
        const { call, register, active, creator, env, values } = await fixture();
        const path = '/v1/identity/challenge';
        const device = 'd'.repeat(64);
        const body = { ...session, method: 'studio-google', device_key_hash: device, intent: { creator_id: creator } };
        const hash = await accountOf(ownerToken);
        const stored = values.get('session:login:' + hash) as { viewer: string; account: string; scope: string };
        stored.scope = await accountOf(stored.viewer + '|' + device);
        const bound = vi.fn(async (request: Request) => {
            if (request.headers.get('X-Session-Hash') !== hash || request.headers.get('X-Session-Account') !== stored.account
                || request.headers.get('X-Studio-Creator') !== creator || 'device_session' in await request.json<Record<string, unknown>>()) {
                return new Response(null, { status: 403 });
            }
            return Response.json({ challenge: 'fixture', verifier: 'fixture' });
        });
        env.PRIVATE_TICKET_RECOVERY = { fetch: bound } as unknown as Fetcher;
        expect((await call(path, body)).status).toBe(503);
        env.GOOGLE_STUDIO_RECOVERY_ENABLED = 'true';
        active.methods = [...methods, 'enroll_google_studio'];
        expect((await call(path, body)).status).toBe(401);
        expect((await register()).status).toBe(200);
        expect((await call(path, { ...body, device_key_hash: 'f'.repeat(64) })).status).toBe(401);
        expect((await call(path, { ...body, device_session: undefined })).status).toBe(401);
        expect(bound).not.toHaveBeenCalled();
        expect((await call(path, body, { 'X-Studio-Creator': 'c'.repeat(64), 'X-Session-Account': '1'.repeat(64) })).status).toBe(200);
        expect(bound).toHaveBeenCalledOnce();
        clock += 300_000;
        expect((await call(path, body)).status).toBe(401);
        expect(bound).toHaveBeenCalledOnce();
    });

    it('requires both proofs and a paid account and forwards only canonical zero-deposit arguments', async () => {
        const { register, enroll, recover, active, authority, enrollment, change, chain, creator, replacement } = await fixture();
        expect((await register()).status).toBe(200);
        active.paid = false;
        expect((await enroll()).status).toBe(409);
        active.paid = true;
        expect((await enroll({ device_session: otherToken })).status).toBe(409);
        expect((await enroll({ signature: enrollment.recovery_signature })).status).toBe(401);
        expect((await enroll({ recovery_signature: enrollment.signature })).status).toBe(401);
        expect((await enroll({ recovery_public_key: 'ed25519:' + '1'.repeat(32) })).status).toBe(400);
        expect((await enroll({ recovery_public_key: enrollment.creator_public_key })).status).toBe(400);
        expect((await enroll({ expires_at_ms: String(clock + 300_001) })).status).toBe(409);
        expect((await enroll({ method: 'ft_transfer' })).status).toBe(400);
        expect(chain.sent).toHaveLength(0);
        expect((await Promise.all([enroll(), enroll()])).map(r => r.status)).toEqual([200, 200]);
        expect(chain.sent).toHaveLength(1);
        active.authority = authority;
        expect((await enroll()).status).toBe(409);
        expect((await recover({ signature: change.new_signature })).status).toBe(401);
        expect((await recover({ new_signature: change.signature })).status).toBe(401);
        expect((await recover({ device_session: otherToken })).status).toBe(409);
        expect((await recover({ creator_id: 'b'.repeat(64) })).status).toBe(409);
        expect((await recover({ epoch: '0' })).status).toBe(400);
        expect((await recover({ epoch: 1 })).status).toBe(409);
        expect((await recover({ expires_at_ms: String(clock - 1) })).status).toBe(409);
        active.available = false;
        expect((await recover()).status).toBe(409);
        active.available = true;
        expect((await recover()).status).toBe(200);
        expect(chain.sent).toHaveLength(2);
        for (const [n, expected] of [enrollment, change].entries()) {
            const sent = chain.sent[n].action.functionCall as { args: ArrayLike<number>; methodName: string; deposit: bigint };
            expect(sent.methodName).toBe(n ? 'recover_studio' : 'enroll_studio_recovery');
            expect(chain.sent[n].receiverId).toBe(MARKET);
            expect(String(sent.deposit)).toBe('0');
            expect(JSON.parse(new TextDecoder().decode(Uint8Array.from(sent.args)))).toEqual(expected);
        }
        active.authority = { ...authority, creator_public_key: pub(replacement), epoch: 1 };
        expect((await recover()).status).toBe(409);
        expect((await register()).status).toBe(409);
        expect(await register(replacement)).toEqual({ status: 200, body: { creator_id: creator } });
        expect(chain.sent).toHaveLength(2);
    });

    it.each(['CARD_USD', 'USDC'])('allows only the new authority to reactivate an existing %s job', async asset => {
        const { register, authority, active, replacement, creator, owner, chain, call, env } = await fixture();
        expect((await register()).status).toBe(200);
        active.authority = { ...authority, creator_public_key: pub(replacement), epoch: 1 };
        const job_id = 'paid-job', expires_at_ms = String(clock + 700_000);
        const reference = asset === 'USDC' ? null : '9'.repeat(64);
        const new_public_key = pub(key());
        chain.mediaJobs.set(job_id, { ...STREAM_PROFILE, job_id, creator_id: creator, fee_asset: asset, status: 'Authorized',
            fee_quote_hash: reference, upload_public_key: '', upload_key_expires_at_ms: String(clock + 1_000) });
        const activate = (actor: KeyPair) => call('/v1/studio/activate', { ...session, job_id, creator_public_key: pub(actor),
            new_public_key, expires_at_ms, signature: signStudio(actor, 'activate_card_upload', creator, job_id,
                reference ?? 'USDC', '', new_public_key, expires_at_ms) });
        env.STUDIO_RECOVERY_ENABLED = 'false';
        active.methods = directPermission.method_names;
        expect((await activate(owner)).status).toBe(409);
        expect((await activate(replacement)).status).toBe(200);
        expect(chain.sent).toHaveLength(1);
    });

    it('does not recover for a paused Market, a revoked session or a reused credential', async () => {
        const { register, active, recover, enroll, authority, change, backup, chain, values, call } = await fixture();
        expect((await register()).status).toBe(200);
        values.set('studio:creator:' + await accountOf('youtick.studio.v1|' + pub(backup)), 'other');
        expect((await enroll()).status).toBe(409);
        active.authority = authority;
        chain.purchasesPaused = true;
        expect((await recover()).status).toBe(409);
        chain.purchasesPaused = false;
        expect((await recover({ new_public_key: authority.recovery_public_key })).status).toBe(409);
        expect((await recover({ new_public_key: 'ed25519:' + '1'.repeat(32) })).status).toBe(400);
        expect((await recover({ signature: change.signature.slice(0, -2) })).status).toBe(401);
        expect((await call('/v1/identity/logout', session)).status).toBe(200);
        expect((await recover()).status).toBe(401);
        expect(chain.sent).toHaveLength(0);
    });

    it('does not replace a missing owner mapping on a rotated credential', async () => {
        const { register, active, authority, replacement, chain } = await fixture();
        active.authority = { ...authority, creator_public_key: pub(replacement), epoch: 1 };
        expect((await register(replacement)).status).toBe(409);
        expect(chain.sent).toHaveLength(0);
    });

    it('polls an uncertain recovery without sending or charging twice', async () => {
        const { register, active, recover, authority, chain, values } = await fixture();
        expect((await register()).status).toBe(200);
        active.authority = authority;
        chain.dropSends = true;
        expect((await recover()).status).toBe(202);
        clock += 40_000;
        expect((await recover()).status).toBe(202);
        expect(chain.sent).toHaveLength(1);
        const day = new Date(clock).toISOString().slice(0, 10);
        expect(values.get('count:' + day + ':uploads')).toBe('1');
        expect(values.get('count:' + day + ':studio:' + await accountOf('viewer|' + ownerToken))).toBe('1');
    });

    it('does not sign a stale recovery when the nonce retry sees a later epoch', async () => {
        const { register, active, recover, authority, replacement, near, chain } = await fixture();
        expect((await register()).status).toBe(200);
        active.authority = authority;
        const access = near.accessKey;
        chain.rejectNextWithInvalidNonce = true;
        near.accessKey = (...args) => {
            if (!chain.rejectNextWithInvalidNonce) active.authority = { ...authority, creator_public_key: pub(replacement), epoch: 1 };
            return access(...args);
        };
        expect((await recover()).status).toBe(409);
        expect(chain.sent).toHaveLength(0);
    });

    it('rechecks permissions and session freshness after delays and refuses an overpowered signer', async () => {
        const { register, active, enroll, near, chain } = await fixture();
        expect((await register()).status).toBe(200);
        active.methods = [...methods, 'withdraw_creator_balance'];
        expect((await enroll()).status).toBe(503);
        active.methods = directPermission.method_names;
        expect((await enroll()).status).toBe(503);
        active.methods = methods;
        const access = near.accessKey;
        clock += 200_000;
        near.accessKey = async (...args) => { clock += 100_000; return access(...args); };
        expect((await enroll()).status).toBe(401);
        expect(chain.sent).toHaveLength(0);
    });
});

describe('artist-published screening details', () => {
    async function studio(signer?: KeyPair) {
        const { env, chain, verify, near } = setup(signer ? direct : {});
        const creator = await accountOf(signer ? 'youtick.studio.v1|' + signer.getPublicKey().toString() : 'artist');
        const item = { publication_id: 'job-001', creator_id: creator, generation: 2, availability: 'ACTIVE', price_usdc: '5000000' };
        chain.publications.set(item.publication_id, item);
        const { state, values } = createState();
        const store = new ScreeningDetails(state);
        env.SCREENINGS = { idFromName: () => 'id', get: () => ({ fetch: (req: Request) => store.fetch(req) }) } as unknown as DurableObjectNamespace;
        const url = `https://relayer.test/v1/screening?market=${MARKET}&creator=${creator}&publication=job-001&generation=2`;
        const request = async (body?: FormData, suffix = '', headers = {}) => {
            const req = new Request(url + suffix, { method: body ? 'POST' : 'GET', headers: { Origin: ORIGIN, ...headers }, body });
            if (body) req.headers.set('Content-Length', String((await req.clone().arrayBuffer()).byteLength));
            return handle(req, env, { verify, near });
        };
        const copy = { name: 'Ada', bio: 'Director', synopsis: 'A film' };
        async function publish(sub = 'artist', revision = 0, cover: File | string = 'keep', trailer = '') {
            const data = new FormData();
            data.set('copy', JSON.stringify(copy));
            data.set('revision', String(revision));
            data.set('salt', 'a'.repeat(32));
            data.set('cover', cover);
            data.set('trailer', trailer);
            const nonce = await screeningNonce(new URL(url), data);
            if (signer) {
                data.set('creator_public_key', signer.getPublicKey().toString());
                data.set('signature', signStudio(signer, 'screening', creator, nonce));
            } else data.set('id_token', sub + '|' + nonce);
            return data;
        }
        return { env, chain, values, request, publish, copy, item, near };
    }

    it('refuses a screening edit if the signer retires while reading the publication', async () => {
        const { near, request, publish, values, item } = await studio(KeyPair.fromRandom('ed25519'));
        const original = near.view;
        let active = true;
        near.view = async <T>(contract: string, method: string, args: Record<string, unknown>) => {
            if (method === 'resolve_studio_creator') return (active ? item.creator_id : null) as T;
            if (method === 'get_publication') active = false;
            return original<T>(contract, method, args);
        };
        expect((await request(await publish())).status).toBe(401);
        expect(values.size).toBe(0);
    });

    it('accepts direct Studio signatures only on the original screening revision and content', async () => {
        const { request, publish } = await studio(KeyPair.fromRandom('ed25519'));
        const form = await publish();
        const changed = await publish();
        changed.set('copy', JSON.stringify({ name: 'Wrong', synopsis: '', bio: '' }));
        expect((await request(changed)).status).toBe(401);
        expect((await request(form)).status).toBe(200);
        expect((await request(form)).status).toBe(409);
    });

    it('publishes only the declared public fields, rejects replay, and hides removed works', async () => {
        const { request, publish, item, copy, chain, values } = await studio();
        const form = await publish();
        expect(await (await request()).json()).toBeNull();
        expect((await request(form)).status).toBe(200);
        expect(await (await request()).json()).toEqual({ ...copy, revision: 1, cover: false, trailer: null });
        expect((await request(form)).status).toBe(409);
        expect(JSON.stringify([...values])).not.toContain('artist|');
        expect(chain.sent).toHaveLength(0);
        item.availability = 'TAKEDOWN';
        expect((await request()).status).toBe(404);
        expect((await request(await publish('artist', 1))).status).toBe(404);
    });

    it('rejects a different artist, a changed generation, modified copy, invalid media and disabled writes', async () => {
        const { request, publish, item, env, values } = await studio();
        expect((await request(await publish('other'))).status).toBe(403);
        const edited = await publish();
        edited.set('copy', JSON.stringify({ name: 'Other', bio: '', synopsis: '' }));
        expect((await request(edited)).status).toBe(401);
        expect((await request(await publish('artist', 0, new File(['bad'], 'a.jpg', { type: 'image/jpeg' })))).status).toBe(400);
        item.generation++;
        expect((await request(await publish())).status).toBe(404);
        env.RELAYER_MUTATIONS_ENABLED = 'false';
        expect((await request(await publish())).status).toBe(503);
        expect(values.size).toBe(0);
    });

    it('binds a link to the approved edit, canonicalizes it, and permits replacement and removal', async () => {
        const { request, publish, values } = await studio();
        const jpg = new File([new Uint8Array([255, 216, 255, 217])], 'a.jpg', { type: 'image/jpeg' });
        const link = 'https://youtu.be/abcdeFGH_12?si=tracking';
        const changed = await publish('artist', 0, jpg, link);
        changed.set('cover', 'remove');
        expect((await request(changed)).status).toBe(401);
        const swapped = await publish('artist', 0, jpg, link);
        swapped.set('trailer', 'https://vimeo.com/123456');
        expect((await request(swapped)).status).toBe(401);
        expect((await request(await publish('artist', 0, jpg, link))).status).toBe(200);
        expect(await (await request()).json()).toMatchObject({ trailer: 'https://www.youtube.com/watch?v=abcdeFGH_12', cover: true });
        expect((await request(undefined, '&asset=trailer&revision=1')).status).toBe(400);
        for (const [i, url] of ['https://vimeo.com/123456', 'https://media.example/preview.mp4', ''].entries()) {
            const result = await request(await publish('artist', i + 1, 'keep', url));
            expect(await result.json()).toMatchObject({ trailer: url || null, cover: true, revision: i + 2 });
        }
        expect((await request(undefined, '&asset=cover&revision=1')).status).toBe(404);
        expect((await request(undefined, '&asset=cover&revision=4')).headers.get('content-type')).toBe('image/jpeg');
        expect((await request(await publish('artist', 4, 'remove'))).status).toBe(200);
        expect((await request(undefined, '&asset=cover&revision=5')).status).toBe(404);
        expect([...values.keys()].some(key => key.startsWith('trailer'))).toBe(false);
    });

    it('refuses trailer files, duplicated fields and unsupported URLs before identity verification', async () => {
        const { request, publish, values } = await studio();
        const file = new File(['0000ftypisom'], 'preview.mp4', { type: 'video/mp4' });
        const form = await publish();
        form.set('trailer', file);
        expect((await request(form)).status).toBe(400);
        const duplicate = await publish();
        duplicate.append('trailer', file);
        expect((await request(duplicate)).status).toBe(400);
        for (const value of ['keep', 'remove', 'https://youtu.be/short', 'https://example.com/film', 'http://media.example/film.mp4']) {
            expect((await request(await publish('artist', 0, 'keep', value))).status).toBe(400);
        }
        expect(values.size).toBe(0);
    });
});
