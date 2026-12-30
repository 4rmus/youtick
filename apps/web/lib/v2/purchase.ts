// The direct wallet and legacy delegated checkout share VAT, ticket/device binding and final confirmation.
import { isStreamPublication } from '../../../../protocol/paid-media-v1/stream';
import { base64Decode, base64Encode } from '../crypto/codec';
import { PublicKey, actions, buildDelegateAction, encodeDelegateAction } from 'near-api-js';
import { requestDelegateApproval, type OidcEnvironment, type PopupLike } from '../near-auth/oidc';
import { deriveRootKey, ticketKey, type TicketKey } from '../ticket-keys/keys';
import { buildPurchaseTransferArgs, signatureExpiry, type VatAttestation } from '../ticket-keys/messages';
import { testnetWalletAccount, walletCall, walletConfigured, type DirectWallet } from './direct-wallet';
import type { V2Config } from './config';
import type { DeviceKey } from './device-key';
import { deviceIsListed, playableStatus, readTicket, type MarketTicket, type ViewContract } from './tickets';

/** Must match workers/relayer/src/purchase.ts: the relayer rebuilds these exact bytes. */
export const PURCHASE_GAS = 300_000_000_000_000n;
export const PURCHASE_DEPOSIT = 1n;
/** Blocks the approval stays valid for; the relayer accepts at most 1,200. */
export const DELEGATE_TTL_BLOCKS = 600n;

export interface PurchaseArgs {
    receiver_id: string;
    amount: string;
    msg: string;
}

export function purchaseDelegateBytes(input: {
    senderId: string; publicKey: string; usdcContractId: string; args: PurchaseArgs; nonce: bigint; maxBlockHeight: bigint;
}): Uint8Array {
    return encodeDelegateAction(buildDelegateAction({
        senderId: input.senderId,
        receiverId: input.usdcContractId,
        publicKey: PublicKey.fromString(input.publicKey),
        nonce: input.nonce,
        maxBlockHeight: input.maxBlockHeight,
        actions: [actions.functionCall('ft_transfer_call', { ...input.args }, PURCHASE_GAS, PURCHASE_DEPOSIT)],
    }));
}

export interface CheckoutDeps {
    view: ViewContract;
    /** Final-state access key of the user's account: nonce and the block height it was read at. */
    accessKey: (accountId: string, publicKey: string) => Promise<{ nonce: bigint; blockHeight: bigint }>;
    fetch?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    oidc?: OidcEnvironment;
    randomNonce?: () => string;
}

export class CheckoutError extends Error {}

async function postJson(fetcher: typeof fetch, url: string, body: unknown): Promise<{ status: number; value: Record<string, unknown> }> {
    let response: Response;
    try {
        response = await fetcher(url, {
            method: 'POST', cache: 'no-store', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(45_000),
        });
    } catch {
        throw new CheckoutError('checkout_unavailable');
    }
    const value = await response.json().catch(() => ({})) as Record<string, unknown>;
    return { status: response.status, value };
}

function errorCode(value: Record<string, unknown>, fallback: string): string {
    return typeof value.error === 'string' && /^[a-z_]{1,64}$/.test(value.error) ? value.error : fallback;
}

interface Checkout {
    config: V2Config;
    paymentServiceUrl: string;
    usdcContractId: string;
    publicationId: string;
    expectedPriceUsdc: string;
    ticketIndex: number;
    device: DeviceKey;
    deps: CheckoutDeps;
}

async function purchaseArgs(input: Checkout, ticket: TicketKey): Promise<PurchaseArgs> {
    const { config, deps } = input;
    const vat = await postJson(deps.fetch ?? fetch, `${input.paymentServiceUrl}/v1/vat-attestations`, {
        ticket_id: ticket.ticketId, publication_id: input.publicationId,
    });
    if (vat.status !== 200) throw new CheckoutError(errorCode(vat.value, 'vat_unavailable'));
    const attestation = vat.value as unknown as VatAttestation & { gross_usdc_micro: string };
    if (attestation.gross_usdc_micro !== input.expectedPriceUsdc) throw new CheckoutError('price_mismatch');
    const transfer = buildPurchaseTransferArgs({
        binding: { network: config.auth.network, contractId: config.marketContractId }, ticket, publicationId: input.publicationId,
        grossUsdcMicro: attestation.gross_usdc_micro,
        device: { sessionPublicKey: input.device.sessionPublicKey, certificateSha256: input.device.certificateSha256 },
        expiresAtMs: signatureExpiry((deps.now ?? Date.now)()),
        vat: { vat_usdc_micro: attestation.vat_usdc_micro, expires_at_ms: attestation.expires_at_ms, key_version: attestation.key_version, signature: attestation.signature },
    });
    if (config.direct) {
        // Direct payments bypass the legacy relayer's preflight. Check the attestation against
        // the key in final Market state before asking the wallet to send any USDC.
        const { key_version, vat_usdc_micro, expires_at_ms, signature } = attestation;
        const validity = Number(expires_at_ms) - (deps.now ?? Date.now)();
        if (validity <= 60_000 || validity > 3_600_000) throw new CheckoutError('signature_expired');
        const key = await deps.view<string | null>(config.marketContractId, 'get_vat_public_key', { key_version: Number(key_version) });
        const message = ['youtick.market-v2.vat.v1', config.auth.network, config.marketContractId, ticket.ticketId,
            input.publicationId, transfer.amount, vat_usdc_micro, expires_at_ms, key_version].join('\n');
        if (!key?.startsWith('ed25519:') || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)
            || base64Encode(base64Decode(signature)) !== signature
            || !PublicKey.fromString(key).verify(new TextEncoder().encode(message), base64Decode(signature))) {
            throw new CheckoutError('price_mismatch');
        }
    }
    return transfer;
}

async function confirmTicket(input: Checkout, ticket: TicketKey, creatorId?: string): Promise<MarketTicket> {
    const { config, deps } = input;
    const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 0; attempt < 10; attempt += 1) {
        const onChain = await readTicket(deps.view, config.marketContractId, ticket.ticketId).catch(() => null);
        if (onChain) {
            if (onChain.rail !== 'crypto' || onChain.ticket_public_key !== ticket.publicKey || onChain.publication_id !== input.publicationId
                || onChain.gross_usdc_micro !== input.expectedPriceUsdc || !playableStatus(onChain.status)
                || (creatorId && (onChain.creator_id !== creatorId
                    || !deviceIsListed(onChain, input.device.sessionPublicKey, (deps.now ?? Date.now)())))) throw new CheckoutError('purchase_not_confirmed');
            return onChain;
        }
        await sleep(2_000);
    }
    throw new CheckoutError('purchase_not_confirmed');
}

export async function hasCreatorWallet(config: V2Config, view: ViewContract, publicationId: string, creatorId?: string) {
    if (!walletConfigured(config) || !creatorId || !/^[a-f0-9]{64}$/.test(creatorId)) return false;
    const [direct, address] = await Promise.all([
        view(config.marketContractId, 'is_direct_studio_job', { job_id: publicationId }),
        view(config.marketContractId, 'get_creator_wallet', { creator_id: creatorId }),
    ]);
    return direct === true && testnetWalletAccount(address);
}

/** The wallet alone derives and pays for this ticket. Never resend after a wallet prompt. */
export async function buyWalletTicket(input: Checkout & { wallet: DirectWallet; creatorId: string; signal?: AbortSignal }) {
    const { config, wallet, deps, creatorId, publicationId } = input;
    if (config.paymentServiceUrl !== input.paymentServiceUrl || !walletConfigured(config)) throw new CheckoutError('checkout_unavailable');
    const ticket = ticketKey(deriveRootKey(wallet.ckdKey), input.ticketIndex);
    const [item, payout, existing, governance] = await Promise.all([
        deps.view<{ publication_id: string; creator_id: string; price_usdc: string; availability: string } | null>(
            config.marketContractId, 'get_publication', { publication_id: publicationId }),
        hasCreatorWallet(config, deps.view, publicationId, creatorId),
        readTicket(deps.view, config.marketContractId, ticket.ticketId),
        deps.view<{ new_purchases_paused: boolean }>(config.marketContractId, 'get_governance_state', {}),
    ]);
    if (!item || item.publication_id !== publicationId || item.availability !== 'ACTIVE' || item.creator_id !== creatorId
        || !payout || !isStreamPublication(item) || governance?.new_purchases_paused !== false) throw new CheckoutError('publication_unavailable');
    if (existing) throw new CheckoutError('ticket_exists');
    if (item.price_usdc !== input.expectedPriceUsdc) throw new CheckoutError('price_mismatch');
    input.signal?.throwIfAborted();
    const args = await purchaseArgs(input, ticket);
    try {
        await walletCall(wallet, input.usdcContractId, 'ft_transfer_call', { ...args }, String(PURCHASE_GAS),
            String(PURCHASE_DEPOSIT), input.ticketIndex, input.signal);
    } catch (error) {
        if (!(error instanceof Error && error.message === 'wallet_pending')) throw new CheckoutError('wallet_changed');
        // The wallet may have broadcast successfully before disconnecting. Only read the original ticket.
    }
    return confirmTicket(input, ticket, creatorId);
}

/** Legacy checkout. The caller reserves an unused index. A collision is refunded by Market. */
export async function buyTicket(input: Checkout & {
    session: { accountId: string; publicKey: string; ckdKey: Uint8Array };
    popup: PopupLike;
    redirectUri: string;
}): Promise<MarketTicket> {
    const { config, session, deps } = input;
    if (config.direct || !config.auth.provider || config.privateLoginFingerprint) {
        if (!input.popup.closed) input.popup.close();
        throw new CheckoutError('checkout_unavailable');
    }
    const fetcher = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    const ticket = ticketKey(deriveRootKey(session.ckdKey), input.ticketIndex);
    const closePopup = () => { if (!input.popup.closed) input.popup.close(); };

    let args: PurchaseArgs;
    let nonce: bigint;
    let maxBlockHeight: bigint;
    let bytes: Uint8Array;
    try {
        args = await purchaseArgs(input, ticket);
        const key = await deps.accessKey(session.accountId, session.publicKey);
        nonce = key.nonce + 1n;
        maxBlockHeight = key.blockHeight + DELEGATE_TTL_BLOCKS;
        bytes = purchaseDelegateBytes({ senderId: session.accountId, publicKey: session.publicKey, usdcContractId: input.usdcContractId, args, nonce, maxBlockHeight });
    } catch (error) {
        closePopup();
        throw error instanceof CheckoutError ? error : new CheckoutError(error instanceof Error && /^[a-z_]{1,64}$/.test(error.message) ? error.message : 'checkout_failed');
    }

    const accessToken = await requestDelegateApproval(input.popup, {
        issuer: config.auth.provider.issuer, clientId: config.auth.clientId, redirectUri: input.redirectUri,
        nonce: deps.randomNonce?.() ?? crypto.randomUUID(), audience: config.auth.provider.signingAudience, delegateBytes: bytes,
    }, deps.oidc);

    // The signing token is sent once: it expires within about a minute, and the user's nonce moves
    // once the relay lands, so a pending purchase is followed by its id on the status route.
    const relay = (url: string, body: unknown) => postJson(fetcher, url, body).catch(() => {
        throw new CheckoutError('purchase_pending');
    });
    let relayed = await relay(`${config.relayerUrl}/v1/purchases`, {
        access_token: accessToken, args, nonce: nonce.toString(), max_block_height: maxBlockHeight.toString(),
    });
    const purchaseId = relayed.value?.purchaseId;
    for (let attempt = 0; relayed.status !== 200; attempt += 1) {
        if (relayed.status !== 202 || typeof purchaseId !== 'string' || !/^[0-9a-f]{64}$/.test(purchaseId) || attempt >= 20) {
            if (relayed.status >= 500 || !relayed.value) throw new CheckoutError('purchase_pending');
            const code = errorCode(relayed.value, 'purchase_pending');
            // A failed status read cannot undo a relay that already accepted the approval.
            if (attempt > 0 && !['approval_rejected', 'approval_expired'].includes(code)) throw new CheckoutError('purchase_pending');
            throw new CheckoutError(code);
        }
        await sleep(3_000);
        relayed = await relay(`${config.relayerUrl}/v1/purchases/status`, { purchase_id: purchaseId });
    }
    return confirmTicket(input, ticket);
}
