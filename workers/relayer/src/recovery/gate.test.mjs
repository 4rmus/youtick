import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { checkViewerGate, readRegistry } from './gate';
import { VIEWER_GATE } from './profile';

const vk = Buffer.alloc(2025, 1);
const profile = {
    voters: ['01'.repeat(32), '02'.repeat(32), '03'.repeat(32)], gate: VIEWER_GATE, codeHash: 'A'.repeat(44), recoveryKey: 'ed25519:' + 'B'.repeat(44),
    verifierSha256: createHash('sha256').update(vk).digest('hex'),
};
function fixture(change = () => {}) {
    const calls = [];
    const rpc = async (url, init) => {
        const { method, params, id } = JSON.parse(init.body);
        const host = new URL(url).hostname;
        calls.push({ host, method, params });
        const block_hash = 'C'.repeat(44);
        let result;
        if (method === 'status') result = { chain_id: 'testnet' };
        if (params.request_type === 'view_account') result = { block_hash, code_hash: profile.codeHash };
        if (params.request_type === 'view_access_key_list') result = { block_hash, keys: [{
            public_key: profile.recoveryKey, access_key: { permission: { FunctionCall: {
                receiver_id: VIEWER_GATE, method_names: ['recover'], allowance: '100000000000000000000000',
            } } },
        }] };
        if (params.request_type === 'view_state') {
            const keys = Buffer.alloc(265);
            keys.writeBigUInt64LE(BigInt(Math.floor(Date.now()/300000)));
            keys[8] = 1;
            keys.fill(7, 9, 41);
            const key = params.prefix_base64;
            const raw = { vk, oracles: Buffer.from(profile.voters.join(''), 'hex'), jwks: keys }[atob(key)];
            result = { block_hash, values: [{ key, value: raw.toString('base64') }] };
        }
        if (host.startsWith('archival')) change(result, params);
        return Response.json({ jsonrpc: '2.0', id, result });
    };
    return { calls, rpc };
}

it('reads only the reviewed account and public VK, pinning final state per endpoint', async () => {
    const { rpc, calls } = fixture();
    expect(await checkViewerGate(profile, rpc)).toEqual(['07'.repeat(32)]);
    expect(new Set(calls.map(c => c.host)).size).toBe(2);
    for (const { method, params } of calls) {
        if (method === 'status') continue;
        expect(method).toBe('query');
        expect(params.account_id).toBe(VIEWER_GATE);
        if (params.request_type === 'view_account') expect(params.finality).toBe('final');
        else expect(params.block_id).toBe('C'.repeat(44));
        if (params.request_type === 'view_state') expect(['vk','oracles','jwks']).toContain(atob(params.prefix_base64));
    }
});

it('stops if one RPC reports an incompatible account, key, verifier or final block', async () => {
    const alter = [
        r => { if (r.chain_id) r.chain_id = 'mainnet'; },
        r => { if (r.code_hash) r.code_hash = 'other'; },
        r => { if (r.keys) r.keys.push(r.keys[0]); },
        r => { if (r.keys) r.keys[0].public_key = 'other'; },
        r => { if (r.keys) r.keys[0].access_key.permission = 'FullAccess'; },
        r => { if (r.keys) r.keys[0].access_key.permission.FunctionCall.method_names.push('init'); },
        r => { if (r.keys) r.keys[0].access_key.permission.FunctionCall.receiver_id = 'other.testnet'; },
        r => { if (r.keys) r.keys[0].access_key.permission.FunctionCall.allowance = '0'; },
        r => { if (r.values) r.values[0].value = Buffer.alloc(2025).toString('base64'); },
        r => { if (r.values?.[0].key === btoa('oracles')) r.values[0].value = Buffer.alloc(96).toString('base64'); },
        r => { if (r.values?.[0].key === btoa('jwks')) r.values[0].value = Buffer.alloc(265).toString('base64'); },
        r => { if (r.values) r.block_hash = 'D'.repeat(44); },
    ];
    for (const change of alter) await expect(checkViewerGate(profile, fixture(change).rpc)).rejects.toThrow();
    await expect(checkViewerGate({ ...profile, gate: 'yt-salt-261227.testnet' }, fixture().rpc)).rejects.toThrow();
    await expect(checkViewerGate(profile, async () => new Response(null, { status: 429 }))).rejects.toThrow();
});

it('the independent publisher can maintain the registry while recovery allowance is exhausted', async () => {
    const { rpc } = fixture(r => { if (r.keys) r.keys[0].access_key.permission.FunctionCall.allowance = '0'; });
    await expect(checkViewerGate(profile, rpc)).rejects.toThrow();
    expect(await readRegistry(profile, rpc, 'publish')).toHaveLength(265);
});
