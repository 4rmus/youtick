import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { localProver } from '../../recovery/local.mjs';

let runtime;
afterEach(async () => { await runtime?.close(); });

function request() {
    const now = Math.floor(Date.now() / 1000);
    return { op: 'prove', nonce: randomBytes(32).toString('base64url'), signature: randomBytes(256).toString('base64url'),
        salt: randomBytes(32).toString('hex'), hidden: { sid: 'simulated-oidc-session', jti: 'synthetic',
            sub: '1'.repeat(21), iat: String(now), nbf: String(now - 15), exp: String(now + 3600) } };
}
const proof = { p: 'a'.repeat(64), points: 'b'.repeat(1152) };

it('rejects a synthetic witness in testnet mode even with valid fixture fields', async () => {
    let calls = 0;
    runtime = await localProver(() => { calls++; return Response.json(proof); }, 'TESTNET');
    expect(await runtime.worker.prove(request())).toBeNull();
    expect(calls).toBe(0);
});

it('offers no HTTP access and starts nothing without explicit local enablement', async () => {
    const config = JSON.parse(readFileSync(new URL('../../recovery/wrangler.json', import.meta.url), 'utf8'));
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.observability.enabled).toBe(false);
    expect(config.containers[0].observability.enabled).toBe(false);
    expect(config.vars.RECOVERY_MODE).toBe('off');
    let calls = 0;
    runtime = await localProver(() => { calls++; return Response.json(proof); }, config.vars.RECOVERY_MODE);
    expect(await runtime.worker.prove(request())).toBeNull();
    expect((await runtime.worker.fetch('https://local.invalid/prove', { method: 'POST' })).status).toBe(404);
    expect(calls).toBe(0);
});

it('runs the isolated FIFO, rejects duplicate nonces and only returns proof fields', async () => {
    const received = [];
    runtime = await localProver(async req => {
        if (req.method === 'GET') return new Response(null, { status: 204 });
        const input = await req.json();
        received.push([req.headers.get('X-Local-Slot'), input.nonce]);
        return Response.json({ ...proof, extra: 'discard' });
    });
    const { worker } = runtime;
    expect((await worker.fetch('https://local.invalid/prove', { method: 'POST' })).status).toBe(404);
    const one = request(), two = request();
    const results = await Promise.all([worker.prove(one), worker.prove(one), worker.prove(two)]);
    expect(results.filter(Boolean)).toEqual([proof, proof]);
    expect(await worker.prove(one)).toBeNull();
    expect(received).toHaveLength(2);
    expect(received).toContainEqual(['proof-0', one.nonce]);
    expect(received).toContainEqual(['proof-0', two.nonce]);
});

it('rejects malformed or stale work before dispatch and never retries an ambiguous job', async () => {
    let posts = 0;
    runtime = await localProver(async req => {
        if (req.method === 'GET') return new Response(null, { status: 204 });
        posts++;
        return posts === 1 ? new Response(null, { status: 503 }) : Response.json({ ...proof, points: 'bad' });
    });
    const { worker } = runtime;
    const job = request();
    expect(await worker.prove({ ...job, url: 'https://invalid.test' })).toBeNull();
    expect(await worker.prove({ ...job, hidden: { ...job.hidden, iat: '1000000000', nbf: '1000000000' } })).toBeNull();
    expect(await worker.prove({ ...job, hidden: { ...job.hidden, exp: job.hidden.iat } })).toBeNull();
    expect(await worker.prove({ ...job, op: 'setup' })).toBeNull();
    expect(posts).toBe(0);
    expect(await worker.prove(job)).toBeNull();
    expect(await worker.prove(job)).toBeNull();
    expect(posts).toBe(1);
    expect(await worker.prove(request())).toBeNull();
    expect(posts).toBe(2);
});

it('adds a second slot only when needed and gives it the backlog while the first is blocked', async () => {
    const first = Promise.withResolvers();
    const held = Promise.withResolvers();
    const slots = [];
    runtime = await localProver(async req => {
        if (req.method === 'GET') return new Response(null, { status: 204 });
        const slot = req.headers.get('X-Local-Slot');
        slots.push(slot);
        if (slot === 'proof-0') {
            held.resolve();
            await first.promise;
        }
        return Response.json(proof);
    });
    const blocked = runtime.worker.prove(request());
    try {
        await held.promise;
        const rest = await Promise.all(Array.from({ length: 20 }, () => runtime.worker.prove(request())));
        expect(rest.every(result => result?.p === proof.p)).toBe(true);
        expect(slots).toEqual(['proof-0', ...Array(20).fill('proof-1')]);
    } finally {
        first.resolve();
        await blocked;
    }
});

it.each(['GET', 'POST'])('does not follow a %s redirect or resend a witness', async method => {
    const calls = [];
    runtime = await localProver(async req => {
        calls.push([req.method, new URL(req.url).pathname]);
        if (req.method !== method) return new Response(null, { status: 204 });
        return Response.redirect('https://elsewhere.invalid/other', 307);
    });
    const job = request();
    expect(await runtime.worker.prove(job)).toBeNull();
    expect(await runtime.worker.prove(job)).toBeNull();
    expect(calls).toEqual(method === 'GET' ? [['GET', '/ready']] : [['GET', '/ready'], ['POST', '/prove']]);
});

it('wakes an expired waiter by alarm without another arrival or completion', async () => {
    const first = Promise.withResolvers(), held = Promise.withResolvers();
    let posts = 0;
    runtime = await localProver(async req => {
        if (req.method === 'GET') return new Response(null, { status: 204 });
        posts++;
        held.resolve();
        await first.promise;
        return Response.json(proof);
    });
    const blocked = runtime.worker.prove(request());
    try {
        await held.promise;
        const waiter = request();
        const issued = Math.floor(Date.now() / 1000) - 298;
        waiter.hidden.iat = String(issued);
        waiter.hidden.nbf = String(issued - 15);
        expect(await runtime.worker.prove(waiter)).toBeNull();
        expect(Date.now()).toBeGreaterThanOrEqual((issued + 300) * 1000);
        expect(posts).toBe(1);
    } finally {
        first.resolve();
        await blocked;
    }
}, 8000);
