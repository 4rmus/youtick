import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { localIssuer } from './identity.mjs';
import { localRpc, market } from './runtime.mjs';

test('local sign-in is limited to two fixtures and each observed nonce can be consumed once', () => {
    const issuer = localIssuer();
    const nonce = randomBytes(32).toString('base64url');
    assert.equal(issuer.issue({ nonce, actor: 'artist' }), null);
    issuer.remember(nonce);
    assert.equal(issuer.issue({ nonce, actor: 'admin' }), null);
    assert.ok(issuer.issue({ nonce, actor: 'viewer' }));
    assert.equal(issuer.issue({ nonce, actor: 'artist' }), null);
    assert.equal(issuer.publicKeys(new Request('https://example.invalid')).status, 403);
});

test('refuses remote RPCs, control methods and calls to a stopped node', async () => {
    for (const rpcUrl of ['https://rpc.testnet.near.org', 'http://127.0.0.1:3030@other.invalid', 'https://127.0.0.1:3030']) {
        assert.throws(() => localRpc({ rpcUrl }), /Non-local/);
    }
    const rpc = localRpc({ rpcUrl: 'http://127.0.0.1:3030', child: { exitCode: 0 } });
    const query = { method: 'query', params: { account_id: market.market, request_type: 'call_function',
        method_name: 'get_publications_count', args_base64: 'e30=' } };
    await assert.rejects(rpc.publicView(query), /stopped/);
    await assert.rejects(rpc.query('sandbox_patch_state'), /Read required/);
    assert.equal((await rpc.publicView({ method: 'send_tx' })).status, 403);
    for (const change of [{ account_id: 'other.testnet' }, { request_type: 'view_state' }, { method_name: 'pause_new_purchases' }]) {
        assert.equal((await rpc.publicView({ ...query, params: { ...query.params, ...change } })).status, 403);
    }
    assert.equal((await rpc.rpc(new Request('https://rpc.invalid/', { method: 'POST',
        body: JSON.stringify({ method: 'sandbox_patch_state' }) }))).status, 403);
});
