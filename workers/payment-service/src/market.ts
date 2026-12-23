import { throttleDelay } from '../../../protocol/youtick-market-v2/rpc-backoff';
import { isStreamPublication } from '../../../protocol/paid-media-v1/stream';
// Final-state reads from Market V2.
export type View = <T>(contractId: string, method: string, args: Record<string, unknown>) => Promise<T>;

export class TemporaryRpcError extends Error {
    constructor(readonly reason: 'network' | 'timeout' | 'rate_limit' | 'upstream' | 'node', readonly delayMs = 0) {
        super('rpc_unavailable');
    }
}

export function rpcView(rpcUrl: string, fetcher: typeof fetch = (...args) => fetch(...args), blockHash?: string): View {
    return async <T>(contractId: string, method: string, args: Record<string, unknown>): Promise<T> => {
        let body: { result?: { result?: unknown; block_hash?: string; error?: unknown }; error?: { name?: string; cause?: { name?: string } } } | null;
        const signal = AbortSignal.timeout(6_000);
        try {
            const response = await fetcher(rpcUrl, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
                body: JSON.stringify({ jsonrpc: '2.0', id: 'payment-service', method: 'query', params: {
                    request_type: 'call_function', ...(blockHash ? { block_id: blockHash } : { finality: 'final' }),
                    account_id: contractId, method_name: method,
                    args_base64: btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(args)))),
                } }),
            });
            if (response.status === 429) throw new TemporaryRpcError('rate_limit', throttleDelay(response));
            if (response.status >= 500) throw new TemporaryRpcError('upstream');
            body = response.ok ? await response.json() : null;
        } catch (error) {
            if (error instanceof TemporaryRpcError) throw error;
            if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) throw new TemporaryRpcError('timeout');
            if (error instanceof TypeError) throw new TemporaryRpcError('network');
            throw new Error('rpc_unavailable');
        }
        const cause = body?.error?.cause?.name ?? body?.error?.name;
        if (cause === 'TIMEOUT_ERROR' || cause === 'INTERNAL_ERROR') throw new TemporaryRpcError('node');
        const bytes = body?.result?.result;
        if (!body || body.error || body.result?.error || (blockHash && body.result?.block_hash !== blockHash) || !Array.isArray(bytes)
            || bytes.length > 64 * 1024 || !bytes.every(b => Number.isInteger(b) && b >= 0 && b <= 255)) throw new Error('rpc_unavailable');
        return JSON.parse(new TextDecoder().decode(Uint8Array.from(bytes as number[]))) as T;
    };
}

/** Market checks the device expiry at execution. A wall clock or a missing tx alone cannot prove absence. */
export async function expiredWithoutTicket(rpcUrl: string, contractId: string, ticketId: string, expiryMs: number,
    fetcher: typeof fetch = fetch): Promise<boolean> {
    const response = await fetcher(rpcUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(6_000),
        body: JSON.stringify({ jsonrpc: '2.0', id: 'card-final', method: 'block', params: { finality: 'final' } }),
    });
    if (!response.ok) throw new Error('rpc_unavailable');
    const body = await response.json() as { result?: { header?: { hash?: unknown; timestamp_nanosec?: unknown } }; error?: unknown };
    const { hash, timestamp_nanosec: nanos } = body?.result?.header ?? {};
    if (body?.error || typeof hash !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(hash)
        || typeof nanos !== 'string' || !/^[0-9]{19}$/.test(nanos)) throw new Error('rpc_unavailable');
    if (BigInt(nanos) / 1_000_000n < BigInt(expiryMs)) return false;
    return await rpcView(rpcUrl, fetcher, hash)(contractId, 'get_ticket', { ticket_id: ticketId }) === null;
}

export interface PublicationView {
    publication_id: string;
    creator_id?: string;
    price_usdc: string;
    profile_id: string;
    profile_config_sha256: string;
    availability: string;
}

export async function readPurchasablePublication(view: View, contractId: string, publicationId: string) {
    const publication = await view<PublicationView | null>(contractId, 'get_publication', { publication_id: publicationId });
    if (!publication || publication.publication_id !== publicationId) throw new Error('publication_not_found');
    if (!isStreamPublication(publication) || publication.availability !== 'ACTIVE') throw new Error('publication_not_available');
    if (typeof publication.price_usdc !== 'string' || !/^[1-9][0-9]{0,30}$/.test(publication.price_usdc)) throw new Error('rpc_unavailable');
    return { price: BigInt(publication.price_usdc), creatorId: publication.creator_id };
}
