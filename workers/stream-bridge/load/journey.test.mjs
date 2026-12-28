import assert from 'node:assert/strict';
import { it, vi } from 'vitest';
import { login } from './login.mjs';
import { purchases, scan } from './orders.mjs';
import { emit, size } from './measure.mjs';
import { dispatch } from './dispatch.mjs';
import { playback } from './playback.mjs';

it('local card viewer bursts', async () => {
    const count = size(process.env.V2_LOAD_USERS ?? '10000');
    const viewers = Array.from({ length: count }, (_, i) => ({ id: i + 1 }));
    const now = Math.floor(Date.now() / 1000) * 1000;
    vi.stubGlobal('fetch', async () => { throw new Error('external_fetch_forbidden'); });
    vi.stubGlobal('console', { ...console, info() {}, warn() {}, error() {}, log() {} });
    try {
        emit({ scope: 'LOCAL_TEST', users: count });
        await login(viewers);
        const tickets = new Map();
        const open = await scan(viewers, tickets, 'checkout-open');
        const recheck = await scan(viewers, tickets, 'checkout-recheck');
        const db = await purchases(viewers, now);
        await dispatch(db, tickets, count, now);
        assert.equal(tickets.size, count);
        const library = await scan(viewers, tickets, 'library');
        emit({ browserTicketReads: open + recheck + library, readsPerViewer: (open + recheck + library) / count });
        assert.ok(open + recheck + library <= 6 * count, 'ticket recovery exceeded the per-viewer read budget');
        await playback(viewers, tickets);
    } finally {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    }
});
