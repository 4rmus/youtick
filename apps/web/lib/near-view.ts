export function viewBody(contractId: string, methodName: string, args: Record<string, unknown>) {
    return JSON.stringify({
        jsonrpc: '2.0', id: 'view-contract', method: 'query',
        params: {
            request_type: 'call_function', account_id: contractId,
            method_name: methodName,
            args_base64: btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(args)))),
            finality: 'final',
        },
    });
}

export async function parseViewResponse<T>(response: Response): Promise<T> {
    if (!response.ok) throw new Error(`near_view_http_${response.status}`);
    const payload = await response.json();
    // Older Market deployments do not export the recovery batch view. Only a
    // method-resolution error can select the legacy path, never a failed read.
    const cause = payload?.error?.cause;
    if (!payload?.result && cause?.name === 'CONTRACT_EXECUTION_ERROR'
        && typeof cause.info?.vm_error === 'string' && /\bMethodNotFound\b/.test(cause.info.vm_error)) {
        throw new Error('near_view_method_not_found');
    }
    const bytes: unknown = payload?.result?.result;
    if (payload?.error || !Array.isArray(bytes) || bytes.length > 2 * 1024 * 1024
        || !bytes.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
        throw new Error('invalid_near_view_response');
    }
    return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes))) as T;
}

export function temporaryViewFailure(error: unknown): boolean {
    return error instanceof Error && (error.name === 'TimeoutError' || error instanceof TypeError
        || ['near_view_http_502', 'near_view_http_503', 'near_view_http_504'].includes(error.message));
}

/** Only for idempotent contract views. Never retry the sign-in or checkout operation itself. */
export async function retryView<T>(read: () => Promise<T>, onLimit?: () => Promise<void>): Promise<T> {
    try {
        return await read();
    } catch (error) {
        if (onLimit && error instanceof Error && error.message === 'near_view_http_429') {
            await onLimit();
        } else {
            if (!temporaryViewFailure(error)) throw error;
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        return read();
    }
}
