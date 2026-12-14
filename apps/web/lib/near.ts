import { parseViewResponse, viewBody } from './near-view';
import { FailoverRpcProvider, JsonRpcProvider } from 'near-api-js';
import { getRpcEndpoints, withRpcFailover } from './rpc-failover';

export async function viewContract<T>(
    _provider: FailoverRpcProvider,
    contractId: string,
    methodName: string,
    args: Record<string, unknown> = {},
): Promise<T> {
    // The server read proxy has a 6s budget; include response delivery and abort the whole read.
    const signal = AbortSignal.timeout(6_500);
    return withRpcFailover(async (rpcUrl) => {
        const response = await fetch(rpcUrl, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
            body: viewBody(contractId, methodName, args),
        });
        return parseViewResponse<T>(response);
    }, 1);
}

export function getProvider(): FailoverRpcProvider {
    return new FailoverRpcProvider(
        getRpcEndpoints().map((url) => new JsonRpcProvider({ url })),
    );
}
