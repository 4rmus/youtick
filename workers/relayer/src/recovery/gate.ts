// Public, read-only checks before using a real viewer identity. These endpoints
// share an operator. They cannot select a new verifier, gate or access key.
import { VIEWER_GATE, type ViewerProfile } from './profile';
import { digest, hex } from './salt-store';

const endpoints = ['https://test.rpc.fastnear.com', 'https://archival-rpc.testnet.fastnear.com'];
type Pins = Pick<ViewerProfile, 'gate' | 'codeHash' | 'recoveryKey' | 'verifierSha256'>;
type Key = { public_key: string; access_key: { permission: {
    FunctionCall?: { receiver_id: string; method_names: string[]; allowance: string };
} } };

function need(ok: unknown): asserts ok {
    if (!ok) throw new Error('viewer_gate_unavailable');
}

export async function checkViewerGate(profile: Pins, fetcher = fetch) {
    need(profile.gate === VIEWER_GATE && /^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(profile.codeHash)
        && /^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(profile.recoveryKey)
        && /^[0-9a-f]{64}$/.test(profile.verifierSha256));
    await Promise.all(endpoints.map(async url => {
        async function read<T>(method: 'status' | 'query', params: unknown) {
            const id = 'viewer-gate';
            const res = await fetcher(url, {
                method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
            });
            need(res.status === 200);
            const doc = await res.json<{ jsonrpc: string; id: string; error?: unknown; result?: T & { error?: unknown } }>();
            need(doc.jsonrpc === '2.0' && doc.id === id && !doc.error && doc.result && !doc.result.error);
            return doc.result;
        }
        need((await read<{ chain_id: string }>('status', [])).chain_id === 'testnet');
        const account_id = VIEWER_GATE;
        const account = await read<{ block_hash: string; code_hash: string }>('query', {
            request_type: 'view_account', account_id, finality: 'final',
        });
        const block_id = account.block_hash;
        need(typeof block_id === 'string' && /^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(block_id)
            && account.code_hash === profile.codeHash);
        const access = await read<{ block_hash: string; keys: Key[] }>('query', {
            request_type: 'view_access_key_list', account_id, block_id,
        });
        need(access.block_hash === block_id && Array.isArray(access.keys) && access.keys.length === 1);
        const [key] = access.keys;
        const permission = key.access_key.permission;
        const rule = permission.FunctionCall;
        need(key.public_key === profile.recoveryKey && Object.keys(permission).length === 1 && rule
            && rule.receiver_id === account_id && Array.isArray(rule.method_names)
            && rule.method_names.length === 1 && rule.method_names[0] === 'recover'
            && typeof rule.allowance === 'string' && /^[1-9][0-9]{0,38}$/.test(rule.allowance));
        const state = await read<{ block_hash: string; values: { key: string; value: string }[] }>('query', {
            request_type: 'view_state', account_id, block_id, prefix_base64: 'dms=', include_proof: false,
        });
        need(state.block_hash === block_id && Array.isArray(state.values) && state.values.length === 1);
        const [row] = state.values;
        need(row.key === 'dms=' && typeof row.value === 'string' && row.value.length === 2444);
        const raw = Uint8Array.from(atob(row.value), c => c.charCodeAt(0));
        need(raw.length === 1831 && hex(await digest(raw)) === profile.verifierSha256);
    }));
}
