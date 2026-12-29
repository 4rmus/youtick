// Opt-in offline rehearsal. The measured burst starts after purchase and setup.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { KeyPair } from 'near-api-js';
import { it, vi } from 'vitest';
import { createStreamKeys, DELIVERY_HOST } from '../src/stream-test-harness';
import { emit, size, summary } from './measure.mjs';
import { publication } from './orders.mjs';
import { playbackFixture } from './playback.mjs';
import { recoveryFixture } from './mixed-recovery.mjs';

const clock = () => performance.now();
const stats = values => values.length ? { count: values.length, ...summary(values),
    within30s: values.filter(t => t <= 30_000).length, within5min: values.filter(t => t <= 300_000).length } : null;

function device() {
    let key;
    do { key = KeyPair.fromRandom('ed25519'); } while (key.getPublicKey().toString().length < 51);
    return { device: key, session: key.getPublicKey().toString() };
}

// Independent, already paid card tickets. Only public owner data survives setup.
function registered(index) {
    const publicKey = KeyPair.fromRandom('ed25519').getPublicKey();
    const ticket_id = createHash('sha256').update(publicKey.data).digest('hex');
    return { index, ...device(), ticket_id, ticket_public_key: publicKey.toString() };
}

async function burst(stage, percent, ready, recovery, test) {
    const { pool, link, keys, signers } = test;
    const tickets = new Map();
    const at = Date.now();
    for (const row of [...ready, ...recovery]) {
        tickets.set(row.ticket_id, {
            ticket_id: row.ticket_id, ticket_public_key: row.ticket_public_key,
            status: 'purchased', rail: 'card', publication_id: publication.publication_id,
            creator_id: publication.creator_id, purchased_at_ms: String(at), gross_usdc_micro: '0', device_epoch: 0,
            card: { gross_minor: '500', currency: 'USD' },
            devices: [{ session_public_key: row.session, authorized_at_ms: String(at), expires_at_ms: String(at + 86_400_000) }],
        });
    }
    assert.equal(tickets.size, ready.length + recovery.length);
    const { access, backend, counts } = await playbackFixture(tickets, keys, signers, 0);
    const prior = pool.stats.length;
    const queue = [], recovered = [], active = [], direct = [];
    let next = 0;
    const start = clock();

    async function watch(viewer) {
        const response = await access(viewer);
        assert.equal(response.status, 200);
        assert.ok(tickets.get(viewer.ticketId).status === 'watched');
        const body = await response.json();
        assert.ok(body.hls_url === 'https://' + DELIVERY_HOST + '/' + body.token + '/manifest/video.m3u8');
        assert.ok(Number(body.expires_at_ms) > Date.now());
        const manifest = await backend.fetch(body.hls_url);
        assert.ok(manifest.status === 200 && (await manifest.text()).startsWith('#EXTM3U'));
        return clock() - start;
    }
    async function consume(slot) {
        while (next < recovery.length) {
            const row = recovery[next++];
            const admitted = clock() - start;
            queue.push(admitted);
            const viewer = { ...device(), ticketId: row.ticket_id };
            const ticket = tickets.get(viewer.ticketId);
            const denied = await access(viewer);
            assert.equal(denied.status, 403);
            const error = await denied.json();
            assert.ok(error.error === 'playback_denied' && !error.token && !error.hls_url);
            assert.ok(ticket.status === 'purchased' && ticket.devices.length === 1);
            await link(slot, row.sub, viewer, ticket);
            const elapsed = await watch(viewer);
            recovered.push(elapsed);
            active.push(elapsed - admitted);
            if (recovered.length % 50 === 0) emit({ stage: 'progress', percent, completed: recovered.length, ms: Math.round(elapsed) });
        }
    }
    // The queue holds only intents. Do not issue a consent, login or signed
    // playback request until a slot is available. Both paths share the Bridge.
    const jobs = [consume(0), consume(1)];
    const fast = Promise.all(ready.map(async row => {
        direct.push(await watch({ ticketId: row.ticket_id, session: row.session, device: row.device }));
    })).then(() => emit({ stage: 'ready', trial: stage, percent, direct: stats(direct) }));
    const settled = await Promise.allSettled([fast, ...jobs]);
    const failure = settled.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    const elapsedMs = Math.round(clock() - start);
    const proof = pool.stats.slice(prior);
    const { sends, peak } = counts();
    assert.equal(proof.length, recovery.length);
    assert.equal(recovered.length, recovery.length);
    assert.equal(direct.length, ready.length);
    assert.equal(sends, tickets.size);
    assert.ok([...tickets.values()].every(ticket => ticket.status === 'watched'));
    const overlaps = proof.filter(p => p.started < start + Math.max(...direct)).length;
    emit({ stage, percent, viewers: tickets.size, direct: stats(direct), recovered: stats(recovered),
        queue: stats(queue), admittedToPlay: stats(active), combined: stats([...direct, ...recovered]), elapsedMs,
        proof: stats(proof.map(p => p.proved - p.started)), firstProofStartMs: proof.length
            ? Math.round(Math.min(...proof.map(p => p.started)) - start) : null,
        proofsStartedBeforeLastDirect: overlaps, unlinkedDenied: recovered.length, sends, peak });
}

it('compares ready and recovering ticket holders at a common start', async () => {
    const total = size(process.env.V2_LOAD_USERS ?? '10000');
    assert.ok(total % 100 === 0, 'Use a multiple of 100 for exact recovery ratios');
    const selected = process.env.V2_LOAD_RECOVERY_PERCENT;
    const mode = process.env.V2_LOAD_RECOVERY_QUEUE;
    assert.ok(mode === undefined || mode === 'local', 'Expected local or unset');
    assert.ok(selected === undefined || ['1', '5', '10'].includes(selected), 'Expected 1, 5 or 10');
    const ratios = selected === undefined ? [1, 5, 10] : [Number(selected)];
    const cwd = process.cwd();
    vi.stubGlobal('fetch', async () => { throw new Error('external_fetch_forbidden'); });
    vi.stubGlobal('console', { ...console, info() {}, warn() {}, error() {}, log() {} });
    let test;
    let phase = 'setup';
    try {
        emit({ scope: 'LOCAL_TEST', total, provers: 2, signers: 4, ratios, queue: mode ?? 'direct' });
        const keys = await createStreamKeys();
        const signers = Array.from({ length: 4 }, () => KeyPair.fromRandom('ed25519'));
        test = { keys, signers, ...await recoveryFixture(process.env.YOUTICK_RECOVERY_LAB, mode === 'local') };
        emit({ stage: phase, ...test.pool.setup });
        const people = Array.from({ length: total }, (_, index) => registered(index));
        let serial = 100000000000000000000n;
        const purchased = async rows => {
            const tickets = [];
            for (const row of rows) {
                const sub = String(++serial);
                tickets.push({ sub, session: row.session, ...await test.purchase(sub) });
            }
            return tickets;
        };
        phase = 'warmup';
        await burst(phase, 0, people.slice(2, 202), await purchased(people.slice(0, 2)), test);
        phase = 'baseline';
        await burst(phase, 0, people, [], test);
        for (const percent of ratios) {
            phase = 'fixtures';
            emit({ stage: phase, percent });
            const ready = people.filter(p => p.index % 100 >= percent);
            const recovery = await purchased(people.filter(p => p.index % 100 < percent));
            assert.equal(recovery.length, total * percent / 100);
            phase = 'before';
            await burst(phase, percent, ready, [], test);
            phase = 'mixed';
            await burst(phase, percent, ready, recovery, test);
            phase = 'after';
            await burst(phase, percent, ready, [], test);
            emit({ stage: 'complete', percent });
        }
    } catch (error) {
        // Never serialize browser data, signed messages, exceptions or credentials.
        const stack = error.stack?.split('\n').slice(1) ?? [];
        const location = stack.find(line => /load\/mixed(-recovery)?\.mjs:\d+/.test(line));
        const source = location?.match(/mixed(-recovery)?\.mjs:\d+/)?.[0];
        const pool = stack.find(line => /viewer-recovery\/proof-pool\.mjs:\d+/.test(line) && !line.includes('at need '));
        const proofSource = pool?.match(/proof-pool\.mjs:\d+/)?.[0];
        emit({ stage: 'failed', phase, source, proofSource, type: error.name });
        throw new Error('mixed_test_failed');
    } finally {
        await test?.pool.close();
        process.chdir(cwd);
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    }
});
