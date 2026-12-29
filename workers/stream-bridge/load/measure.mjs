import assert from 'node:assert/strict';

const report = console.log.bind(console);
export const emit = metrics => report(JSON.stringify(metrics));

export function size(value) {
    if (!/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > 10_000) throw new Error('Expected 1..10000 users');
    return Number(value);
}

export function summary(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    const at = p => Math.round(sorted[Math.ceil(p * sorted.length) - 1] * 100) / 100;
    return { p50Ms: at(.5), p95Ms: at(.95), p99Ms: at(.99), maxMs: at(1) };
}

// A shared start includes time waiting for the event loop. Drain the entire burst before
// failing, and never print the input, response or exception (they can contain credentials).
export async function wave(name, viewers, run) {
    const start = performance.now();
    let errors = 0;
    const times = await Promise.all(viewers.map(async viewer => {
        try { await run(viewer); } catch { errors++; }
        return performance.now() - start;
    }));
    const elapsedMs = performance.now() - start;
    const ok = viewers.length - errors;
    const metrics = { stage: name, ok, errors, elapsedMs: Math.round(elapsedMs * 100) / 100,
        perSecond: Math.round(1000 * ok / elapsedMs), ...summary(times) };
    emit(metrics);
    assert.equal(errors, 0, name + ' failed');
    return metrics;
}
