// LOCAL_TEST. One shared start per ratio, including login through first playback.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { KeyPair, SignedTransaction } from 'near-api-js';
import { it, vi } from 'vitest';
import { deriveRootKey, ticketKey } from '../../../apps/web/lib/ticket-keys/keys';
import { deviceCertificate } from '../../../apps/web/lib/v2/device-key';
import { linkDevice } from '../../../apps/web/lib/v2/devices';
import { findOwnedTickets } from '../../../apps/web/lib/v2/tickets';
import { CONTRACT_ID, ORIGIN, createStreamKeys, DELIVERY_HOST } from '../src/stream-test-harness';
import { loginFixture } from './login.mjs';
import { emit, size, summary, wave } from './measure.mjs';
import { publication } from './orders.mjs';
import { playbackFixture } from './playback.mjs';

const network = 'testnet';
const config = { auth: { network }, marketContractId: CONTRACT_ID, relayerUrl: 'https://relay.invalid' };
const stats = values => ({ count: values.length, ...summary(values), within30s: values.filter(ms => ms <= 30_000).length });

function device(sessionPublicKey) {
    const certificate = deviceCertificate({ network, contractId: CONTRACT_ID, origin: ORIGIN, sessionPublicKey });
    return { sessionPublicKey, certificate, certificateSha256: createHash('sha256').update(certificate).digest('hex') };
}

function listed(session, certificate) {
    const now = Date.now();
    return { session_public_key: session, certificate_sha256: certificate,
        authorized_at_ms: String(now), expires_at_ms: String(now + 30 * 86_400_000) };
}

function marketFixture(direct) {
    const tickets = new Map();
    let links = 0, scans = 0;
    function register(viewer, seed) {
        const { publicKey, ticketId } = ticketKey(deriveRootKey(seed), 0);
        viewer.ticketId = ticketId;
        // For the recovery cohort only the old phone's public registration survives.
        const original = device(viewer.recover ? KeyPair.fromRandom('ed25519').getPublicKey().toString() : viewer.session);
        tickets.set(ticketId, {
            ticket_id: ticketId, ticket_public_key: publicKey, publication_id: publication.publication_id,
            creator_id: publication.creator_id, status: 'purchased', rail: 'card', purchased_at_ms: String(Date.now()),
            gross_usdc_micro: '0', device_epoch: 0, card: { gross_minor: '500', currency: 'USD' },
            devices: [listed(original.sessionPublicKey, original.certificateSha256)],
        });
    }
    async function view(contract, method, args) {
        assert.equal(contract, CONTRACT_ID);
        if (method === 'get_tickets') {
            scans++;
            assert.equal(args.ticket_ids.length, 20);
            return args.ticket_ids.map(id => tickets.get(id) ?? null);
        }
        if (method === 'get_ticket') return tickets.get(args.ticket_id) ?? null;
        if (method === 'get_publication' && args.publication_id === publication.publication_id) return publication;
        if (method === 'get_storage_reserve_status') return { reserve_runway_bytes: '1000000' };
        throw new Error('unexpected_view');
    }
    const near = {
        view,
        accessKey: async () => ({ fullAccess: !direct, nonce: BigInt(links), blockHash: '1'.repeat(32),
            permission: direct ? { FunctionCall: { receiver_id: CONTRACT_ID, allowance: '1000000000000000000000000',
                method_names: ['activate_card_upload', 'add_device', 'revoke_device'] } } : 'FullAccess' }),
        async sendTx(bytes) {
            // Only the actual relayer's signed add_device can change the simulated Market.
            const { transaction } = SignedTransaction.decode(Buffer.from(bytes, 'base64'));
            const call = transaction.actions[0].functionCall;
            assert.ok(transaction.receiverId === CONTRACT_ID && transaction.actions.length === 1);
            assert.ok(call.methodName === 'add_device' && call.deposit === 0n && Number(transaction.nonce) === links + 1);
            const args = JSON.parse(Buffer.from(call.args).toString());
            const ticket = tickets.get(args.ticket_id);
            assert.ok(ticket.status === 'purchased' && ticket.devices.length === 1);
            assert.ok(ticket.devices[0].session_public_key !== args.session_public_key);
            assert.ok(args.device_epoch === String(ticket.device_epoch) && Number(args.expires_at_ms) > Date.now());
            assert.ok(args.certificate_sha256 === device(args.session_public_key).certificateSha256);
            ticket.devices.push(listed(args.session_public_key, args.certificate_sha256));
            links++;
            return { kind: 'success', value: null };
        },
    };
    return { tickets, register, near, counts: () => ({ links, scans }) };
}

async function burst(total, percent, google) {
    const recovering = total * percent / 100;
    const viewers = Array.from({ length: total }, (_, id) => ({ id, recover: id % 100 < percent }));
    const market = marketFixture(google);
    const login = await loginFixture(viewers, market, google);
    try {
        await measure(viewers, market, login, percent, recovering, google);
    } finally {
        login.close?.();
    }
}

async function measure(viewers, market, login, percent, recovering, google) {
    const total = viewers.length;
    assert.equal(market.tickets.size, total);
    const signers = Array.from({ length: 4 }, () => KeyPair.fromRandom('ed25519'));
    const bridge = await playbackFixture(market.tickets, await createStreamKeys(), signers, 0);
    if (google) {
        // playbackFixture already blocks everything but the synthetic Bridge and RPC.
        const mockBridge = globalThis.fetch;
        vi.stubGlobal('fetch', (url, init) => url === 'https://www.googleapis.com/oauth2/v3/certs'
            ? login.publicKeys() : mockBridge(url, init));
    }
    const deps = {
        view: market.near.view,
        fetch: (url, init) => {
            assert.ok(url === config.relayerUrl + '/v1/devices' && init.method === 'POST');
            return login.post('devices', JSON.parse(init.body));
        },
    };
    const logins = [], direct = [], recovered = [];
    let denied = 0;
    const start = performance.now();
    const jobs = viewers.map(async viewer => {
        await login.authenticate(viewer);
        logins.push(performance.now() - start);
        const ticket = market.tickets.get(viewer.ticketId);
        if (viewer.recover) {
            const result = await findOwnedTickets(deps.view, CONTRACT_ID, [{ gateAccountId: 'private:v1', ckdKey: viewer.key }]);
            assert.ok(result.tickets.length === 1 && result.tickets[0].ticket.ticket_id === viewer.ticketId);
            const rejected = await bridge.access(viewer);
            const error = await rejected.json();
            assert.ok(rejected.status === 403 && error.error === 'playback_denied' && !error.token && !error.hls_url);
            assert.ok(ticket.devices.length === 1 && ticket.status === 'purchased');
            denied++;
            const linked = await linkDevice({ config, deviceSession: viewer.login, device: device(viewer.session),
                ticketKey: result.tickets[0].key, deps });
            assert.ok(linked.devices.length === 2 && linked.devices[1].session_public_key === viewer.session);
        } else {
            // Ready holders already know the index. Still check the returned key matches the original purchase.
            assert.ok(ticketKey(deriveRootKey(viewer.key), 0).ticketId === viewer.ticketId);
        }
        viewer.key.fill(0);
        delete viewer.key;
        const response = await bridge.access(viewer);
        assert.ok(response.status === 200 && ticket.status === 'watched');
        const body = await response.json();
        assert.ok(body.hls_url === 'https://' + DELIVERY_HOST + '/' + body.token + '/manifest/video.m3u8');
        assert.ok(Number(body.expires_at_ms) > Date.now());
        const manifest = await bridge.backend.fetch(body.hls_url);
        assert.ok(manifest.status === 200 && (await manifest.text()).startsWith('#EXTM3U'));
        (viewer.recover ? recovered : direct).push(performance.now() - start);
    });
    const failed = (await Promise.allSettled(jobs)).find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    const elapsedMs = Math.round(performance.now() - start);
    const { scans, links } = market.counts();
    const { sends, peak } = bridge.counts();
    assert.equal(logins.length, total);
    assert.equal(direct.length, total - recovering);
    for (const count of [denied, recovered.length, links, scans]) assert.equal(count, recovering);
    assert.equal(sends, total);
    assert.ok([...market.tickets.values()].every(ticket => ticket.status === 'watched'));
    // Separate checks outside the timed workload.
    await login.checkReplay();
    await wave('device-session', viewers, login.checkSession);
    emit({ stage: 'complete', percent, total, elapsedMs, ...(google ? { identity: 'direct-google' } : {}), login: stats(logins), ready: stats(direct),
        recovered: stats(recovered), combined: stats([...direct, ...recovered]), scans, denied, links, sends, peak });
}

it('checks concurrent managed login, recovery, device authorization and first playback', async () => {
    const total = size(process.env.V2_LOAD_USERS ?? '10000');
    const mode = process.env.V2_LOAD_DIRECT_LOGIN ?? 'false';
    assert.ok(['true', 'false'].includes(mode));
    const google = mode === 'true';
    assert.ok(total % 100 === 0, 'Use a multiple of 100 for exact recovery ratios');
    vi.stubGlobal('fetch', async () => { throw new Error('external_fetch_forbidden'); });
    vi.stubGlobal('console', { ...console, info() {}, warn() {}, error() {}, log() {} });
    try {
        for (const percent of [1, 5, 10]) {
            emit({ scope: 'LOCAL_TEST', stage: 'setup', total, percent, ...(google ? { identity: 'direct-google' } : {}) });
            await burst(total, percent, google);
        }
    } catch (error) {
        // Report a source location only. Never print rejected credentials or signed requests.
        const source = error.stack?.split('\n').slice(1).join('\n').match(/(?:login|managed|playback)\.mjs:\d+/)?.[0];
        emit({ stage: 'failed', source });
        throw new Error('managed_test_failed');
    } finally {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    }
});
