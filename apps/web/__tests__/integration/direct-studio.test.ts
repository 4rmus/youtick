// LOCAL_TEST. A mock signed-in user exercises real IndexedDB, Studio approval and upload-intent signing.
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { expect as check, type Browser, type Route } from '@playwright/test';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { baseDecode, PublicKey } from 'near-api-js';
import { ticketIdFromPublicKey } from '@/lib/ticket-keys/keys';
import { STREAM_PROFILE } from '../../../../protocol/paid-media-v1/stream';
import { appStyles, launchBrowser } from '../../scripts/test-browser.mjs';

vi.unmock('near-api-js');
const origin = 'https://artist.test';
const market = 'market.testnet';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
let browser: Browser, script: string, recoveryScript: string, css: string;

async function buildStudio(recovery = false) {
    const output = await build({
        stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
            import { createRoot } from 'react-dom/client';
            import { QueryProvider } from './components/providers/QueryProvider';
            import { NearAuthV2Provider, useNearAuthV2 } from './components/v2/NearAuthV2Provider';
            import { BuyTicket } from './components/v2/BuyTicket';
            import { DiscoverView } from './components/discover/DiscoverView';
            import { UploadForm, PublishedUpload } from './components/v2/UploadForm';
            function Screen() {
                const { session, completeDirect } = useNearAuthV2();
                if (session.status === 'signed_in') {
                    if (location.pathname === '/discover') return <DiscoverView/>;
                    if (location.pathname === '/tickets/buy') return <BuyTicket publicationId="film"/>;
                    if (location.pathname === '/published') return <PublishedUpload id="film" title="Encore" tr={navigator.language.startsWith('tr')} edit={()=>{}}/>;
                }
                if (process.env.NEXT_PUBLIC_V2_STUDIO_RECOVERY === 'true' || session.status === 'signed_in') return <UploadForm/>;
                return <button onClick={() => void completeDirect({
                    accountId:(location.search === '?other' ? '5' : '2').repeat(64), deviceSession:'3'.repeat(64),
                    linkToken:null, ckdKey:new Uint8Array(32), gateKeys:[{gateAccountId:'private:v1',ckdKey:new Uint8Array(32)}]
                },!location.pathname.startsWith('/tickets') && location.pathname !== '/discover')}>Login</button>;
            }
            window.cleeng = { setAuthTokens: () => undefined };
            createRoot(document.body).render(<QueryProvider><NearAuthV2Provider><Screen/></NearAuthV2Provider></QueryProvider>);
        ` },
        bundle: true, write: false, jsx: 'automatic',
        alias: { util: createRequire(import.meta.url).resolve('next/dist/compiled/util') },
        plugins: [{ name: 'screen', setup(plugin) {
            plugin.onLoad({ filter: /\.jpg$/ }, () => ({ contents: 'export default { src: "/artist.jpg", width:640, height:360 }' }));
            plugin.onLoad({ filter: /next\/navigation\.js$/ }, () => ({ contents: 'export const usePathname=()=>location.pathname;' }));
        } }],
        define: { global: 'globalThis', __dirname: '"/"', 'process.env': JSON.stringify({
            NODE_ENV: 'production', NEXT_PUBLIC_NEAR_NETWORK: 'testnet', NEXT_PUBLIC_MARKET_CONTRACT_ID: market,
            NEXT_PUBLIC_MARKET_V2_CONTRACT_ID: market, NEXT_PUBLIC_V2_DIRECT_LOGIN: 'true',
            NEXT_PUBLIC_V2_STUDIO_RECOVERY: recovery ? 'true' : 'false',
            NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED: 'true', NEXT_PUBLIC_GOOGLE_CLIENT_ID: '123-test.apps.googleusercontent.com',
            NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT: 'a'.repeat(64), NEXT_PUBLIC_RELAYER_URL: origin,
            NEXT_PUBLIC_MEDIA_BRIDGE_URL: origin, NEXT_PUBLIC_PAYMENT_SERVICE_URL: origin,
            NEXT_PUBLIC_V2_CARD_RAIL: 'sandbox', NEXT_PUBLIC_V2_MEDIA_PROFILE: 'stream', NEXT_PUBLIC_STREAM_CUSTOMER_CODE: 'fixture1',
        }) },
    });
    return output.outputFiles[0].text;
}

beforeAll(async () => {
    [script, recoveryScript] = await Promise.all([buildStudio(), buildStudio(true)]);
    css = await appStyles();
    browser = await launchBrowser();
}, 30_000);
afterAll(async () => { await browser?.close(); });

it.each([360, 1280])('requires explicit Studio approval after card issuance with no legacy login at %i px', async width => {
    const tr = width === 360;
    const page = await browser.newPage({ locale: tr ? 'tr-TR' : 'en-US', viewport: { width, height: 800 }, serviceWorkers: 'block' });
    let enabled = false, issued = false, creator = '', publicKey = '', upload = '', expiry = '0';
    let orders = 0, activations = 0, unexpected = 0, intents = 0;
    let order: Record<string, string> | undefined;
    const reference = 'b'.repeat(64);
    const verify = (fields: string[], signature: string) => PublicKey.fromString(publicKey)
        .verify(new TextEncoder().encode(['youtick.studio.v1', 'testnet', market, ...fields].join('\n')), Buffer.from(signature, 'base64'));
    try {
        await page.route('**/*', route => {
            const request = route.request();
            const { origin: host, pathname } = new URL(request.url());
            const reject = () => { unexpected++; return route.abort(); };
            if (host !== origin) return reject();
            if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
                body: '<!doctype html><meta name="viewport" content="width=device-width"><body></body>' });
            if (pathname === '/__health') return route.fulfill({ json: { streamConfigured: true, newUploadReady: true } });
            if (pathname === '/v1/upload-preflight') return route.fulfill({ json: { available: true } });
            if (pathname === '/v1/devices/session') return route.fulfill({ json: { active: true } });
            if (pathname.startsWith('/v1/card-uploads')) {
                if (request.method() === 'POST') {
                    orders++;
                    order = request.postDataJSON();
                    if (!enabled || order?.creator_id !== creator) return reject();
                }
                return route.fulfill({ json: { ...order, status: issued ? 'issued' : 'awaiting_payment', gross_minor: '500',
                    currency: 'USD', payment_reference_hmac: reference, checkout: { provider: 'cleeng', environment: 'sandbox',
                        publisher_id: '123', offer_id: 'S123456_US', jwt: 'fixture', refresh_token: 'fixture' } } });
            }
            if (request.method() !== 'POST') return reject();
            const args = request.postDataJSON();
            if (pathname === '/v1/studio/register') {
                const id = sha('youtick.studio.v1|' + args.creator_public_key);
                if (creator && creator !== id) return reject();
                creator = id;
                publicKey = args.creator_public_key;
                if (!verify(['register', creator, sha(args.device_session)], args.signature)) return reject();
                return route.fulfill({ json: { creator_id: creator } });
            }
            if (pathname === '/api/near-rpc') {
                if (args.params.finality !== 'final' || args.params.account_id !== market) return reject();
                const job = { ...STREAM_PROFILE, ...order, status: 'Authorized', fee_asset: 'CARD_USD', fee_amount: '500',
                    fee_quote_hash: reference, upload_public_key: upload, upload_key_expires_at_ms: expiry };
                const values: Record<string, unknown> = { direct_studio_enabled: enabled, is_direct_studio_job: true, resolve_studio_creator: creator, get_media_job: issued ? job : null };
                if (!(args.params.method_name in values)) return reject();
                return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(values[args.params.method_name]))] } } });
            }
            if (pathname === '/v1/studio/activate') {
                if (!issued || !order || args.creator_public_key !== publicKey || args.job_id !== order.job_id
                    || !verify(['activate_card_upload', creator, args.job_id, reference, upload, args.new_public_key, args.expires_at_ms], args.signature)) return reject();
                activations++;
                upload = args.new_public_key;
                expiry = args.expires_at_ms;
                return route.fulfill({ status: 202, json: {} });
            }
            if (pathname === '/v1/upload-intents') {
                if (!upload || args.envelope.session_public_key !== upload || args.envelope.account_id !== creator) return reject();
                intents++;
                return route.fulfill({ status: 503, json: { error: 'provider_create_ambiguous' } });
            }
            return reject();
        });
        async function select() {
            await page.goto(origin + '/studio');
            await page.addStyleTag({ content: css });
            await page.addScriptTag({ content: script });
            await page.getByRole('button', { name: 'Login' }).click();
            await page.locator('input[type=file]').setInputFiles({ name: 'film.mp4', mimeType: 'video/mp4', buffer: Buffer.from('movie') });
        }
        await select();
        await check(page.getByRole('radio')).toHaveCount(0);
        const pay = page.getByRole('button', { name: tr ? /Kartla öde/ : /Pay by card/ });
        await page.locator('#studio-title').fill('Film');
        await page.locator('#studio-price').fill('5.123');
        await check(pay).toBeDisabled();
        await page.locator('#studio-price').fill('5');
        await pay.click();
        await check(page.getByRole('alert')).toContainText(tr ? 'Stüdyoya' : 'Studio access');
        expect(orders).toBe(0);
        enabled = true;
        await pay.click();
        await check(page.locator('[data-cleeng-widget]')).toHaveCount(1);
        expect(JSON.parse((await page.locator('[data-cleeng-widget]').getAttribute('data-cleeng-props'))!).checkout)
            .toEqual({ mode: 'standard' });
        expect(activations).toBe(0);
        if (tr) {
            await page.evaluate(() => sessionStorage.clear());
            await select();
            await check(page.getByRole('button', { name: /Ödeme formunu yenile/ })).toBeVisible();
        }
        issued = true;
        const approve = page.getByRole('button', { name: tr ? /Yüklemeyi onayla/ : /Approve upload/ });
        await check(approve).toBeVisible();
        expect(activations).toBe(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await approve.click();
        await check(page.getByRole('alert')).toContainText(tr ? 'Tekrar ödeme yapmadan' : 'Use Resume');
        expect({ orders, activations, intents, unexpected }).toEqual({ orders: 1, activations: 1, intents: 1, unexpected: 0 });
        expect(page.context().pages()).toHaveLength(1);
    } finally { await page.close(); }
}, 20_000);

it('moves Studio after site data loss, confirms the exact new key, and survives another reload', async () => {
    const page = await browser.newPage({ locale: 'tr-TR', hasTouch: true, viewport: { width: 360, height: 780 }, serviceWorkers: 'block' });
    const rpId = new URL(origin).hostname;
    const user = '2'.repeat(64);
    const random = () => randomBytes(32).toString('base64url');
    const fingerprint = 'a'.repeat(64);
    let creator = '', active = '', backup = '', epoch = 0;
    let submissions = 0, unexpected = 0, registrations = 0;
    const checks = new Set<string>();
    const verify = (key: string, fields: string[], signature: string) => PublicKey.fromString(key)
        .verify(new TextEncoder().encode(['youtick.studio.v1', 'testnet', market, ...fields].join('\n')), Buffer.from(signature, 'base64'));
    try {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('WebAuthn.enable');
        await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
            protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal',
            hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true,
        } });
        await page.route('**/*', async route => {
            const request = route.request();
            const { origin: host, pathname } = new URL(request.url());
            if (host === 'https://accounts.google.com') return route.abort();
            const reject = () => { unexpected++; return route.abort(); };
            if (host !== origin) return reject();
            if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
                body: '<!doctype html><meta name="viewport" content="width=device-width"><body></body>' });
            if (request.method() === 'GET' && request.resourceType() === 'image') return route.abort();
            if (request.method() !== 'POST') return reject();
            const args = request.postDataJSON();
            if (pathname === '/api/near-rpc') {
                const { method_name, account_id, finality, args_base64 } = args.params;
                const payload = JSON.parse(atob(args_base64));
                if (finality !== 'final' || account_id !== market) return reject();
                const values: Record<string, unknown> = {
                    resolve_studio_creator: payload.creator_public_key === active ? creator : null,
                    get_studio_authority: backup ? { creator_public_key: active, recovery_public_key: backup, epoch } : null,
                    is_google_studio_recovery: false,
                    can_enroll_studio_recovery: !backup,
                };
                if (!(method_name in values)) return reject();
                return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(values[method_name]))] } } });
            }
            if (pathname === '/v1/devices/session') return route.fulfill({ json: { active: true } });
            if (pathname === '/v1/identity/logout') return route.fulfill({ json: { active: false } });
            const step = (create: boolean, id?: string, restricted = false) => {
                const challenge = random();
                if (restricted) checks.add(challenge);
                return route.fulfill({ status: id ? 202 : 200, json: { market, fingerprint, challenge, verifier: random(),
                    options: create ? { challenge, rp: { id: rpId, name: 'Test' },
                        user: { id: Buffer.from(user, 'hex').toString('base64url'), name: 'Test', displayName: 'Test' } }
                        : { challenge, rpId, allowCredentials: id ? [{ type: 'public-key', id }] : [] } } });
            };
            if (pathname === '/v1/identity/challenge') return step(args.method === 'register', undefined, args.method === 'studio');
            if (pathname === '/v1/identity/finish') {
                if (Object.keys(args.credential.clientExtensionResults).length) return reject();
                if (args.credential.response.attestationObject) return step(false, args.credential.id);
                if (checks.delete(args.challenge)) {
                    return route.fulfill({ json: { account_id: user, market, fingerprint, studio_verified: true } });
                }
                return route.fulfill({ json: { account_id: user, market, fingerprint, link_token: null,
                    device_session: randomBytes(32).toString('hex'), ticket_key: '4'.repeat(64) } });
            }
            if (pathname === '/v1/studio/status') return route.fulfill({ json: { creator_id: creator || null } });
            if (pathname === '/v1/studio/register') {
                if (!active) {
                    active = args.creator_public_key;
                    creator = sha('youtick.studio.v1|' + active);
                }
                if (args.creator_public_key !== active || !verify(active, ['register', creator, sha(args.device_session)], args.signature)) return reject();
                registrations++;
                return route.fulfill({ json: { creator_id: creator } });
            }
            if (pathname === '/v1/studio/enroll') {
                const fields = ['enroll_studio_recovery', creator, active, args.recovery_public_key, args.expires_at_ms];
                if (backup || !verify(active, fields, args.signature) || !verify(args.recovery_public_key, fields, args.recovery_signature)) return reject();
                backup = args.recovery_public_key;
                return route.fulfill({ json: { state: 'submitted' } });
            }
            if (pathname === '/v1/studio/recover') {
                const fields = ['recover_studio', creator, String(epoch), active, args.new_public_key, args.expires_at_ms];
                if (args.creator_id !== creator || args.epoch !== epoch || args.new_public_key === active
                    || !verify(backup, fields, args.signature) || !verify(args.new_public_key, fields, args.new_signature)) return reject();
                active = args.new_public_key;
                epoch++;
                submissions++;
                // A lost HTTP reply must reconcile through the view without another signature.
                return route.abort();
            }
            return reject();
        });
        async function open() {
            await page.goto(origin + '/studio');
            await page.addStyleTag({ content: css });
            await page.addScriptTag({ content: recoveryScript });
        }
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        await open();
        await button('Geçiş anahtarıyla yeni hesap aç').tap();
        await button('Geçiş anahtarını doğrula').tap();
        await check(button('Kurtarmayı aç')).toBeDisabled();
        const first = active;
        await page.getByRole('checkbox').check();
        await button('Kurtarmayı aç').tap();
        await check(page.getByText(/Kurtarma açık/)).toBeVisible();
        await page.goto('about:blank');
        await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
        await open();
        await button('Geçiş anahtarıyla gir').tap();
        await check(button('Geçiş anahtarıyla taşı')).toBeDisabled();
        await check(page.locator('input[type=file]')).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.getByRole('checkbox').check();
        await button('Geçiş anahtarıyla taşı').tap();
        await check(page.getByText(/Kurtarma açık/)).toBeVisible();
        await check(page.locator('input[type=file]')).toHaveCount(1);
        expect(active !== first && creator === sha('youtick.studio.v1|' + first)).toBe(true);
        await open();
        await button('Geçiş anahtarıyla gir').tap();
        await check(page.getByText(/Kurtarma açık/)).toBeVisible();
        // A different browser now completes a further rotation. The open tab must drop Studio on resume.
        active = '';
        await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
        await check(page.getByText(/Stüdyo erişimi başka bir tarayıcıya taşındı/)).toBeVisible();
        await check(page.locator('input[type=file]')).toHaveCount(0);
        expect({ registrations, submissions, unexpected }).toEqual({ registrations: 3, submissions: 1, unexpected: 0 });
    } finally { await page.close(); }
}, 25_000);

it.each([360, 1280])('plays the artist’s work from Studio and Discover without checkout at %i px', async width => {
    const tr = width === 360;
    const page = await browser.newPage({ locale: tr ? 'tr-TR' : 'en-US', viewport: { width, height: 800 }, serviceWorkers: 'block' });
    const watch = page.getByRole('button', { name: tr ? 'Eserimi izle' : 'Watch my work' });
    const host = 'https://customer-fixture1.cloudflarestream.com';
    const unexpected: string[] = [];
    let creator = '', publicKey = '', plays = 0, registered = 0, tickets = 0;
    let status = 'ACTIVE', other = false, revoked = false, denied = false;
    const nonces = new Set<string>();
    page.setDefaultTimeout(5000);
    try {
        await page.route('**/*', async route => {
            const request = route.request();
            const { origin: site, pathname } = new URL(request.url());
            if (site === host) return deliverVideo(route, pathname);
            if (site !== origin) return route.abort();
            if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
                body: '<!doctype html><meta name="viewport" content="width=device-width"><body></body>' });
            if (pathname === '/v1/devices/session') return route.fulfill(revoked
                ? { status: 401, json: { error: 'device_session_revoked' } } : { json: { active: true } });
            if (pathname === '/v1/studio/register') {
                registered++;
                publicKey = request.postDataJSON().creator_public_key;
                creator = sha('youtick.studio.v1|' + publicKey);
                return route.fulfill({ json: { creator_id: creator } });
            }
            if (pathname === '/api/near-rpc') {
                const method = request.postDataJSON().params.method_name;
                const work = { ...STREAM_PROFILE, publication_id: 'film', creator_id: other ? 'b'.repeat(64) : creator,
                    title: 'Encore', playback_id: '0123456789abcdef0123456789abcdef', published_at_ms: 1791360000000,
                    generation: 2, price_usdc: '5000000', availability: status };
                const views: Record<string, unknown> = { get_publications: [work], get_publication: work,
                    get_publications_count: 1, resolve_studio_creator: creator };
                if (method === 'get_tickets' || method === 'get_ticket') {
                    tickets++;
                    const args = JSON.parse(atob(request.postDataJSON().params.args_base64));
                    views[method] = method === 'get_ticket' ? null : args.ticket_ids.map(() => null);
                }
                if (!(method in views)) return route.abort();
                return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(views[method]))] } } });
            }
            if (pathname === '/v3/studio-playback-tokens') {
                const body = request.postDataJSON();
                const message = ['youtick.studio.v1', 'testnet', market, 'playback', creator,
                    JSON.stringify([origin, origin, 'film', 2, body.nonce, body.expires_at_ms])].join('\n');
                if (body.creator !== creator || body.creator_public_key !== publicKey || body.generation !== 2
                    || body.publication !== 'film' || body.expires_at_ms <= Date.now() || nonces.has(body.nonce)
                    || !PublicKey.fromString(publicKey).verify(new TextEncoder().encode(message), Buffer.from(body.signature, 'base64'))) {
                    return route.fulfill({ status: 403, json: { error: 'playback_denied' } });
                }
                nonces.add(body.nonce);
                if (denied) return route.fulfill({ status: 403, json: { error: 'playback_denied' } });
                plays++;
                return route.fulfill({ json: {
                    schema: 'youtick.livepeer-playback-token.v3', provider: 'cloudflare-stream', playback_id: '0123456789abcdef0123456789abcdef',
                    token: 'eyJabc.bbb.ccc', expires_at_ms: String(Date.now() + 180000),
                    hls_url: host + '/eyJabc.bbb.ccc/manifest/video.m3u8',
                } });
            }
            if (request.method() === 'POST' && pathname !== '/v1/identity/logout') unexpected.push(pathname);
            return route.abort();
        });
        async function open(path: string) {
            await page.goto(origin + path);
            await page.addStyleTag({ content: css });
            await page.addScriptTag({ content: script });
            await page.getByRole('button', { name: 'Login' }).click();
        }
        async function play(stop: 'close' | 'deny' | 'revoke') {
            await check(watch).toBeVisible();
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            await watch.click();
            await page.waitForFunction(() => {
                const video = document.querySelector('video');
                return video && !video.paused && video.currentTime > 0;
            });
            await check(page.getByRole('dialog')).not.toContainText(/ticket code|bilet kodu/i);
            await check(page.locator('dialog:focus-within')).toHaveCount(1);
            if (stop === 'revoke') {
                revoked = true;
                await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
                await check(page.getByRole('button', { name: 'Login' })).toBeVisible();
                revoked = false;
            } else {
                if (stop === 'deny') {
                    denied = true;
                    await page.clock.fastForward(125_000);
                    await check(page.getByRole('dialog').getByRole('alert')).toBeVisible();
                    expect(await page.locator('video').getAttribute('src')).toBeNull();
                    denied = false;
                }
                await page.keyboard.press('Escape');
                await check(watch).toBeFocused();
            }
            await check(page.locator('video')).toHaveCount(0);
        }
        await open('/studio');
        await page.getByRole('button', { name: tr ? 'Sanatçı paneli' : 'Artist dashboard' }).click();
        await play('close');
        await open('/published');
        await check(watch).toBeVisible();
        await open('/discover');
        const card = page.getByRole('link', { name: /Encore/ });
        await check(card).toContainText(tr ? 'Eserin' : 'Your work');
        await page.clock.install();
        await open((await card.getAttribute('href'))!);
        await check(page.getByRole('heading', { name: tr ? 'Bu eser sana ait' : 'This is your work' })).toBeVisible();
        await check(page.getByText(tr ? 'Bilet nasıl işler?' : 'How your ticket works')).toHaveCount(0);
        await play('deny');
        status = 'SALES_SUSPENDED';
        await open('/tickets/buy');
        await play('revoke');
        expect(plays).toBe(3);
        expect(nonces.size).toBe(4);
        expect(tickets).toBe(0);
        expect(registered).toBe(2);
        expect(unexpected).toEqual([]);
        status = 'TAKEDOWN';
        await open('/tickets/buy');
        await check(page.getByText(tr ? 'Gösterim kaldırıldı' : 'Screening removed')).toBeVisible();
        await check(watch).toHaveCount(0);
        other = true;
        status = 'ACTIVE';
        await open('/tickets/buy');
        await check(page.getByText(tr ? '1 bilet' : '1 ticket', { exact: true })).toBeVisible();
        await check(watch).toHaveCount(0);
        other = false;
        await open('/tickets/buy?other');
        await check(page.getByText(tr ? '1 bilet' : '1 ticket', { exact: true })).toBeVisible();
        await check(watch).toHaveCount(0);
        expect(tickets).toBeGreaterThan(0);
        expect(plays).toBe(3);
    } finally { await page.close(); }
}, 30_000);

async function deliverVideo(route: Route, pathname: string) {
    const file = pathname.split('/').at(-1)!;
    if (!['video.m3u8', 'init.mp4', 'part0.mp4'].includes(file)) return route.abort();
    const body = await readFile('__tests__/fixtures/player/' + file);
    const playlist = file === 'video.m3u8';
    return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' },
        contentType: playlist ? 'application/vnd.apple.mpegurl' : 'video/mp4',
        body: playlist ? body.toString().replace(/(init|part0)\.mp4/g, '../../0123456789abcdef0123456789abcdef/video/720/$1.mp4?p=test&s=test') : body });
}

const cardPlaybackCases = [[360, 'void'], [1280, 'removed'], [360, 'expired']] as const;
it.each(cardPlaybackCases)('keeps the Direct session through card return at %i px and stops playback when %s', async (width, reason) => {
    const tr = width === 360;
    const page = await browser.newPage({ locale: tr ? 'tr-TR' : 'en-US', viewport: { width, height: 820 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const host = 'https://customer-fixture1.cloudflarestream.com';
    const path = '/tickets/buy?publication=film';
    const creator = 'b'.repeat(64);
    const order = { order_id: 'a'.repeat(32), ticket_id: '', publication_id: 'film', payment_reference_hmac: 'c'.repeat(64),
        gross_minor: '500', currency: 'USD', needs_signature: false, status: 'awaiting_payment' };
    let orders = 0, signatures = 0, tokens = 0, media = 0, documents = 0, polls = 0;
    let ticketKey = '', device = '', confirmed = false, revoked = false;
    const expires = String(Date.now() + (reason === 'expired' ? 35_000 : 86400000));
    const unexpected: string[] = [];
    try {
        await page.clock.install();
        await page.route('**/*', async route => {
            const req = route.request();
            const { origin: site, pathname } = new URL(req.url());
            if (site === host) {
                media++;
                return deliverVideo(route, pathname);
            }
            if (site !== origin) return route.abort();
            if (req.isNavigationRequest()) {
                documents++;
                return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width"><body></body>' });
            }
            if (pathname === '/v1/funnel') return route.fulfill({ status: 204 });
            if (pathname === '/v1/identity/logout' && revoked && reason === 'removed') return route.fulfill({ status: 204 });
            if (pathname === '/v1/screening') return route.fulfill({ body: 'null', contentType: 'application/json' });
            if (pathname === '/v1/devices/session') return route.fulfill({ json: { active: true } });
            if (pathname === '/api/near-rpc') {
                const { params } = req.postDataJSON();
                const args = JSON.parse(atob(params.args_base64));
                const ticket = { ticket_id: order.ticket_id, ticket_public_key: ticketKey, creator_id: creator,
                    publication_id: 'film', gross_usdc_micro: '0', rail: 'card', device_epoch: revoked && reason === 'removed' ? 1 : 0, purchased_at_ms: '1',
                    card: { gross_minor: '500', currency: 'USD', payment_reference_hmac: order.payment_reference_hmac },
                    status: revoked && reason === 'void' ? 'voided' : tokens ? 'watched' : 'purchased',
                    devices: revoked && reason !== 'expired' ? [] : [{ session_public_key: device, authorized_at_ms: '1', expires_at_ms: expires }] };
                const values: Record<string, unknown> = {
                    get_publication: { ...STREAM_PROFILE, publication_id: 'film', creator_id: creator, title: 'Encore',
                        generation: 1, availability: 'ACTIVE', price_usdc: '5000000' },
                    get_publications_count: 0, get_publications: [],
                    get_tickets: args.ticket_ids?.map(() => null),
                    get_ticket: confirmed && args.ticket_id === order.ticket_id ? ticket : null,
                };
                if (params.finality !== 'final' || !(params.method_name in values)) return route.abort();
                return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(values[params.method_name]))] } } });
            }
            if (pathname === '/v1/card-orders' && req.method() === 'POST') {
                orders++;
                ticketKey = req.postDataJSON().ticket_public_key;
                order.ticket_id = ticketIdFromPublicKey(baseDecode(ticketKey.slice(8)));
                return route.fulfill({ status: 201, json: { ...order, status: 'created', needs_signature: true,
                    checkout: { provider: 'cleeng', environment: 'sandbox', publisher_id: '123', offer_id: 'S123456_US',
                        jwt: 'fixture', refresh_token: 'fixture' } } });
            }
            if (pathname === '/v1/card-orders/' + order.order_id + '/device' && req.method() === 'POST') {
                signatures++;
                device = req.postDataJSON().session_public_key;
                return route.fulfill({ json: order });
            }
            if (pathname === '/v1/card-orders/' + order.order_id && req.method() === 'GET') {
                polls++;
                return route.fulfill({ json: order });
            }
            if (pathname === '/v3/playback-tokens') {
                const { request } = req.postDataJSON();
                if (request.ticket_id !== order.ticket_id || request.session_public_key !== device || !confirmed || revoked) {
                    unexpected.push(pathname);
                    return route.abort();
                }
                tokens++;
                return route.fulfill({ json: { schema: 'youtick.livepeer-playback-token.v3', provider: 'cloudflare-stream',
                    playback_id: '0123456789abcdef0123456789abcdef', token: 'eyJabc.bbb.ccc',
                    expires_at_ms: String(Date.now() + 180000), hls_url: host + '/eyJabc.bbb.ccc/manifest/video.m3u8' } });
            }
            if (req.method() === 'POST') unexpected.push(pathname);
            return route.abort();
        });
        await page.goto(origin + path + '&extra=ignored#before');
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: script });
        await page.getByRole('button', { name: 'Login' }).click();
        await page.getByRole('checkbox').check();
        await page.getByRole('button', { name: tr ? 'Kartla ödemeye geç' : 'Continue to card payment' }).click();
        const widget = page.locator('[data-cleeng-widget="checkout"]');
        const props = JSON.parse((await widget.getAttribute('data-cleeng-props'))!);
        // Model the hosted widget's top-level navigation, including its home-page fallback.
        const target = props.checkout.paymentSuccessRedirectUrl || origin + '/';
        await page.evaluate(url => { window.top!.location.href = url; }, target);
        await check(page).toHaveURL(origin + path + '#ticket-player');
        expect(documents).toBe(1);
        await check(widget).toHaveCount(0);
        await check(page.getByText(tr ? /Ödemen kontrol ediliyor/ : /Checking your payment/)).toBeVisible();
        await check(page.getByRole('button', { name: 'Login' })).toHaveCount(0);
        await check(page.locator('video')).toHaveCount(0);
        order.status = 'paid';
        await page.clock.fastForward(4500);
        await check(page.getByText(tr ? /Biletin hazırlanıyor/ : /ticket is being issued/)).toBeVisible();
        order.status = 'issued';
        await page.clock.fastForward(4500);
        await check.poll(() => polls).toBeGreaterThanOrEqual(2);
        await check(page.locator('video')).toHaveCount(0);
        confirmed = true;
        await page.clock.fastForward(4500);
        const play = page.getByRole('button', { name: tr ? 'Oynat' : 'Play', exact: true });
        await check(play).toBeVisible();
        await check(play).toBeFocused();
        await check(page.getByText(tr ? 'Biletin hazır' : 'Your ticket is ready')).toBeVisible();
        await check(page.locator('video')).toHaveCount(1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        expect({ orders, signatures, tokens, media, documents }).toEqual({ orders: 1, signatures: 1, tokens: 0, media: 0, documents: 1 });
        await play.press('Enter');
        await page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) > 0);
        expect(tokens).toBe(1);
        revoked = true;
        await page.clock.fastForward(reason === 'expired' ? 40_000 : 4500);
        await check(page.locator('video')).toHaveCount(0);
        if (reason === 'removed') await check(page.getByRole('button', { name: 'Login' })).toBeVisible();
        expect({ orders, signatures, tokens, unexpected }).toEqual({ orders: 1, signatures: 1, tokens: 1, unexpected: [] });
    } finally { await page.close(); }
}, 25_000);
