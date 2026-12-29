// Browser-only synthetic fixture. No wallet, Google, Cleeng or RPC calls.
import { bls12_381 as bls } from '@noble/curves/bls12-381.js';
import { baseDecode } from 'near-api-js';
import { createViewerClient } from '../../lib/v2/viewer-client';
import { viewerPortal } from '../../lib/v2/viewer-portal';
import { serveViewer } from '../../lib/v2/viewer-host';
import { decodeG1, deriveAppId, encodeG1, encodeG2, hashAppIdWithPk } from '../../lib/ticket-keys/ckd';
import { ticketIdFromPublicKey } from '../../lib/ticket-keys/keys';
import { loadDeviceKey } from '../../lib/v2/device-key';
import { linkDevice } from '../../lib/v2/devices';
import { openCardOrder } from '../../lib/v2/card-checkout';

const viewerOrigin='https://viewer.example.test', portalOrigin='https://secure.example.test';
const contractId='market.testnet', gate='yt-viewer-v3.testnet';
const need=ok=>{if(!ok)throw Error('fixture_failed');};
const view=async (market,method,args)=>{
    need(market===contractId);
    const row=id=>window.ticket?.ticket_id===id?window.ticket:null;
    if (method==='get_ticket') return row(args.ticket_id);
    if (method==='get_tickets') return args.ticket_ids.map(row);
    if (method==='get_publication') return {publication_id:'film',availability:'ACTIVE'};
    throw Error();
};
if (location.origin===portalOrigin) {
    const root=bls.G2.Point.BASE.multiply(13n);
    const client=createViewerClient({contractId,viewerOrigin,mpcPublicKey:encodeG2(root),view,
        confirmPurchase:async()=>true, exchange:async({pk1})=>{
            const p='a'.repeat(64);
            const app=hashAppIdWithPk(root,deriveAppId(gate,'yt/auth/v3/'+p));
            return {p,gate,big_c:encodeG1(app.multiply(13n).add(decodeG1(pk1).multiply(3n))),
                big_y:encodeG1(bls.G1.Point.BASE.multiply(3n))};
        }});
    serveViewer({client,viewerOrigin,contractId,confirmDevice:async()=>true});
} else {
    const portal=viewerPortal(portalOrigin,contractId,viewerOrigin);
    const config={marketContractId:contractId,auth:{network:'testnet'},
        paymentServiceUrl:'https://payments.test',relayerUrl:'https://relay.test'};
    const fetch=async (url,init)=>{
        const body=JSON.parse(init.body);
        if (url.endsWith('/v1/devices')) {
            need(body.ticket_id===window.ticket.ticket_id && body.device_session==='fixture');
            window.ticket.devices.push({session_public_key:body.session_public_key,certificate_sha256:body.certificate_sha256,
                authorized_at_ms:String(Date.now()),expires_at_ms:String(Date.now()+864000000)});
            return Response.json({state:'listed'});
        }
        const created=url.endsWith('/v1/card-orders');
        if (created) {
            const ticket_id=ticketIdFromPublicKey(baseDecode(body.ticket_public_key.slice(8)));
            window.ticket={ticket_id,ticket_public_key:body.ticket_public_key,rail:'card',publication_id:'film',
                status:'purchased',creator_id:'creator.testnet',gross_usdc_micro:'0',device_epoch:0,devices:[],purchased_at_ms:'1'};
        } else need(body.signature && !body.token);
        return Response.json({order_id:'1'.repeat(32),ticket_id:window.ticket.ticket_id,publication_id:'film',
            status:created?'created':'awaiting_payment',payment_reference_hmac:'2'.repeat(64),currency:'USD',
            gross_minor:'500',needs_signature:created,checkout:{provider:'cleeng',environment:'sandbox',
                publisher_id:'123456789',offer_id:'S229081230_US',jwt:'stub',refresh_token:'stub'}},{status:created?201:200});
    };
    const controller=new AbortController(),signal=controller.signal;
    loadDeviceKey({network:'testnet',contractId,origin:viewerOrigin}).then(device=>{
        const button=document.createElement('button');
        button.textContent=document.documentElement.lang==='tr'?'Devam et':'Continue';
        button.onclick=async()=>{
            try {
                if (!window.ticket) {
                    const order=await openCardOrder({config,device,viewer:portal.checkout(signal),rail:'sandbox',
                        expectedPrice:'$5.00',publicationId:'film',consentVersion:'fixture',
                        paymentServiceUrl:config.paymentServiceUrl,deps:{view,fetch,signal}});
                    need(order.ticket.ticketId===window.ticket.ticket_id && !('sign' in order.ticket));
                    window.finished='enroll';
                } else {
                    const [entry]=await portal.recover(device,signal);
                    const linked=await linkDevice({config,device,ticketKey:entry,deviceSession:'fixture',deps:{view,fetch},signal});
                    need(linked.devices[0].session_public_key===device.sessionPublicKey);
                    window.finished='recover';
                }
            } catch {window.finished='failed';}
            finally {controller.abort();}
        };
        document.getElementById('app').append(button);
    });
}
