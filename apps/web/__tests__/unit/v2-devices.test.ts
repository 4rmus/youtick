import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import vectors from '../../../../protocol/youtick-market-v2/golden-vectors.json';
import { hexDecode } from '@/lib/crypto/codec';
import { NEAR_AUTH_PROVIDERS } from '@/lib/near-auth/config';
import { deriveRootKey, ticketKey } from '@/lib/ticket-keys/keys';
import type { V2Config } from '@/lib/v2/config';
import type { DeviceKey } from '@/lib/v2/device-key';
import { CONFIRM_DELAYS_MS, DEVICE_LINK_ENABLED, deviceLinkErrorMessage, deviceLinkFromEnv, devicePlan, linkDevice, revokeDevice, RENEW_WITHIN_MS } from '@/lib/v2/devices';
import { parseTicket, type MarketTicket, type TicketDevice } from '@/lib/v2/tickets';
import { DEVICE_LINK_HINT, DeviceLink } from '@/components/v2/DeviceLink';
import { linkedUntilNotice, TicketDeviceArea, UNLINKED_DEVICE_NOTICE } from '@/components/v2/MyTickets';

vi.unmock('near-api-js');
vi.mock('next/image', () => ({ default: () => null }));

const DAY = 24 * 60 * 60 * 1000;
const { fixture } = vectors;
const NOW = Number(fixture.issued_at_ms);
const RELAYER = 'https://relayer.youtick.test';
const config: V2Config = {
    auth: { network: 'testnet', clientId: 'client-1', provider: NEAR_AUTH_PROVIDERS.testnet! },
    marketContractId: fixture.contract_id, gateAccountId: 'ckd-gate.youtick.testnet', relayerUrl: RELAYER,
    bridgeUrl: 'https://bridge.youtick.test', paymentServiceUrl: null,
};
const key = ticketKey(deriveRootKey(hexDecode(vectors.key_derivation.ckd_key_hex)), 0);
const purchaseSession = vectors.purchase.msg.device.session_public_key;
const secondSession = vectors.calls.add_device_args.session_public_key;

function deviceKey(sessionPublicKey: string): DeviceKey {
    return { sessionPublicKey, certificate: '{}', certificateSha256: fixture.certificate_sha256, sign: async () => '' };
}

function device(session: string, authorizedAtMs: number): TicketDevice {
    return { session_public_key: session, certificate_sha256: fixture.certificate_sha256, authorized_at_ms: String(authorizedAtMs), expires_at_ms: String(authorizedAtMs + 30 * DAY) };
}

function ticket(devices: TicketDevice[], epoch = 0): MarketTicket {
    return parseTicket({
        ticket_id: key.ticketId, ticket_public_key: key.publicKey, publication_id: fixture.publication_id, creator_id: fixture.creator_id,
        rail: 'card', status: 'watched', gross_usdc_micro: '5000000', purchased_at_ms: String(NOW - 40 * DAY), device_epoch: epoch, devices,
    }, key.ticketId)!;
}

/** A Market whose ticket reads come from `reads` in order (the last one repeats). */
function chain(reads: MarketTicket[]) {
    const view = vi.fn(async (contractId: string, method: string, args: Record<string, unknown>) => {
        expect([contractId, method, args]).toEqual([fixture.contract_id, 'get_ticket', { ticket_id: key.ticketId }]);
        return structuredClone(reads.length > 1 ? reads.shift() : reads[0]);
    });
    return view as unknown as Parameters<typeof linkDevice>[0]['deps']['view'];
}

function relayer(responses: Array<[number, unknown]>) {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        expect(init).toMatchObject({ method: 'POST', credentials: 'omit' });
        const [status, body] = responses.shift() ?? [500, {}];
        return Response.json(body, { status });
    });
    return { fetcher: fetcher as unknown as typeof fetch, calls };
}

const ID = 'f'.repeat(64);
const deviceSession = 'b'.repeat(64);

describe('device plan', () => {
    it('watches a device listed for more than seven days, renews one that expires sooner and links an unlisted one', () => {
        const fresh = device(secondSession, NOW - DAY);
        expect(devicePlan(ticket([fresh]), secondSession, NOW)).toEqual({ kind: 'watch', expiresAtMs: NOW + 29 * DAY });
        const expiring = device(secondSession, NOW - 23 * DAY - 1);
        expect(devicePlan(ticket([expiring]), secondSession, NOW)).toEqual({ kind: 'renew', expiresAtMs: NOW + 7 * DAY - 1 });
        expect(devicePlan(ticket([device(secondSession, NOW - 30 * DAY)]), secondSession, NOW)).toEqual({ kind: 'link', full: false });
        expect(devicePlan(ticket([fresh]), purchaseSession, NOW)).toEqual({ kind: 'link', full: false });
        expect(RENEW_WITHIN_MS).toBe(7 * DAY);
    });

    it('checks the device limit without counting expired sessions', () => {
        const [a, b, c] = ['ed25519:A', 'ed25519:B', 'ed25519:C'].map((session, index) => device(session, NOW - (3 - index) * DAY));
        const expired = device('ed25519:E', NOW - 31 * DAY);
        expect(devicePlan(ticket([expired, a, b]), secondSession, NOW)).toEqual({ kind: 'link', full: false });
        expect(devicePlan(ticket([expired, a, b, c]), secondSession, NOW)).toEqual({ kind: 'link', full: true });
        // A renewal never evicts: the device is already one of the three.
        expect(devicePlan(ticket([a, b, device(secondSession, NOW - 24 * DAY)]), secondSession, NOW).kind).toBe('renew');
    });

    it('is off unless the build sets the flag to true', () => {
        expect(deviceLinkFromEnv(undefined)).toBe(false);
        expect(deviceLinkFromEnv('1')).toBe(false);
        expect(deviceLinkFromEnv(' true ')).toBe(true);
        expect(DEVICE_LINK_ENABLED).toBe(false);
    });
});

describe('linkDevice', () => {
    it('stops before signing if the account signs out while reading the device list', async () => {
        const controller = new AbortController();
        const { fetcher, calls } = relayer([]);
        const view = async <T,>() => {
            controller.abort();
            return ticket([]) as T;
        };
        const sign = vi.fn(key.sign);
        await expect(linkDevice({ deviceSession, config, ticketKey: { ...key, sign }, device: deviceKey(secondSession), signal: controller.signal,
            deps: { view, fetch: fetcher, now: () => NOW } })).rejects.toMatchObject({ name: 'AbortError' });
        expect(sign).not.toHaveBeenCalled();
        expect(calls).toHaveLength(0);
    });

    it.each([false, true])('never silently re-links a removed device (stale epoch retry: %s)', async stale => {
        const old = ticket([device(secondSession, NOW - 24 * DAY)]);
        const removed = ticket([], 1);
        const { fetcher, calls } = relayer([[409, { error: 'device_epoch_stale' }]]);
        await expect(linkDevice({ deviceSession, config, ticketKey: key, device: deviceKey(secondSession), renewOnly: true,
            deps: { view: chain(stale ? [old, removed] : [removed]), fetch: fetcher, now: () => NOW } })).rejects.toThrow('device_removed');
        expect(calls).toHaveLength(stale ? 1 : 0);
    });

    it('does not sign for a refunded ticket or a different owner', async () => {
        const { fetcher, calls } = relayer([]);
        for (const invalid of [{ status: 'refunded' as const }, { ticket_public_key: 'wrong' }]) {
            await expect(linkDevice({ deviceSession, config, ticketKey: key, device: deviceKey(secondSession),
                deps: { view: chain([{ ...ticket([]), ...invalid }]), fetch: fetcher, now: () => NOW } })).rejects.toThrow('ticket_not_playable');
        }
        expect(calls).toEqual([]);
    });

    it('signs the protocol add_device vector with the epoch read from the chain and confirms the link on chain', async () => {
        const { fetcher, calls } = relayer([[200, { deviceRequestId: ID, state: 'submitted', txHash: 'tx' }]]);
        const sleep = vi.fn(async () => undefined);
        const linked = ticket([device(purchaseSession, NOW - DAY), device(secondSession, NOW)]);
        const view = chain([ticket([device(purchaseSession, NOW - DAY)]), linked]);
        await expect(linkDevice({ deviceSession, config, ticketKey: key, device: deviceKey(secondSession), deps: { view, fetch: fetcher, sleep, now: () => NOW } }))
            .resolves.toEqual(linked);
        expect(calls).toEqual([{ url: `${RELAYER}/v1/devices`, body: { ...vectors.calls.add_device_args, device_session: deviceSession } }]);
        // The ticket key stays in the browser: only the protocol arguments leave it.
        expect(JSON.stringify(calls)).not.toContain(key.publicKey);
        expect(sleep).not.toHaveBeenCalled();
    });

    it('signs the epoch 1 link and the renewal vectors byte for byte', async () => {
        for (const [name, session, before] of [
            ['link_at_epoch_1', secondSession, [device(purchaseSession, NOW - 24 * DAY)]],
            ['renewal', purchaseSession, [device(secondSession, NOW), device(purchaseSession, NOW - 24 * DAY)]],
        ] as const) {
            const { fetcher, calls } = relayer([[200, { deviceRequestId: ID, state: 'submitted', txHash: 'tx' }]]);
            const after = ticket([...before.filter((entry) => entry.session_public_key !== session), device(session, NOW)], 1);
            await linkDevice({ deviceSession, config, ticketKey: key, device: deviceKey(session), deps: { view: chain([ticket([...before], 1), after]), fetch: fetcher, now: () => NOW } });
            expect(calls.map((call) => call.body)).toEqual([{ ...vectors.device_link[name].add_device_args, device_session: deviceSession }]);
        }
    });

    it('follows a pending link on the status route, then waits for final state to list the device', async () => {
        const { fetcher, calls } = relayer([
            [202, { deviceRequestId: ID, state: 'pending', txHash: 'tx' }], [202, { deviceRequestId: ID, state: 'pending' }],
            [200, { deviceRequestId: ID, state: 'submitted', txHash: 'tx' }],
        ]);
        const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
        const before = ticket([]);
        const view = chain([before, before, before, ticket([device(secondSession, NOW)])]);
        await linkDevice({ deviceSession, config, ticketKey: key, device: deviceKey(secondSession), deps: { view, fetch: fetcher, sleep, now: () => NOW } });
        expect(calls.map((call) => [call.url, call.body.device_request_id])).toEqual([
            [`${RELAYER}/v1/devices`, undefined], [`${RELAYER}/v1/devices/status`, ID], [`${RELAYER}/v1/devices/status`, ID],
        ]);
        expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([3_000, 3_000, ...CONFIRM_DELAYS_MS.slice(1, 3)]);
    });

    it('requires a fresh click after a revocation instead of re-signing for the newer epoch', async () => {
        const { fetcher, calls } = relayer([[409, { error: 'device_epoch_stale' }], [200, { state: 'submitted' }]]);
        const view = chain([ticket([]), ticket([], 1), ticket([device(secondSession, NOW)], 1)]);
        await expect(linkDevice({ deviceSession, config, ticketKey: key, device: deviceKey(secondSession),
            deps: { view, fetch: fetcher, now: () => NOW } })).rejects.toThrow('device_epoch_stale');
        expect(calls.map(call => call.body.device_epoch)).toEqual(['0']);
    });

    it('stops without signing again when the re-read shows the device already linked', async () => {
        const { fetcher, calls } = relayer([[409, { error: 'device_epoch_stale' }]]);
        const linked = ticket([device(secondSession, NOW)], 1);
        await expect(linkDevice({ deviceSession, config, ticketKey: key, device: deviceKey(secondSession),
            deps: { view: chain([ticket([]), linked]), fetch: fetcher, now: () => NOW } })).resolves.toEqual(linked);
        expect(calls).toHaveLength(1);
    });

    it('accepts the relayer\'s "listed" for a device the browser clock sees within seven days', async () => {
        const { fetcher } = relayer([[200, { deviceRequestId: ID, state: 'listed', txHash: null }]]);
        const edge = ticket([device(secondSession, NOW - 23 * DAY + 60_000)]);
        await expect(linkDevice({ deviceSession, config, ticketKey: key, device: deviceKey(secondSession),
            deps: { view: chain([edge]), fetch: fetcher, now: () => NOW + 2 * 60_000 } })).resolves.toEqual(edge);
    });

    it('requires explicit device removal when a fresh read finds a full ticket', async () => {
        const full = ticket(['ed25519:A', 'ed25519:B', 'ed25519:C'].map(session => device(session, NOW)));
        const { fetcher, calls } = relayer([]);
        await expect(linkDevice({ deviceSession, config, ticketKey: key, device: deviceKey(secondSession),
            deps: { view: chain([full]), fetch: fetcher, now: () => NOW } })).rejects.toThrow('eviction_not_confirmed');
        expect(calls).toEqual([]);
    });

    it('reports relayer refusals, an unconfirmed link and an unknown ticket with fixed codes', async () => {
        const run = (responses: Array<[number, unknown]>, reads: (MarketTicket | null)[] = [ticket([])]) => linkDevice({
            deviceSession, config, ticketKey: key, device: deviceKey(secondSession),
            deps: { view: chain(reads as MarketTicket[]), fetch: relayer(responses).fetcher, sleep: async () => undefined, now: () => NOW },
        });
        await expect(run([[429, { error: 'ticket_limit_reached' }]])).rejects.toThrow('ticket_limit_reached');
        await expect(run([[502, { error: '<b>' }]])).rejects.toThrow('device_link_failed');
        await expect(run([[202, { state: 'pending' }]])).rejects.toThrow('device_link_pending');
        await expect(run([[200, { deviceRequestId: ID, state: 'submitted' }]])).rejects.toThrow('device_link_not_confirmed');
        await expect(run([], [null])).rejects.toThrow('ticket_not_found');
        const offline = vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
        await expect(linkDevice({ deviceSession, config, ticketKey: key, device: deviceKey(secondSession),
            deps: { view: chain([ticket([])]), fetch: offline, now: () => NOW } })).rejects.toThrow('relayer_unavailable');
        expect(deviceLinkErrorMessage('ticket_limit_reached')).toContain('tomorrow');
        expect(deviceLinkErrorMessage('<b>')).toBe('This device could not be linked. Please try again.');
    });
});

describe('revokeDevice', () => {
    const before = ticket([device(purchaseSession, NOW - DAY), device(secondSession, NOW)]);
    const removed = ticket([before.devices[0]], 1);
    const run = (reads: MarketTicket[], fetcher: typeof fetch) => revokeDevice({
        deviceSession, config, sessionPublicKey: secondSession, tickets: [{ key, ticket: before, gateAccountId: 'gate.testnet' }],
        deps: { view: chain(reads), fetch: fetcher, sleep: async () => undefined, now: () => NOW },
    });

    it('uses the signed removal vector and verifies final absence after a pending response', async () => {
        const { fetcher, calls } = relayer([[202, { deviceRequestId: ID }], [200, { state: 'submitted' }]]);
        await run([before, before, removed], fetcher);
        expect(calls).toEqual([
            { url: RELAYER + '/v1/devices/revoke', body: { ...vectors.calls.revoke_device_args, device_session: deviceSession } },
            { url: RELAYER + '/v1/devices/status', body: { device_request_id: ID } },
        ]);
    });

    it('reconciles an unavailable removal response without submitting a second signature', async () => {
        const { fetcher, calls } = relayer([[503, { error: 'rpc_unavailable' }]]);
        await run([before, removed], fetcher);
        expect(calls).toHaveLength(1);
        const lost = vi.fn(async () => { throw new TypeError('offline'); });
        await run([before, removed], lost);
        expect(lost).toHaveBeenCalledOnce();
        const unavailable = relayer([[503, { error: 'rpc_unavailable' }]]);
        await expect(run([before, ticket([], 0)], unavailable.fetcher)).rejects.toThrow('rpc_unavailable');
    });

    it('does not poll a disabled device service or resubmit the removal', async () => {
        const { fetcher, calls } = relayer([[202, { deviceRequestId: ID }], [503, { error: 'devices_disabled' }]]);
        await expect(run([before], fetcher)).rejects.toThrow('devices_disabled');
        expect(calls).toHaveLength(2);
    });

    it('keeps polling the original device request after a transient status failure', async () => {
        const { fetcher, calls } = relayer([[202, { deviceRequestId: ID }], [503, { error: 'rpc_unavailable' }], [200, { state: 'removed' }]]);
        await run([before, removed], fetcher);
        expect(calls.map(c => c.url)).toEqual(['/v1/devices/revoke', '/v1/devices/status', '/v1/devices/status'].map(p => RELAYER + p));
    });

    it('does not sign a replacement or claim success on a stale read', async () => {
        const { fetcher, calls } = relayer([[200, { state: 'submitted' }]]);
        await expect(run([{ ...before, device_epoch: 1 }], fetcher)).rejects.toThrow('device_epoch_stale');
        expect(calls).toHaveLength(0);
        await expect(run([before, ticket([], 0)], fetcher)).rejects.toThrow('device_removal_unconfirmed');
        expect(calls).toHaveLength(1);
    });
});

describe('device link UI', () => {
    const plan = (full = false) => ({ kind: 'link' as const, full });
    const link = (full = false) => React.createElement(DeviceLink, {
        config, deviceSession, onRemoved: () => undefined, view: chain([ticket([])]), ticketKey: key, device: deviceKey(secondSession), plan: plan(full), onLinked: () => undefined,
    });
    const area = (props: Partial<React.ComponentProps<typeof TicketDeviceArea>>) => renderToStaticMarkup(React.createElement(TicketDeviceArea, {
        linkEnabled: true, plan: { kind: 'watch', expiresAtMs: NOW + 20 * DAY }, open: false, renewing: false, renewFailed: false,
        onWatch: () => undefined, player: () => React.createElement('div', null, 'PLAYER'), link: (linkPlan) => link(linkPlan.full), ...props,
    }));

    it('offers "Link this device and watch" for an unlinked device, with explicit free linking consent', () => {
        const html = area({ plan: plan() });
        expect(html).toContain('Link this device and watch');
        expect(html).toContain(DEVICE_LINK_HINT);
        expect(DEVICE_LINK_HINT).toMatch(/link up to 3 devices at no charge.*30 days/);
        expect(html).not.toContain('>Watch<');
    });

    it('keeps device actions, limits and renewal guidance in Turkish', () => {
        const idle = renderToStaticMarkup(React.cloneElement(link(), { tr: true }));
        expect(idle).toContain('Bu cihazı bağla ve izle');
        expect(idle).toContain('30 gün');
        const full = renderToStaticMarkup(React.cloneElement(link(true), { tr: true }));
        expect(full).toContain('Bağlı cihazlar');
        expect(full).not.toContain('Bu cihazı bağla ve izle');
        const linked = area({ turkish: true, plan: { kind: 'renew', expiresAtMs: NOW + 3 * DAY }, renewFailed: true });
        expect(linked).toContain('yenilenemedi');
        expect(linked).not.toMatch(/linked until|could not be renewed/);
        expect(deviceLinkErrorMessage('eviction_not_confirmed', true)).toContain('değişti');
        expect(deviceLinkErrorMessage('private-marker', true)).toBe('Cihaz bağlanamadı. Tekrar dene.');
    });

    it('directs a fourth device to the list without offering single-ticket eviction', () => {
        const html = renderToStaticMarkup(link(true));
        expect(html).toContain('Linked devices');
        expect(html).not.toContain('Link this device and watch');
    });

    it('shows Watch with the link date for a listed device, and a note when a renewal failed', () => {
        const html = area({ plan: { kind: 'renew', expiresAtMs: NOW + 3 * DAY }, renewFailed: true });
        expect(html).toContain('Watch');
        expect(html).toContain(linkedUntilNotice(NOW + 3 * DAY));
        expect(html).toContain('could not be renewed just now');
        expect(area({ open: true })).toContain('PLAYER');
    });

    it('keeps the neutral notice and plain Watch while the flag is off', () => {
        const unlinked = area({ linkEnabled: false, plan: plan() });
        expect(unlinked).toContain(UNLINKED_DEVICE_NOTICE);
        expect(unlinked).not.toContain('Link this device and watch');
        const listed = area({ linkEnabled: false, plan: { kind: 'renew', expiresAtMs: NOW + DAY } });
        expect(listed).toContain('Watch');
        expect(listed).not.toContain('linked until');
        expect(UNLINKED_DEVICE_NOTICE).not.toMatch(/soon|cleeng|USDC|crypto/i);
    });
});
