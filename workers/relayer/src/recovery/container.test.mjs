import { once } from 'node:events';
import { expect, it } from 'vitest';
import { proofEndpoint, proofServer } from '../../recovery/container.mjs';

it('accepts only one bounded proof command at the private HTTP port and suppresses provider errors', async () => {
    const release = Promise.withResolvers(), started = Promise.withResolvers();
    let sends = 0;
    const server = proofServer(proofEndpoint(async () => {
        sends++;
        if (sends > 1) throw new Error('must remain private');
        started.resolve();
        await release.promise;
        return { p: 'a', points: 'b', extra: 'not a proof field' };
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const job = { op: 'prove', nonce: '', signature: '', salt: '', hidden: {} };
    const send = (data = job) => fetch(base + '/prove', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    try {
        expect((await fetch(base + '/ready')).status).toBe(204);
        expect((await fetch(base + '/prove')).status).toBe(404);
        expect((await send({ ...job, op: 'setup' })).status).toBe(422);
        expect((await send({ ...job, hidden: { s: 'a'.repeat(4096) } })).status).toBe(422);
        const running = send();
        await started.promise;
        expect((await send()).status).toBe(409);
        release.resolve();
        const response = await running;
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({ p: 'a', points: 'b' });
        const failure = await send();
        expect(failure.status).toBe(422);
        expect(await failure.text()).toBe('');
        expect(sends).toBe(2);
    } finally {
        release.resolve();
        server.closeAllConnections();
        server.close();
    }
});
