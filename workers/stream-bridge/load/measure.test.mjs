import assert from 'node:assert/strict';
import { it } from 'vitest';
import { size, summary } from './measure.mjs';

it('accepts only bounded, positive, whole cohort sizes', () => {
    for (const value of ['', '-1', '0', '1.2', '1e3', '10001', '100000']) {
        assert.throws(() => size(value));
    }
    assert.equal(size('1'), 1);
    assert.equal(size('10000'), 10_000);
});

it('reports nearest ranks even when completions arrive out of order', () => {
    const times = Array.from({ length: 100 }, (_, i) => 100 - i);
    assert.deepEqual(summary(times), { p50Ms: 50, p95Ms: 95, p99Ms: 99, maxMs: 100 });
    assert.deepEqual(summary([7]), { p50Ms: 7, p95Ms: 7, p99Ms: 7, maxMs: 7 });
});
