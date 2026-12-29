import assert from 'node:assert/strict';
import { KeyPair, SignedTransaction } from 'near-api-js';
import { vi } from 'vitest';
import handler, { StreamControl } from '../src/index';
import { CONTRACT_ID, ORIGIN, RPC_URL, API, DELIVERY_HOST, createState, createStreamKeys,
    rpcValue, streamBackend, streamEnv } from '../src/stream-test-harness';
import { STREAM_TEST_VALUES as V, streamText } from '../src/stream-test-fixtures';
import { buildPlaybackV3Body, playbackDeviceNonce } from '../../../apps/web/lib/ticket-keys/messages';
import { publication } from './orders.mjs';
import { readTicket } from '../../../apps/web/lib/v2/tickets';
import { emit, summary, wave } from './measure.mjs';

export async function playback(viewers, tickets) {
    const keys = await createStreamKeys();
    const signers = Array.from({ length: 4 }, () => KeyPair.fromRandom('ed25519'));
    for (const [width, delay] of [[1, 0], [1, 2], [4, 2], [4, 0]]) {
        // Each trial starts from the same purchased tickets in a fresh operator fixture.
        for (const ticket of tickets.values()) ticket.status = 'purchased';
        await trial(viewers, tickets, keys, signers.slice(0, width), delay);
    }
}

export async function playbackFixture(tickets, keys, signers, sendDelay) {
    const width = signers.length;
    const lanes = signers.map(key => ({ publicKey: key.getPublicKey().toString(), nonce: 0, busy: false }));
    const backend = await streamBackend(keys, { master: await streamText('master.m3u8') });
    const env = streamEnv(keys, {
        NEAR_OPERATOR_PRIVATE_KEY: signers.map(key => key.toString()).join(','),
        CF_VERSION_METADATA: { id: 'load-' + width + '-' + sendDelay, tag: 'test', timestamp: '2026-10-22T00:00:00.000Z' },
    });
    const operator = new StreamControl(createState().state, env);
    const waits = [];
    let pending = 0, maxPending = 0, active = 0, peak = 0, sends = 0;
    let reads = 0, policies = 0;
    env.STREAM_CONTROL = { idFromName: name => name, get: () => ({
        async fetch(request) {
            maxPending = Math.max(maxPending, ++pending);
            const start = performance.now();
            try { return await operator.fetch(request); }
            finally { waits.push(performance.now() - start); pending--; }
        },
    }) };
    // No transport fallback. Decode the signed fixture transaction to update that ticket only.
    vi.stubGlobal('fetch', async (url, init) => {
        if (url === API + '/' + V.UID && (init.method ?? 'GET') === 'GET') {
            policies++;
            return backend.fetch(url, init);
        }
        if (url !== RPC_URL) throw new Error('unexpected_fetch');
        const { method, params } = JSON.parse(init.body);
        if (method === 'query') {
            reads++;
            if (params.request_type === 'view_access_key') {
                const lane = lanes.find(item => item.publicKey === params.public_key);
                assert.ok(lane);
                return Response.json({ result: {
                    nonce: lane.nonce, block_hash: '1'.repeat(32), permission: { FunctionCall: {
                        allowance: '5000000', receiver_id: CONTRACT_ID,
                        method_names: lane === lanes[0] ? ['finalize_publication', 'suspend_sales', 'mark_watched', 'release_expired']
                            : ['mark_watched'],
                    } },
                } });
            }
            const args = JSON.parse(atob(params.args_base64));
            if (params.method_name === 'get_ticket') return rpcValue(tickets.get(args.ticket_id) ?? null);
            if (params.method_name === 'get_publication' && args.publication_id === V.JOB_ID) return rpcValue(publication);
        }
        if (method !== 'send_tx') throw new Error('unexpected_rpc');
        const { transaction } = SignedTransaction.decode(Buffer.from(params.signed_tx_base64, 'base64'));
        const call = transaction.actions[0].functionCall;
        assert.equal(transaction.receiverId, CONTRACT_ID);
        assert.equal(call.methodName, 'mark_watched');
        const ticket = tickets.get(JSON.parse(Buffer.from(call.args).toString()).ticket_id);
        assert.equal(ticket.status, 'purchased');
        const lane = lanes.find(item => item.publicKey === transaction.publicKey.toString());
        assert.ok(lane && !lane.busy);
        assert.equal(Number(transaction.nonce), lane.nonce + 1);
        lane.busy = true;
        lane.nonce++;
        sends++;
        peak = Math.max(peak, ++active);
        if (sendDelay) await new Promise(resolve => setTimeout(resolve, sendDelay));
        else await new Promise(resolve => setImmediate(resolve));
        active--;
        lane.busy = false;
        ticket.status = 'watched';
        return Response.json({ result: { status: { SuccessValue: '' } } });
    });

    async function access(viewer) {
        const now = Date.now();
        const body = await buildPlaybackV3Body({
            network: 'testnet', contract_id: CONTRACT_ID, ticket_id: viewer.ticketId, session_public_key: viewer.session,
            origin: ORIGIN, device_nonce: playbackDeviceNonce(), expires_at_ms: String(now + 270_000),
        }, async bytes => Buffer.from(viewer.device.sign(bytes).signature).toString('base64'), now);
        return handler.fetch(new Request('https://bridge.invalid/v3/playback-tokens', {
            method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }), env);
    }
    return { access, backend, resetReads() { reads = policies = 0; },
        counts: () => ({ sends, reads, policies, peak, maxPending, lanes, waits }) };
}

async function trial(viewers, tickets, keys, signers, sendDelay) {
    const width = signers.length;
    const control = width !== 4 || sendDelay !== 0;
    const { access, backend, resetReads, counts } = await playbackFixture(tickets, keys, signers, sendDelay);
    for (const stage of ['first-play', 'renewal']) {
        resetReads();
        let late = 0, expiredAtStart = 0, expiredAtManifest = 0;
        const remaining = [];
        const label = control ? 'watch-control-' + width + '-' + sendDelay : stage;
        await wave(label, viewers, async viewer => {
            if (stage === 'renewal') {
                const left = viewer.expiry - Date.now();
                remaining.push(left);
                if (left <= 0) expiredAtStart++;
            }
            const start = performance.now();
            const response = await access(viewer);
            if (performance.now() - start > 30_000) late++;
            assert.equal(response.status, 200);
            assert.equal(tickets.get(viewer.ticketId).status, 'watched');
            const body = await response.json();
            assert.ok(body.hls_url === 'https://' + DELIVERY_HOST + '/' + body.token + '/manifest/video.m3u8');
            viewer.expiry = Number(body.expires_at_ms);
            assert.ok(viewer.expiry > Date.now() && viewer.expiry <= Date.now() + 180_000);
            if (!control) viewer.hls = body.hls_url;
        });
        const { sends, reads, policies, peak, maxPending, lanes, waits } = counts();
        emit({ stage: label, width, sendDelay, reads, policies, within30s: viewers.length - late, over30s: late, watchSendsTotal: sends });
        if (remaining.length) emit({ atRenewal: { expiredAtStart, minRemainingMs: Math.min(...remaining) } });
        assert.equal(sends, viewers.length);
        if (stage === 'first-play') {
            assert.ok(peak >= 1 && peak <= width);
            if (viewers.length === 10_000) assert.equal(peak, width);
            emit({ operator: 'watch', stage: label, width, sendDelay, peakSends: peak, maxPending,
                sendsPerKey: lanes.map(lane => lane.nonce), ...summary(waits) });
            if (control) return;
        }
        // Every request checks the returned token against the synthetic Stream signing key.
        await wave(stage + '-manifest', viewers, async viewer => {
            if (viewer.expiry <= Date.now()) expiredAtManifest++;
            const response = await backend.fetch(viewer.hls);
            assert.equal(response.status, 200);
            const master = await response.text();
            assert.ok(master.startsWith('#EXTM3U'));
            if (stage === 'first-play') viewer.variant = new URL(master.match(/^stream_.*\.m3u8$/m)[0], viewer.hls);
            delete viewer.hls;
        });
        emit({ stage, expiredAtManifest });
        backend.calls.length = 0;
        if (stage === 'first-play') {
            // The fixture reads each variant from disk. Limit open files independently
            // of the authorization burst and do not interpret this as CDN throughput.
            const lanes = Array(32).fill(Promise.resolve());
            await wave('fixture-first-segment', viewers, viewer => {
                const slot = viewer.id % lanes.length;
                const task = lanes[slot].then(async () => {
                    const response = await backend.fetch(viewer.variant.href);
                    assert.equal(response.status, 200);
                    const part = (await response.text()).match(/^[^#\s].*seg_1\.mp4\?.*$/m);
                    assert.ok(part);
                    const segment = await backend.fetch(new URL(part[0], viewer.variant).href);
                    delete viewer.variant;
                    assert.equal(segment.status, 206);
                    assert.ok((await segment.arrayBuffer()).byteLength);
                });
                lanes[slot] = task.catch(() => {});
                return task;
            });
            backend.calls.length = 0;
            await wave('active-ticket-read', viewers, async viewer => {
                const ticket = await readTicket(async (_contract, _method, args) => tickets.get(args.ticket_id),
                    CONTRACT_ID, viewer.ticketId);
                assert.equal(ticket.status, 'watched');
            });
            // Jump to the next renewal wave, then keep the clock running.
            const now = Date.now;
            vi.spyOn(Date, 'now').mockImplementation(() => now() + 120_000);
        }
    }
    const revoked = tickets.get(viewers[0].ticketId);
    revoked.status = 'voided';
    assert.equal((await access(viewers[0])).status, 403);
    emit({ voidedAccessDenied: true });
}
