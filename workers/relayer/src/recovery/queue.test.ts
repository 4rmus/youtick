import { describe, expect, it } from 'vitest';
import { ProofQueue } from './queue';

describe('shared recovery capacity', () => {
    it.each([[1, 1], [20, 1], [21, 2], [100, 5], [500, 25], [1000, 50]])(
        'shares %i intents across %i slots without reserving batches', async (count, width) => {
            const queue = new ProofQueue();
            const assigned: [number, number][] = [];
            const jobs = Array.from({ length: count }, (_, index) => queue.acquire(String(index), 120_000, 0)
                .then(slot => { assigned.push([index, slot]); }));
            await Promise.resolve();
            expect(assigned.map(([, slot]) => slot)).toEqual(Array.from({ length: width }, (_, i) => i));
            // Keep all other producers busy. The first one to finish gets the next job.
            let current = width - 1;
            for (let next = width; next < count; next++) {
                expect(queue.release(String(current), width - 1, 100)).toBe(true);
                await jobs[next];
                expect(assigned[next]).toEqual([next, width - 1]);
                current = next;
            }
            for (let i = 0; i < width - 1; i++) expect(queue.release(String(i), i, 200)).toBe(true);
            expect(queue.release(String(current), width - 1, 200)).toBe(true);
            expect(queue.size).toBe(0);
            await Promise.all(jobs);
        });

    it('expires abandoned and waiting jobs, ignoring stale completions', async () => {
        const queue = new ProofQueue();
        expect(await queue.acquire('held', 20, 0)).toBe(0);
        const old = queue.acquire('old', 10, 0);
        const next = queue.acquire('next', 30, 0);
        expect(queue.release('other', 0, 5)).toBe(false);
        expect(queue.release('held', 1, 5)).toBe(false);
        queue.expire(20);
        expect(await old).toBe(-1);
        expect(await next).toBe(0);
        expect(queue.release('held', 0, 21)).toBe(false);
        expect(queue.release('next', 0, 30)).toBe(false);
        expect(queue.size).toBe(0);
    });

    it('bounds demand and rejects expired entries', async () => {
        const queue = new ProofQueue();
        expect(await queue.acquire('late', 1, 1)).toBe(-1);
        const jobs = Array.from({ length: 1000 }, (_, i) => queue.acquire(String(i), 10, 0));
        expect(await queue.acquire('overflow', 10, 1)).toBe(-1);
        queue.expire(11);
        expect((await Promise.all(jobs)).filter(slot => slot >= 0)).toHaveLength(50);
        expect(queue.size).toBe(0);
    });
});
