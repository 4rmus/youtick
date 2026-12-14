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
    const bytes: unknown = payload?.result?.result;
    if (payload?.error || !Array.isArray(bytes) || bytes.length > 2 * 1024 * 1024
        || !bytes.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
        throw new Error('invalid_near_view_response');
    }
    return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes))) as T;
}
