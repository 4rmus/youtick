import { describe, expect, it, vi } from 'vitest';
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { createHash } from 'node:crypto';
import { baseDecode, PublicKey } from 'near-api-js';
import { decodeG1, deriveAppId, encodeG1, encodeG2, hashAppIdWithPk } from '@/lib/ticket-keys/ckd';
import { ticketMessage } from '@/lib/ticket-keys/messages';
import { reviewedViewer } from '@/lib/v2/viewer-portal';
import { createViewerClient, type ViewerRequest } from '@/lib/v2/viewer-client';
import { loadDeviceKey } from '@/lib/v2/device-key';
import { openCardOrder } from '@/lib/v2/card-checkout';
import type { ViewContract, MarketTicket } from '@/lib/v2/tickets';
import type { V2Config } from '@/lib/v2/config';
import { NEAR_AUTH_PROVIDERS } from '@/lib/near-auth/config';

vi.unmock('near-api-js');
const gate = 'yt-viewer-v3.testnet';
const market = 'market.testnet', site = 'https://viewer.example.test', payments = 'https://payments.test';
const config: V2Config = {
    auth: { network: 'testnet', clientId: 'client', provider: NEAR_AUTH_PROVIDERS.testnet! },
    marketContractId: market, gateAccountId: 'old.testnet', paymentServiceUrl: payments,
    bridgeUrl: 'https://bridge.test', relayerUrl: 'https://relayer.test',
};
const loadDevice = () => loadDeviceKey({ network: 'testnet', contractId: market, origin: site },
    { get: async () => undefined, put: async () => {} });
const root = bls.G2.Point.BASE.multiply(17n);
const hmac = 'e'.repeat(64);

async function setup() {
    const device = await loadDevice();
    let ticket: MarketTicket | null = null;
    const view = vi.fn(async (contract: string, method: string, args: Record<string, unknown>) => {
        expect(contract).toBe(market);
        if (method === 'get_tickets') return (args.ticket_ids as string[]).map(id => id === ticket?.ticket_id ? ticket : null);
        if (method === 'get_ticket') return args.ticket_id === ticket?.ticket_id ? ticket : null;
        if (method === 'get_publication') return { publication_id: 'film', availability: 'ACTIVE' };
        throw Error('unexpected_rpc');
    });
    const exchange = vi.fn(async ({ nonce, action, pk1, pk2 }: ViewerRequest) => {
        expect(['enroll','recover']).toContain(action);
        expect(nonce).toBe(createHash('sha256').update(JSON.stringify([
            'youtick.auth.v3','testnet','isolated-lab',gate,'ckd-2','yt-auth',pk1,pk2,
        ])).digest('base64url'));
        const p = '6'.repeat(64);
        const base = hashAppIdWithPk(root, deriveAppId(gate, 'yt/auth/v3/' + p));
        return { gate, p, big_y: encodeG1(bls.G1.Point.BASE.multiply(3n)),
            big_c: encodeG1(base.multiply(17n).add(decodeG1(pk1).multiply(3n))) };
    });
    const confirmPurchase = vi.fn(async () => true);
    const client = createViewerClient({ contractId: market, viewerOrigin: site, view: view as ViewContract,
        mpcPublicKey: encodeG2(root), exchange, confirmPurchase });
    const signal = new AbortController();
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        const created = String(url) === payments + '/v1/card-orders';
        if (created) {
            expect(Object.keys(body).sort()).toEqual(['consent_version','publication_id','ticket_public_key']);
            const key = body.ticket_public_key;
            const id = createHash('sha256').update(baseDecode(key.slice(8))).digest('hex');
            ticket = { ticket_id:id, ticket_public_key:key, rail:'card', publication_id:'film', status:'purchased',
                creator_id:'creator.testnet', gross_usdc_micro:'0', purchased_at_ms:'123', device_epoch:0, devices:[] };
        } else {
            const msg = ticketMessage({network:'testnet',contractId:market},'card_purchase',ticket!.ticket_id,body.expires_at_ms,{
                publication_id:'film',session_public_key:device.sessionPublicKey,certificate_sha256:device.certificateSha256,
                payment_reference_hmac:hmac,gross_minor:'500',currency:'USD',
            });
            expect(PublicKey.from(ticket!.ticket_public_key).verify(Buffer.from(msg),Buffer.from(body.signature,'base64'))).toBe(true);
        }
        return Response.json({ order_id:'1'.repeat(32), status:created?'created':'awaiting_payment',ticket_id:ticket!.ticket_id,
            publication_id:'film',payment_reference_hmac:hmac,gross_minor:'500',currency:'USD',needs_signature:created,
            checkout:{provider:'cleeng',environment:'sandbox',publisher_id:'123456789',offer_id:'S229081230_US',jwt:'jwt',refresh_token:'refresh'},
        }, { status:created?201:200 });
    });
    const order = () => openCardOrder({config,paymentServiceUrl:payments,rail:'sandbox',device,publicationId:'film',
        expectedPrice:'$5.00',consentVersion:'test',viewer:client.checkout(signal.signal),deps:{fetch:fetcher,view:view as ViewContract,signal:signal.signal}});
    return { order, client, exchange, fetcher, confirmPurchase, signal, removeDevice: () => { ticket!.device_epoch++; }, voidTicket: () => { ticket!.status='voided'; } };
}

describe('isolated Google card flow', () => {
    it('keeps unreviewed viewer origins disabled and never switches a held order to another key', async () => {
        expect(reviewedViewer('testnet', market)).toBeUndefined();
        expect(reviewedViewer('mainnet', market)).toBeUndefined();
        const f = await setup();
        f.fetcher.mockResolvedValueOnce(Response.json({ error: 'ticket_key_used' }, { status: 409 }));
        await expect(f.order()).rejects.toThrow('card_payment_timeout');
        expect(f.fetcher).toHaveBeenCalledTimes(1);
    });

    it('cannot authorize an old discovery after the device epoch changes', async () => {
        const f = await setup();
        await f.order();
        const [entry] = await f.client.recover(await loadDevice(), f.signal.signal);
        f.removeDevice();
        const confirm = vi.fn(async () => true);
        await expect(entry.link(confirm)).rejects.toThrow();
        expect(confirm).not.toHaveBeenCalled();
    });

    it('does not submit a device after the purchase tab closes during order creation', async () => {
        const f = await setup();
        const create = f.fetcher.getMockImplementation()!;
        f.fetcher.mockImplementationOnce(async (...args) => {
            const order = await create(...args);
            f.signal.abort();
            return order;
        });
        await expect(f.order()).rejects.toThrow();
        expect(f.fetcher).toHaveBeenCalledTimes(1);
    });

    it('uses a fresh recipient for discovery and allows only the enrolled card and confirmed new device',async()=>{
        const f=await setup();
        const { ticket,order }=await f.order();
        expect(f.fetcher).toHaveBeenCalledTimes(2);
        expect('sign' in ticket).toBe(false);
        if (!('authorize' in ticket)) throw Error();
        for (const update of [{paymentReferenceHmac:'c'.repeat(64)},{grossMinor:'501'},{publicationId:'other'},{currency:'EUR'}]) {
            await expect(ticket.authorize({...order,...update})).rejects.toThrow();
        }
        const device = await loadDevice();
        const [entry]=await f.client.recover(device, f.signal.signal);
        expect(entry.ticketId).toBe(ticket.ticketId);
        expect(f.exchange.mock.calls[0][0].nonce).not.toBe(f.exchange.mock.calls[1][0].nonce);
        const link=await entry.link(async()=>true);
        await expect(entry.link(async()=>true)).rejects.toThrow();
        const [declined]=await f.client.recover(device,f.signal.signal);
        await expect(declined.link(async()=>false)).rejects.toThrow();
        await expect(declined.link(async()=>true)).rejects.toThrow();
        expect(link.ticket_id).toBe(ticket.ticketId);
        expect(link.session_public_key).toBe(device.sessionPublicKey);
        await expect(f.order()).rejects.toThrow('ticket_exists');
        expect(f.fetcher).toHaveBeenCalledTimes(2);
        const [fresh]=await f.client.recover(device,f.signal.signal);
        f.voidTicket();
        await expect(fresh.link(async()=>true)).rejects.toThrow();
    });
    it('fails closed before payment on cancellation, a rejected identity, or a stale MPC response',async()=>{
        const f=await setup();
        f.confirmPurchase.mockResolvedValueOnce(false);
        await expect(f.order()).rejects.toThrow();
        expect(f.exchange).not.toHaveBeenCalled();
        f.exchange.mockRejectedValueOnce(new Error('issuer_unavailable'));
        await expect(f.order()).rejects.toThrow();
        const exchange=f.exchange.getMockImplementation()!;
        f.exchange.mockImplementationOnce(async req=>({...await exchange(req),gate:'old.testnet'}));
        await expect(f.order()).rejects.toThrow();
        f.exchange.mockImplementationOnce(async req=>({...await exchange(req),p:'9'.repeat(64)}));
        await expect(f.order()).rejects.toThrow();
        f.signal.abort();
        await expect(f.order()).rejects.toThrow();
        expect(f.fetcher).not.toHaveBeenCalled();
    });
});
