import { describe, expect, it, vi } from 'vitest';
import { deriveRootKey, ticketKey } from '@/lib/ticket-keys/keys';
import { buildAddDeviceArgs } from '@/lib/ticket-keys/messages';
import { loadDeviceKey } from '@/lib/v2/device-key';
import { prepareViewerRecovery } from '@/lib/v2/viewer-recovery';
import type { MarketTicket, ViewContract } from '@/lib/v2/tickets';

vi.unmock('near-api-js');
const scope = { network: 'testnet', contractId: 'market.testnet', origin: 'https://viewer.example.test' };
const original = ticketKey(deriveRootKey(new Uint8Array(32).fill(7)), 3);
const start = 1_800_000_000_000;
const device = () => loadDeviceKey(scope, { get: async () => undefined, put: async () => {} });

async function fixture() {
    const target = await device();
    let now = start;
    const controller = new AbortController();
    const ticket: MarketTicket = { ticket_id: original.ticketId, ticket_public_key: original.publicKey, rail: 'card',
        publication_id: 'film', creator_id: 'maker.testnet', purchased_at_ms: '123', gross_usdc_micro: '0',
        status: 'purchased', device_epoch: 4, devices: [] };
    const publication = { publication_id: 'film', availability: 'ACTIVE' };
    const view = vi.fn(async (market: string, method: string) => {
        if (market !== scope.contractId) throw new Error('unexpected_market');
        if (method === 'get_ticket') return structuredClone(ticket);
        if (method === 'get_publication') return structuredClone(publication);
        throw new Error('unexpected_view');
    });
    const sign = vi.fn((message: string) => Buffer.from(original.sign(message), 'base64').toString('base64url'));
    const handle = { publicKey: original.publicKey.slice(8), id: original.ticketId, sign };
    const confirm = vi.fn(async () => true);
    const openTicket = vi.fn(async () => handle);
    const input = { ...scope, publicationId: 'film', ticketId: original.ticketId, index: 3, device: target,
        now: () => now, signal: controller.signal, view: view as unknown as ViewContract, confirm, openTicket };
    return { input, ticket, publication, handle, sign, view, controller, advance: () => { now += 240_000; } };
}

describe('independent viewer recovery', () => {
    it('returns exactly one Market V2 device authorization for the confirmed nonzero ticket index', async () => {
        const { input, sign, view, publication } = await fixture();
        publication.availability = 'SALES_SUSPENDED';
        const args = await prepareViewerRecovery(input);
        expect(args).toEqual(buildAddDeviceArgs({ binding: scope, ticket: original, device: input.device,
            deviceEpoch: '4', expiresAtMs: String(start + 300_000) }));
        expect(input.confirm).toHaveBeenCalledWith(expect.objectContaining({ ticketId: original.ticketId,
            index: 3, deviceEpoch: 4, sessionPublicKey: input.device.sessionPublicKey }));
        expect(input.openTicket).toHaveBeenCalledWith(expect.anything(), original.publicKey);
        expect(sign).toHaveBeenCalledOnce();
        expect(view.mock.calls.map(args => args[1])).toEqual(['get_ticket', 'get_publication', 'get_ticket', 'get_publication']);
    });

    it.each(['decline', 'device', 'certificate', 'account', 'crypto', 'voided', 'full', 'takedown', 'linked', 'index'])(
        'stops before requesting a proof on %s', async reason => {
            const { ticket, publication, input } = await fixture();
            if (reason === 'decline') input.confirm.mockResolvedValue(false);
            if (reason === 'certificate') input.device.certificateSha256 = '0'.repeat(64);
            if (reason === 'device') input.device.sign = (await device()).sign;
            if (reason === 'account') input.contractId = 'market.near';
            if (reason === 'crypto') ticket.rail = 'crypto';
            if (reason === 'voided') ticket.status = 'voided';
            if (reason === 'takedown') publication.availability = 'TAKEDOWN';
            if (reason === 'index') input.index = -1;
            if (reason === 'full' || reason === 'linked') {
                const keys = reason === 'linked' ? [input.device] : await Promise.all([device(), device(), device()]);
                ticket.devices = keys.map(key => ({ session_public_key: key.sessionPublicKey, certificate_sha256: key.certificateSha256,
                    expires_at_ms: String(start + 86_400_000), authorized_at_ms: '1' }));
            }
            await expect(prepareViewerRecovery(input)).rejects.toThrow();
            expect(input.openTicket).not.toHaveBeenCalled();
        });

    it.each(['changed-key', 'different-id', 'epoch', 'refund', 'timeout', 'logout', 'takedown'])(
        'refuses to sign after recovery on %s', async reason => {
            const { ticket, publication, handle, controller, input, sign, advance } = await fixture();
            input.openTicket.mockImplementation(async () => {
                if (reason === 'changed-key') handle.publicKey = ticketKey(deriveRootKey(new Uint8Array(32)), 3).publicKey.slice(8);
                if (reason === 'different-id') handle.id = 'f'.repeat(64);
                if (reason === 'epoch') ticket.device_epoch++;
                if (reason === 'refund') ticket.status = 'voided';
                if (reason === 'timeout') advance();
                if (reason === 'logout') controller.abort();
                if (reason === 'takedown') publication.availability = 'TAKEDOWN';
                return handle;
            });
            await expect(prepareViewerRecovery(input)).rejects.toThrow();
            expect(sign).not.toHaveBeenCalled();
        });

    it('rejects a substituted signer even if it reports the recorded owner', async () => {
        const { input, sign } = await fixture();
        const wrong = ticketKey(deriveRootKey(new Uint8Array(32).fill(6)), 3);
        sign.mockImplementation(text => Buffer.from(wrong.sign(text), 'base64').toString('base64url'));
        await expect(prepareViewerRecovery(input)).rejects.toThrow('viewer_recovery_denied');
    });
});
