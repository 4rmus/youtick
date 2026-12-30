import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startChain } from './chain.mjs';

const { KeyPair } = createRequire(new URL('../../workers/relayer/package.json', import.meta.url))('near-api-js');
const fresh = () => KeyPair.fromRandom('ed25519');
const roles = () => ({ relayer: fresh(), bridge: fresh(), payments: fresh(), vat: fresh() });

async function ports(t, handler) {
    const tmp = mkdtempSync(join(tmpdir(), 'youtick-chain-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const server = createServer(handler);
    const network = createServer();
    await Promise.all([server, network].map(node => once(node.listen(0, '127.0.0.1'), 'listening')));
    const options = { directory: join(tmp, 'sandbox'), port: server.address().port, networkPort: network.address().port, keys: roles() };
    network.close();
    if (handler) t.after(() => server.close());
    else server.close();
    return options;
}

test('rejects URL injection and shared role keys before starting the node', async () => {
    await assert.rejects(startChain({ port: '3030@example.invalid', networkPort: 3031 }), /distinct local ports/);
    const keys = roles();
    keys.payments = keys.bridge;
    await assert.rejects(startChain({ port: 3130, networkPort: 3131, keys }), /independent test keys/);
});

test('never patches or signs against another node on the RPC port', async t => {
    const methods = [];
    const options = await ports(t, async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        methods.push(JSON.parse(body).method);
        res.end(JSON.stringify({ id: 1, jsonrpc: '2.0', result: { chain_id: 'testnet' } }));
    });
    await assert.rejects(startChain(options), /unexpected NEAR Sandbox network/);
    assert.deepEqual(methods, ['status']);
});

test('starts an isolated Market V2, verifies final state and shuts down', async t => {
    const options = await ports(t);
    const chain = await startChain(options);
    try {
        assert.equal(chain.rpcUrl, 'http://127.0.0.1:' + options.port);
        const config = JSON.parse(readFileSync(join(options.directory, 'config.json'), 'utf8'));
        assert.equal(config.network.addr, '127.0.0.1:' + options.networkPort);
        assert.equal(config.network.boot_nodes, '');
        assert.equal(config.network.experimental.network_config_overrides.outbound_disabled, true);
        assert.deepEqual(config.network.trusted_stun_servers, []);
        assert.deepEqual(config.telemetry.endpoints, []);
        assert.equal(config.rpc.enable_debug_rpc, false);
        assert.equal(config.rpc.prometheus_addr, null);
        assert.deepEqual(config.rpc.cors_allowed_origins, []);
    } finally {
        await chain.close();
    }
    assert.ok(chain.child.exitCode !== null || chain.child.signalCode !== null);
});
