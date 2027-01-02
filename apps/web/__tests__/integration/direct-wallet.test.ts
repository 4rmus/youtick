import { createRequire } from 'node:module';
import { expect as check } from '@playwright/test';
import { build } from 'esbuild';
import { baseDecode, KeyPair } from 'near-api-js';
import { expect, it, vi } from 'vitest';
import { STREAM_PROFILE } from '../../../../protocol/paid-media-v1/stream';
import { deriveRootKey, ticketIdFromPublicKey, ticketKey } from '@/lib/ticket-keys/keys';
import { appStyles, launchBrowser } from '../../scripts/test-browser.mjs';

vi.unmock('near-api-js');

it('buys a mobile USDC ticket with an injected test wallet after explicit consent, without a funding or delegation request', async () => {
    const origin = 'https://app.test', market = 'market.testnet', creator = 'b'.repeat(64), account = 'buyer.testnet';
    const usdc = '3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af';
    const vat = KeyPair.fromRandom('ed25519');
    const card = ticketKey(deriveRootKey(new Uint8Array(32).fill(4)), 0);
    const script = await build({
        stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
            import { createRoot } from 'react-dom/client';
            import { KeyPair, KeyPairSigner } from 'near-api-js';
            import { QueryProvider } from './components/providers/QueryProvider';
            import { NearAuthV2Provider, useNearAuthV2 } from './components/v2/NearAuthV2Provider';
            import { BuyTicket } from './components/v2/BuyTicket';
            import { base64Encode } from './lib/crypto/codec';
            const key = KeyPair.fromRandom('ed25519');
            const account = { accountId:'buyer.testnet', publicKey:key.getPublicKey().toString() };
            const signer = new KeyPairSigner(key);
            addEventListener('near-selector-ready', () => dispatchEvent(new CustomEvent('near-wallet-injected', {detail:{
                manifest:{id:'local',features:{testnet:true,signMessage:true,signAndSendTransaction:true,signInWithoutAddKey:true}},
                signIn:async()=>[account], getAccounts:async()=>[account], signOut:async()=>{},
                signMessage:async data=>({...account,signature:base64Encode((await signer.signNep413Message(account.accountId,data)).signature)}),
                signAndSendTransaction:async input=>{
                    await window.recordPayment(input);
                    return {transaction:{signer_id:input.signerId,public_key:account.publicKey,receiver_id:input.receiverId}};
                }
            }})));
            function Screen(){
                const {session,completeDirect}=useNearAuthV2();
                const ckdKey=new Uint8Array(32).fill(4);
                return session.status==='signed_in' ? <BuyTicket publicationId="film"/> : <button onClick={()=>completeDirect({
                    accountId:'a'.repeat(64),deviceSession:'e'.repeat(64),linkToken:null,ckdKey,
                    gateKeys:[{gateAccountId:'private:v1',ckdKey}],
                },false)}>Start</button>;
            }
            createRoot(document.body).render(<QueryProvider><NearAuthV2Provider><Screen/></NearAuthV2Provider></QueryProvider>);
        ` },
        bundle: true, write: false, jsx: 'automatic',
        alias: { util: createRequire(import.meta.url).resolve('next/dist/compiled/util') },
        define: { global: 'globalThis', __dirname: '"/"', 'process.env': JSON.stringify({
            NODE_ENV: 'production', NEXT_PUBLIC_NEAR_NETWORK: 'testnet', NEXT_PUBLIC_MARKET_CONTRACT_ID: market,
            NEXT_PUBLIC_MARKET_V2_CONTRACT_ID: market, NEXT_PUBLIC_V2_DIRECT_LOGIN: 'true',
            NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED: 'true', NEXT_PUBLIC_GOOGLE_CLIENT_ID: '123-local.apps.googleusercontent.com',
            NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT: 'a'.repeat(64), NEXT_PUBLIC_RELAYER_URL: origin,
            NEXT_PUBLIC_MEDIA_BRIDGE_URL: origin, NEXT_PUBLIC_PAYMENT_SERVICE_URL: origin,
            NEXT_PUBLIC_V2_CARD_RAIL: 'sandbox', NEXT_PUBLIC_V2_CRYPTO_RAIL: 'on',
        }) },
    });
    const browser = await launchBrowser();
    try {
        const page = await browser.newPage({ locale: 'en-US', hasTouch: true, serviceWorkers: 'block', viewport: { width: 360, height: 760 } });
        const item = { ...STREAM_PROFILE, publication_id: 'film', creator_id: creator, title: 'Encore', availability: 'ACTIVE', price_usdc: '5000000' };
        let sends = 0, unexpected = 0, issued: object | null = null, expectedWalletTicket: string | undefined;
        await page.exposeFunction('recordPayment', (input: { network: string; signerId: string; receiverId: string;
            actions: Array<{ params: { methodName: string; args: { receiver_id: string; amount: string; msg: string } } }> }) => {
            sends++;
            const { methodName, args } = input.actions[0].params;
            const message = JSON.parse(args.msg);
            const id = ticketIdFromPublicKey(baseDecode(message.ticket_public_key.slice(8)));
            if (input.network !== 'testnet' || input.signerId !== account || input.receiverId !== usdc || methodName !== 'ft_transfer_call'
                || args.receiver_id !== market || args.amount !== item.price_usdc || message.publication_id !== item.publication_id
                || message.action !== 'buy_ticket_v2' || id !== expectedWalletTicket) return;
            issued = { ticket_id: id, ticket_public_key: message.ticket_public_key, publication_id: 'film', creator_id: creator,
                status: 'purchased', gross_usdc_micro: item.price_usdc, purchased_at_ms: '1', device_epoch: 0, rail: 'crypto',
                devices: [{ session_public_key: message.device.session_public_key, authorized_at_ms: '1', expires_at_ms: String(Date.now() + 120_000) }] };
        });
        await page.route('**/*', route => {
            const request = route.request();
            const { origin: host, pathname } = new URL(request.url());
            if (host === origin && request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
                body: '<!doctype html><meta name="viewport" content="width=device-width"><body></body>' });
            if (host !== origin) { unexpected++; return route.abort(); }
            if (pathname === '/v1/funnel') return route.fulfill({ status: 204 });
            if (pathname === '/v1/screening') return route.fulfill({ body: 'null', contentType: 'application/json' });
            if (pathname === '/v1/vat-attestations') {
                const { ticket_id } = request.postDataJSON();
                const expires = String(Date.now() + 240_000);
                const message = ['youtick.market-v2.vat.v1', 'testnet', market, ticket_id, 'film', '5000000', '833334', expires, '1'].join('\n');
                return route.fulfill({ json: { gross_usdc_micro: '5000000', vat_usdc_micro: '833334', expires_at_ms: expires,
                    key_version: '1', signature: Buffer.from(vat.sign(new TextEncoder().encode(message)).signature).toString('base64') } });
            }
            if (pathname !== '/api/near-rpc') { unexpected++; return route.abort(); }
            const { params, id } = request.postDataJSON();
            if (params.finality !== 'final') { unexpected++; return route.abort(); }
            if (params.request_type === 'view_access_key' && params.account_id === account) {
                return route.fulfill({ json: { jsonrpc: '2.0', id, result: { nonce: 1, block_height: 100, permission: 'FullAccess' } } });
            }
            const args = JSON.parse(atob(params.args_base64));
            const methods: Record<string, unknown> = {
                get_publication: item, is_direct_studio_job: true, get_creator_wallet: 'artist.testnet', get_ticket: issued,
                get_governance_state: { new_purchases_paused: false }, get_vat_public_key: vat.getPublicKey().toString(),
                ft_balance_of: args.account_id === account ? '5000000' : '0',
            };
            if (params.method_name === 'get_tickets') {
                if (args.ticket_ids[0] !== card.ticketId) expectedWalletTicket = args.ticket_ids[0];
                methods.get_tickets = args.ticket_ids.map((candidate: string) => candidate === card.ticketId ? {
                    ticket_id: card.ticketId, ticket_public_key: card.publicKey, rail: 'card', publication_id: 'previous',
                    status: 'watched', creator_id: creator, gross_usdc_micro: '0', purchased_at_ms: '1', device_epoch: 0, devices: [],
                } : null);
            }
            if (!(params.method_name in methods)) { unexpected++; return route.abort(); }
            return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(methods[params.method_name]))] } } });
        });
        await page.goto(origin + '/tickets/buy');
        await page.addStyleTag({ content: await appStyles() });
        await page.addScriptTag({ content: script.outputFiles[0].text });
        const button = (name: RegExp) => page.getByRole('button', { name });
        await button(/^Start$/).tap({ timeout: 3000 });
        await check(button(/Continue to card/)).toBeVisible();
        await page.getByText('USDC', { exact: true }).tap({ timeout: 3000 });
        await button(/Connect NEAR wallet/).tap({ timeout: 3000 });
        await check(button(/Buy for 5 USDC/)).toBeDisabled();
        expect(sends).toBe(0);
        await page.getByRole('checkbox').check({ timeout: 3000 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await button(/Buy for 5 USDC/).tap({ timeout: 3000 });
        await check(page.getByText('Your ticket is ready')).toBeVisible();
        await check(button(/^Play$/)).toBeVisible();
        expect(await page.locator('video').getAttribute('src')).toBeNull();
        expect(sends).toBe(1);
        expect(unexpected).toBe(0);
    } finally {
        await browser.close();
    }
}, 25_000);
