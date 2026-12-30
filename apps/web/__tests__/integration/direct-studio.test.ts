// LOCAL_TEST. A mock signed-in user exercises real IndexedDB, Studio approval and upload-intent signing.
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { expect as check, type Browser } from '@playwright/test';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { PublicKey } from 'near-api-js';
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
            import { UploadForm } from './components/v2/UploadForm';
            function Screen() {
                const { session, completeDirect } = useNearAuthV2();
                if (process.env.NEXT_PUBLIC_V2_STUDIO_RECOVERY === 'true' || session.status === 'signed_in') return <UploadForm/>;
                return <button onClick={() => void completeDirect({
                    accountId:'2'.repeat(64),deviceSession:'3'.repeat(64),linkToken:null,ckdKey:new Uint8Array(32),gateKeys:[]
                },true)}>Login</button>;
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
