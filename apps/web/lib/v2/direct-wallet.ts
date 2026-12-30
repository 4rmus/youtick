// Optional direct testnet wallet. Only a confirmed, in-memory wallet session may send a payment.
import type { NearConnector, NearWalletBase } from '@hot-labs/near-connect';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { JsonRpcProvider, PublicKey } from 'near-api-js';
import { STREAM_PROFILE } from '../../../../protocol/paid-media-v1/stream';
import { uploadFeeMicro } from '../../../../protocol/youtick-market-v2/upload-fee';
import { NEAR_CONFIG, NEAR_NETWORK } from '../constants';
import { base64Decode, base64Encode, hexEncode } from '../crypto/codec';
import { getProvider, viewContract } from '../near';
import { getCurrentRpcUrl } from '../rpc-failover';
import { deriveRootKey, ticketKey } from '../ticket-keys/keys';
import { readAccessKey } from './near-reads';
import type { V2Config } from './config';

const TESTNET_USDC = '3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af';
const utf8 = (s: string) => new TextEncoder().encode(s);

export interface DirectWallet {
    readonly accountId: string;
    readonly publicKey: string;
    readonly ckdKey: Uint8Array;
}

export function testnetWalletAccount(value: unknown): value is string {
    return typeof value === 'string' && (/^[a-f0-9]{64}$/.test(value)
        || /^(?=.{2,64}$)[a-z0-9]+(?:[._-][a-z0-9]+)*\.testnet$/.test(value));
}

export function walletConfigured(config: V2Config) {
    return config.direct?.walletEnabled === true && config.auth.network === 'testnet' && NEAR_NETWORK === 'testnet'
        && config.marketContractId === NEAR_CONFIG.marketContractId && config.marketContractId.endsWith('.testnet')
        && NEAR_CONFIG.usdcContractId === TESTNET_USDC;
}

let connector: NearConnector | undefined;
let generation = 0;
let connecting = false;
let current: { keyDigest: string; wallet: DirectWallet; signer: NearWalletBase; market: string; origin: string; busy: boolean } | undefined;

async function openSigner(): Promise<NearWalletBase> {
    const { NearConnector, InjectedWallet } = await import('@hot-labs/near-connect');
    // Never download unreviewed wallet executors or accept a cross-frame wallet.
    connector ??= new NearConnector({
        network: 'testnet', autoConnect: false, manifest: { wallets: [], version: '1.0.0' },
        storage: { get: async () => null, set: async () => {}, remove: async () => {} },
        features: { signMessage: true, signAndSendTransaction: true, signInWithoutAddKey: true },
    });
    await connector.whenManifestLoaded;
    const wallets = connector.availableWallets.filter(wallet => wallet instanceof InjectedWallet);
    if (wallets.length !== 1 || connector.network !== 'testnet') throw new Error('wallet_unavailable');
    return wallets[0];
}

async function checkAccount(signer: NearWalletBase, expected: Pick<DirectWallet, 'accountId' | 'publicKey'>) {
    const accounts = await signer.getAccounts({ network: 'testnet' });
    if (accounts.length !== 1 || accounts[0].accountId !== expected.accountId || accounts[0].publicKey !== expected.publicKey) {
        throw new Error('wallet_changed');
    }
}

export async function connectDirectWallet(config: V2Config): Promise<DirectWallet> {
    if (!walletConfigured(config) || current || connecting) throw new Error('wallet_unavailable');
    const attempt = ++generation;
    const origin = window.location.origin;
    connecting = true;
    try {
        const signer = await openSigner();
        if (attempt !== generation) throw new Error('wallet_changed');
        const accounts = await signer.signIn({ network: 'testnet' });
        const { accountId, publicKey } = accounts[0] ?? {};
        if (accounts.length !== 1 || !testnetWalletAccount(accountId) || !publicKey?.startsWith('ed25519:')
            || PublicKey.fromString(publicKey).toString() !== publicKey || attempt !== generation) throw new Error('wallet_changed');

        // Deterministic NEP-413 input is only a local key derivation prompt. It is never a server
        // authentication challenge, a transaction approval, or a credential sent to any service.
        const scope = utf8(JSON.stringify(['youtick.wallet.tickets.v1', origin, 'testnet', config.marketContractId, accountId, publicKey]));
        const nonce = sha256(scope);
        const message = ['Unlock my YouTick USDC tickets. Only sign on ' + origin + '.', 'Network: testnet',
            'Market: ' + config.marketContractId, 'Account: ' + accountId, 'Key: ' + publicKey].join('\n');
        const signed = await signer.signMessage({ message, nonce: nonce.slice(), recipient: origin, network: 'testnet', signerId: accountId });
        if (signed.accountId !== accountId || signed.publicKey !== publicKey || attempt !== generation) throw new Error('wallet_changed');
        const signature = base64Decode(signed.signature);
        try {
            if (signature.length !== 64 || base64Encode(signature) !== signed.signature) throw new Error('wallet_changed');
            const { verifyMessage } = await import('near-api-js/nep413');
            const provider = new JsonRpcProvider({ url: getCurrentRpcUrl() }, { retries: 1 });
            // near-api-js defaults this lookup to optimistic. Only a final full-access key is eligible.
            const viewKey = provider.viewAccessKey.bind(provider);
            provider.viewAccessKey = args => viewKey({ ...args, finalityQuery: { finality: 'final' } });
            await verifyMessage({ signerAccountId: accountId, signerPublicKey: publicKey, signature,
                payload: { message, nonce, recipient: origin }, provider });
            await checkAccount(signer, { accountId, publicKey });
            if (attempt !== generation || window.location.origin !== origin) throw new Error('wallet_changed');
            const ckdKey = hkdf(sha256, signature, nonce, utf8('youtick.wallet.ticket-input.v1'), 32);
            const wallet = Object.freeze({ accountId, publicKey, ckdKey });
            current = { keyDigest: hexEncode(sha256(ckdKey)), wallet, signer, origin, market: config.marketContractId, busy: false };
            return wallet;
        } finally {
            signature.fill(0);
        }
    } catch {
        throw new Error('wallet_unavailable');
    } finally {
        connecting = false;
    }
}

export async function disconnectDirectWallet(): Promise<void> {
    generation++;
    const previous = current;
    current = undefined;
    previous?.wallet.ckdKey.fill(0);
    if (previous) await previous.signer.signOut({ network: 'testnet' }).catch(() => undefined);
}

// Never derive a creator from its replacement key. Only a final Market read can resolve
// the active key, including the original key before the first recovery.
async function resolveStudioCreator(market: string, receiver: string, method: string, args: Record<string, unknown>) {
    let publicKey: unknown;
    if (receiver === market && method === 'bind_creator_wallet') publicKey = args.creator_public_key;
    else if (receiver === TESTNET_USDC && method === 'ft_transfer_call' && args.receiver_id === market && typeof args.msg === 'string') {
        const msg = JSON.parse(args.msg);
        if (msg?.action === 'create_studio_job') publicKey = msg.creator_public_key;
    }
    if (publicKey === undefined) return null;
    if (typeof publicKey !== 'string' || !publicKey.startsWith('ed25519:') || PublicKey.fromString(publicKey).toString() !== publicKey) throw new Error('wallet_changed');
    const creator = await viewContract<unknown>(getProvider(), market, 'resolve_studio_creator', { creator_public_key: publicKey });
    if (typeof creator !== 'string' || !/^[a-f0-9]{64}$/.test(creator)) throw new Error('wallet_changed');
    return creator;
}

// The Studio key approves the exact job and fee. The bound wallet separately approves the transfer.
function validStudioUpload(market: string, payer: string, amount: string, msg: Record<string, string>, creator: string) {
    const fields = ['action', 'creator_public_key', 'creator_signature', 'expected_source_bytes', 'job_id', 'price_usdc',
        'profile_config_sha256', 'profile_id', 'title', 'upload_key_expires_at_ms', 'upload_public_key'];
    if (Object.keys(msg).sort().join() !== fields.join() || !fields.every(key => typeof msg[key] === 'string')) return false;
    const { creator_public_key: creatorKey, creator_signature: signature, upload_public_key: uploadKey } = msg;
    const ttl = Number(msg.upload_key_expires_at_ms) - Date.now();
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(msg.job_id) || !msg.title.trim() || /[\p{Cc}]/u.test(msg.title) || utf8(msg.title).length > 200
        || !/^[1-9]\d{0,38}$/.test(msg.price_usdc) || BigInt(msg.price_usdc) < 5_000_000n
        || !/^[1-9]\d{0,10}$/.test(msg.expected_source_bytes) || String(uploadFeeMicro(BigInt(msg.expected_source_bytes))) !== amount
        || msg.profile_id !== STREAM_PROFILE.profile_id || msg.profile_config_sha256 !== STREAM_PROFILE.profile_config_sha256
        || !/^\d{13}$/.test(msg.upload_key_expires_at_ms) || ttl <= 60_000 || ttl > 86_400_000
        || !uploadKey.startsWith('ed25519:') || PublicKey.fromString(uploadKey).toString() !== uploadKey
        || uploadKey === creatorKey || !creatorKey.startsWith('ed25519:') || base64Encode(base64Decode(signature)) !== signature) return false;
    const message = ['youtick.studio.v1', 'testnet', market, 'create_studio_job', creator, payer, msg.job_id,
        hexEncode(sha256(utf8(msg.title))), msg.price_usdc, msg.expected_source_bytes, msg.profile_id,
        msg.profile_config_sha256, uploadKey, msg.upload_key_expires_at_ms, amount].join('\n');
    return PublicKey.fromString(creatorKey).verify(utf8(message), base64Decode(signature));
}

function validCall(market: string, wallet: DirectWallet, receiver: string, method: string, args: Record<string, unknown>,
    gas: string, deposit: string, creator: string | null, ticketIndex?: number): boolean {
    if (method === 'ft_transfer_call') {
        if (receiver !== TESTNET_USDC || deposit !== '1'
            || Object.keys(args).sort().join() !== 'amount,msg,receiver_id' || args.receiver_id !== market
            || typeof args.amount !== 'string' || !/^[1-9]\d{0,38}$/.test(args.amount) || typeof args.msg !== 'string') return false;
        const msg = JSON.parse(args.msg);
        if (JSON.stringify(msg) !== args.msg) return false;
        if (msg?.action === 'create_studio_job') {
            return creator !== null && ticketIndex === undefined && gas === '100000000000000'
                && validStudioUpload(market, wallet.accountId, args.amount, msg, creator);
        }
        return gas === '300000000000000' && ticketIndex !== undefined && msg?.action === 'buy_ticket_v2'
            && msg.ticket_public_key === ticketKey(deriveRootKey(wallet.ckdKey), ticketIndex).publicKey
            && Number(msg.vat?.expires_at_ms) > Date.now() + 60_000 && Number(msg.device?.expires_at_ms) > Date.now() + 60_000;
    }
    if (receiver !== market || gas !== '100000000000000') return false;
    if (method === 'withdraw_creator_balance') return deposit === '0' && Object.keys(args).length === 0;
    if (!creator || method !== 'bind_creator_wallet' || deposit !== '1' || Object.keys(args).sort().join() !== 'creator_public_key,expires_at_ms,signature'
        || typeof args.creator_public_key !== 'string' || !args.creator_public_key.startsWith('ed25519:')
        || typeof args.signature !== 'string' || typeof args.expires_at_ms !== 'string' || !/^\d{13}$/.test(args.expires_at_ms)
        || Number(args.expires_at_ms) <= Date.now() || Number(args.expires_at_ms) > Date.now() + 300_000) return false;
    // Validate Studio consent locally before prompting the wallet, even though Market checks it again.
    const message = ['youtick.studio.v1', 'testnet', market, method, creator, wallet.accountId, args.expires_at_ms].join('\n');
    return PublicKey.fromString(args.creator_public_key).verify(utf8(message), base64Decode(args.signature));
}

/** A wallet response never proves the operation. Callers must check the final Market effect. */
export async function walletCall(wallet: DirectWallet, contractId: string, method: string, args: Record<string, unknown>,
    gas: string, deposit: string, ticketIndex?: number, signal?: AbortSignal): Promise<void> {
    const binding = current;
    if (!binding || binding.wallet !== wallet || binding.origin !== window.location.origin || binding.busy) throw new Error('wallet_changed');
    binding.busy = true;
    let submitted = false;
    try {
        const payload = structuredClone(args);
        await readAccessKey(wallet.accountId, wallet.publicKey);
        const creator = await resolveStudioCreator(binding.market, contractId, method, payload);
        await checkAccount(binding.signer, wallet);
        // Recheck expiry, wallet continuity and signatures after all asynchronous lookups.
        if (signal?.aborted || current !== binding || binding.keyDigest !== hexEncode(sha256(wallet.ckdKey))
            || !validCall(binding.market, wallet, contractId, method, payload, gas, deposit, creator, ticketIndex)) throw new Error('wallet_changed');
        submitted = true;
        const result = await binding.signer.signAndSendTransaction({
            network: 'testnet', signerId: wallet.accountId, receiverId: contractId,
            actions: [{ type: 'FunctionCall', params: { methodName: method, args: payload, gas, deposit } }],
        });
        if (current !== binding || result?.transaction?.signer_id !== wallet.accountId
            || result.transaction.receiver_id !== contractId || result.transaction.public_key !== wallet.publicKey) {
            throw new Error('wallet_pending');
        }
    } catch {
        throw new Error(submitted ? 'wallet_pending' : 'wallet_changed');
    } finally {
        binding.busy = false;
    }
}
