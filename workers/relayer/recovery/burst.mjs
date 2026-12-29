// Opt-in LOCAL_TEST. Hold one call on every lane to exercise the full queue.
// The port returns synthetic proof-shaped data. No cryptographic verification.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { proofEndpoint } from './container.mjs';
import { localProver } from './local.mjs';

const lanes = new Map(), seen = new Set();
const proceed = Promise.withResolvers();
let active = 0, peak = 0;
async function produce(job) {
    assert.ok(!seen.has(job.nonce));
    seen.add(job.nonce);
    peak = Math.max(peak, ++active);
    if (peak === 50) proceed.resolve();
    await proceed.promise;
    active--;
    return { p: 'a'.repeat(64), points: 'f'.repeat(1152) };
}
const service = await localProver(request => {
    const lane = request.headers.get('X-Local-Slot');
    if (!lanes.has(lane)) lanes.set(lane, proofEndpoint(produce));
    return lanes.get(lane)(request);
});
const timeout = setTimeout(() => proceed.resolve(), 15_000);
try {
    const now = Math.floor(Date.now() / 1000);
    const jobs = Array.from({ length: 1000 }, () => service.worker.prove({
        op: 'prove', nonce: randomBytes(32).toString('base64url'),
        signature: randomBytes(256).toString('base64url'), salt: randomBytes(32).toString('hex'),
        hidden: { sid: 'simulated-oidc-session', jti: 'synthetic', sub: '1'.repeat(21),
            iat: String(now), nbf: String(now - 15), exp: String(now + 3600) },
    }));
    const all = await Promise.allSettled(jobs);
    const ok = all.filter(result => result.value?.p === 'a'.repeat(64)).length;
    const metrics = { ok, unique: seen.size, lanes: lanes.size, peak, active };
    console.log(JSON.stringify(metrics));
    assert.deepEqual(metrics, { ok: 1000, unique: 1000, lanes: 50, peak: 50, active: 0 });
} finally {
    clearTimeout(timeout);
    await service.close();
}
