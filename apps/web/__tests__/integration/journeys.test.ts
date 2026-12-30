import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { devices, expect as check, type Browser, type Page, type Route } from '@playwright/test';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { STREAM_PROFILE } from '../../../../protocol/paid-media-v1/stream';
import { deriveRootKey, ticketKey } from '@/lib/ticket-keys/keys';
import { ckdGates } from '@/lib/ticket-keys/ckd';
import { INSTANT_ACCESS_CONSENT_VERSION_TR } from '@/components/v2/instant-access-consent';
import { RETIRED_COPY } from '../unit/public-copy-rules';
import { appStyles, launchBrowser } from '../../scripts/test-browser.mjs';

vi.unmock('near-api-js');
const origin = 'https://app.test';
let browser: Browser;
let page: Page;
let css: string;
let script: string;
let balance: string;
let price: string;
let requests: string[];
let errors: Error[];
let confirmPurchase: boolean;
let ownsTicket: boolean;
const key = ticketKey(deriveRootKey(new Uint8Array(32)), 0);

function ticketReply(route: Route, tickets: { ticket_id: string }[]) {
    const { params } = route.request().postDataJSON();
    if (!['get_ticket', 'get_tickets'].includes(params.method_name)) return route.fallback();
    const args = JSON.parse(atob(params.args_base64));
    const lookup = (id: string) => tickets.find(ticket => ticket.ticket_id === id) ?? null;
    const value = params.method_name === 'get_tickets' ? args.ticket_ids.map(lookup) : lookup(args.ticket_id);
    return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(value))] } } });
}

async function buildScreens(privateLogin = false, payouts = false) {
    const bundle = await build({
        entryPoints: ['__tests__/integration/screens.tsx'], bundle: true, write: false, jsx: 'automatic',
        alias: { util: createRequire(import.meta.url).resolve('next/dist/compiled/util') },
        define: {
            global: 'globalThis', __dirname: '"/"', 'process.env': JSON.stringify({
                NODE_ENV: 'production', NEXT_PUBLIC_NEAR_NETWORK: 'testnet', NEXT_PUBLIC_MARKET_CONTRACT_ID: 'market.testnet',
                NEXT_PUBLIC_MARKET_V2_CONTRACT_ID: 'market.testnet', NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2: 'true',
                NEXT_PUBLIC_CKD_GATE_ACCOUNT_ID: privateLogin ? undefined : ckdGates('testnet').current!.gateAccountId, NEXT_PUBLIC_NEAR_AUTH_CLIENT_ID: 'test',
                NEXT_PUBLIC_RELAYER_URL: origin, NEXT_PUBLIC_PAYMENT_SERVICE_URL: origin, NEXT_PUBLIC_MEDIA_BRIDGE_URL: origin,
                NEXT_PUBLIC_V2_CARD_RAIL: 'sandbox', NEXT_PUBLIC_V2_MEDIA_PROFILE: 'stream', NEXT_PUBLIC_STREAM_CUSTOMER_CODE: 'fixture1',
                NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED: 'true',
                ...(payouts ? { NEXT_PUBLIC_ENABLE_NEAR_AUTH_V2: undefined, NEXT_PUBLIC_CKD_GATE_ACCOUNT_ID: undefined,
                    NEXT_PUBLIC_NEAR_AUTH_CLIENT_ID: undefined, NEXT_PUBLIC_V2_DIRECT_LOGIN: 'true', NEXT_PUBLIC_V2_CARD_PAYOUTS: 'true',
                    NEXT_PUBLIC_GOOGLE_CLIENT_ID: '123-review.apps.googleusercontent.com', NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT: 'b'.repeat(64) } : {}),
                ...(privateLogin ? { NEXT_PUBLIC_V2_PRIVATE_LOGIN: 'true', NEXT_PUBLIC_V2_CRYPTO_RAIL: 'off',
                    NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT: '7'.repeat(64) } : {}),
            }),
        },
        // No Next server or identity provider runs in the local browser.
        plugins: [{ name: 'local-approvals', setup(b) {
            b.onLoad({ filter: /next\/navigation\.js$/ }, () => ({ contents: `
                export const usePathname = () => location.pathname;
                export function notFound() { throw new Error('Unexpected 404'); }` }));
            b.onLoad({ filter: /\.jpg$/ }, () => ({ contents: 'export default { src: "/artist.jpg", width: 640, height: 360 }' }));
            b.onLoad({ filter: /near-auth\/ckd-sign-in\.ts$/ }, () => ({ contents: `
                export async function signInWithCkd({popup, gateAccountId, prompt}) {
                    popup.close();
                    document.documentElement.dataset.loginPrompt = prompt ?? '';
                    return {accountId: location.search === '?new' ? 'a'.repeat(64) : 'viewer.testnet', publicKey: 'ed25519:11111111111111111111111111111112',
                        ckdKey: new Uint8Array(32), gateAccountId, deviceSession: crypto.randomUUID().replaceAll('-', '').repeat(2)};
                }` }));
            b.onLoad({ filter: /near-auth\/oidc\.ts$/ }, () => ({ contents: `
                export async function loginWithNonce(popup, { issuer, clientId, nonce, prompt, maxAge }) {
                    if (!['/studio', '/tickets', '/tickets/buy'].includes(location.pathname)) throw new Error('Unexpected login');
                    if (location.pathname.startsWith('/tickets') && (prompt !== 'login' || maxAge !== 0 || !nonce.startsWith('yt-private-v1-'))) throw new Error('Expected private login');
                    document.documentElement.dataset.loginPrompt = prompt ?? '';
                    popup.close();
                    const claims = { iss: issuer, aud: clientId, sub: 'artist', nonce, exp: Math.floor(Date.now()/1000) + 300 };
                    return 'eyJhbGciOiJSUzI1NiJ9.' + btoa(JSON.stringify(claims)).split('=')[0] + '.simulated';
                }
                export async function requestDelegateApproval(popup) { popup.close(); return 'local'; }` }));
        } }],
    });
    return bundle.outputFiles[0].text;
}

beforeAll(async () => {
    script = await buildScreens();
    css = await appStyles();
    browser = await launchBrowser();
}, 30_000);

beforeEach(async () => {
    balance = '5000000';
    price = '5000000';
    requests = [];
    errors = [];
    confirmPurchase = false;
    ownsTicket = false;
    await newViewerPage();
});

async function newViewerPage(profile?: string) {
    const ticket = { ticket_id: key.ticketId, ticket_public_key: key.publicKey, publication_id: 'lp-saved',
        gross_usdc_micro: '5000000', creator_id: 'artist.testnet', status: 'purchased', rail: 'crypto',
        device_epoch: 0, devices: [], purchased_at_ms: String(Date.now()) };
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 780 }, serviceWorkers: 'block', ...(profile ? devices[profile] : {}) });
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error));
    await page.context().route('**/*', async route => {
        const request = route.request();
        const { origin: host, pathname } = new URL(request.url());
        if (host !== origin) return route.abort();
        if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
            body: '<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div>' });
        if (pathname === '/api/near-rpc') {
            const { params } = request.postDataJSON();
            if (params.request_type === 'view_access_key') return route.fulfill({ json: { result: {
                nonce: 7, block_height: 1000, permission: 'FullAccess',
            } } });
            const publication = { ...STREAM_PROFILE, publication_id: 'lp-saved', creator_id: 'artist.testnet', title: 'Encore',
                playback_id: 'screening', published_at_ms: 1791360000000, generation: 1, price_usdc: price, availability: 'ACTIVE' };
            if (['get_ticket', 'get_tickets'].includes(params.method_name)) return ticketReply(route, ownsTicket ? [ticket] : []);
            const views: Record<string, unknown> = {
                get_publication: publication, get_publications_count: 1, get_publications: [publication],
                ft_balance_of: balance, storage_balance_of: { total: '1250000000000000000000', available: '0' },
                get_media_job: { ...STREAM_PROFILE, job_id: 'lp-saved', creator_id: 'viewer.testnet', title: 'Encore',
                    price_usdc: '5000000', expected_source_bytes: '5', status: 'Authorized', upload_key_expires_at_ms: '1' },
            };
            if (!(params.method_name in views)) return route.abort();
            return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(views[params.method_name]))] } } });
        }
        if (pathname === '/v1/funnel') return route.fulfill({ status: 204 });
        if (pathname === '/v1/devices/session') return route.fulfill({ json: { active: true } });
        if (request.method() !== 'POST') return route.abort();
        requests.push(pathname);
        if (pathname === '/v1/vat-attestations') {
            return route.fulfill({ json: {
                gross_usdc_micro: '5000000', vat_usdc_micro: '833334', expires_at_ms: String(Date.now() + 60000),
                key_version: '1', signature: 'fixture',
            } });
        }
        if (pathname === '/v1/purchases' && confirmPurchase) {
            const { amount, msg } = request.postDataJSON().args;
            const { publication_id, ticket_public_key } = JSON.parse(msg);
            ownsTicket = amount === ticket.gross_usdc_micro && publication_id === ticket.publication_id && ticket_public_key === key.publicKey;
            return route.fulfill({ json: { state: 'submitted' } });
        }
        if (pathname === '/v1/card-orders') return route.fulfill({ status: 403, json: { error: 'buyer_country_unknown' } });
        if (pathname === '/v1/upload-keys') return route.fulfill({ status: 409, json: { error: 'approval_rejected' } });
        if (pathname === '/v1/refund-requests/status') return route.fulfill({ json: requests.includes('/v1/refund-requests')
            ? { status: 'pending', request_id: 'a'.repeat(32), answer_by_ms: String(Date.now() + 60000) } : { status: 'none' } });
        // Drop purchase and refund responses after submission.
        return route.abort();
    });
}

afterEach(async () => {
    await page?.close();
    expect(errors).toEqual([]);
});
afterAll(async () => { await browser?.close(); });

async function open(path: string, source = script) {
    await page.goto(origin + path);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: source });
}

const button = (name: RegExp) => page.getByRole('button', { name });

it('resumes a rate-limited library scan at the same window without showing an empty library', async () => {
    await page.clock.install();
    const reads: string[][] = [];
    await page.route('**/api/near-rpc', route => {
        const { params } = route.request().postDataJSON();
        if (params.method_name !== 'get_tickets') return route.fallback();
        reads.push(JSON.parse(atob(params.args_base64)).ticket_ids);
        if (reads.length === 1) return route.fulfill({ status: 429, headers: { 'Retry-After': '60' } });
        return route.fallback();
    });
    await open('/tickets');
    await button(/Sign in with Google/).click();
    await check(page.getByRole('status')).toContainText('one minute');
    await check(page.getByText(/no tickets yet/)).toHaveCount(0);
    await page.clock.fastForward(58_000);
    expect(reads).toHaveLength(1);
    await page.clock.fastForward(2_100);
    await check(page.getByText(/no tickets yet/)).toBeVisible();
    expect(reads).toHaveLength(2);
    expect(reads[1]).toEqual(reads[0]);
    expect(new Set(reads[0]).size).toBe(20);
}, 15000);

it('rechecks a transiently unavailable ticket before purchase without sending a duplicate order', async () => {
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    await page.getByRole('checkbox').check();
    const reads: string[] = [];
    await page.route('**/api/near-rpc', route => {
        const { params } = route.request().postDataJSON();
        if (params.method_name !== 'get_tickets') return route.fallback();
        reads.push(params.args_base64);
        if (reads.length === 1) {
            ownsTicket = true;
            return route.fulfill({ status: 502 });
        }
        return route.fallback();
    });
    await button(/Buy for 5 USDC/).click();
    await check(page.getByText('Watch from My tickets')).toBeVisible();
    expect(reads[1]).toBe(reads[0]);
    expect(requests).toEqual([]);
});

it('recovers an existing ticket from an older Market without interpreting the missing method as a miss', async () => {
    ownsTicket = true;
    let batches = 0;
    await page.route('**/api/near-rpc', route => {
        if (route.request().postDataJSON().params.method_name !== 'get_tickets') return route.fallback();
        batches++;
        return route.fulfill({ json: { error: { cause: { name: 'CONTRACT_EXECUTION_ERROR',
            info: { vm_error: 'wasm execution failed with error: MethodResolveError(MethodNotFound)' } } } } });
    });
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    await check(page.getByText('Watch from My tickets')).toBeVisible();
    expect(batches).toBe(1);
    expect(requests).toEqual([]);
});

it('blocks checkout when the pre-payment window is truncated', async () => {
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    await page.getByText('Card', { exact: true }).click();
    await page.getByRole('checkbox').check();
    await page.route('**/api/near-rpc', route => {
        if (route.request().postDataJSON().params.method_name !== 'get_tickets') return route.fallback();
        return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(Array(19).fill(null)))] } } });
    });
    await button(/Continue to card payment/).click();
    await check(page.getByRole('alert')).toBeVisible();
    expect(requests).toEqual([]);
});

it('stops a paused ownership scan when the viewer signs out', async () => {
    await page.clock.install();
    let reads = 0;
    await page.route('**/api/near-rpc', route => {
        if (route.request().postDataJSON().params.method_name !== 'get_tickets') return route.fallback();
        reads++;
        return route.fulfill({ status: 429 });
    });
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    await check(page.getByRole('status')).toContainText('one minute');
    await button(/Sign out/).click();
    await page.clock.fastForward(61_000);
    await check(button(/Sign in with Google/)).toBeVisible();
    expect(reads).toBe(1);
    expect(requests).toEqual([]);
});

it.each(['USDC', 'Card'])('requires another click after a rate limit during the %s pre-payment check', async rail => {
    await page.clock.install();
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    await page.getByText(rail, { exact: true }).click();
    await page.getByRole('checkbox').check();
    let reads = 0;
    await page.route('**/api/near-rpc', route => {
        if (route.request().postDataJSON().params.method_name === 'get_tickets' && ++reads === 1) {
            return route.fulfill({ status: 429 });
        }
        return route.fallback();
    });
    const pay = button(rail === 'Card' ? /Continue to card payment/ : /Buy for 5 USDC/);
    const popup = rail === 'USDC' ? page.waitForEvent('popup') : null;
    await pay.click();
    await check(page.getByText(/resume in one minute/)).toBeVisible();
    if (popup) await check.poll(async () => (await popup).isClosed()).toBe(true);
    await page.clock.fastForward(61_000);
    await check(page.getByRole('alert')).toContainText('No payment was started');
    expect(requests).toEqual([]);
    expect(reads).toBe(2);
    ownsTicket = true;
    await pay.click();
    await check(page.getByText('Watch from My tickets')).toBeVisible();
    expect(requests).toEqual([]);
}, 15000);

it('lets a keyboard user sign in and reach their confirmed ticket from mobile checkout', async () => {
    confirmPurchase = true;
    await open('/tickets/buy');
    const signIn = button(/Sign in with Google/);
    await check(signIn).toBeVisible();
    expect((await signIn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await signIn.press('Enter');
    const consent = page.getByRole('checkbox');
    await consent.press('Space');
    const buy = button(/Buy for 5 USDC/);
    await check(buy).toBeEnabled();
    await page.getByRole('link', { name: 'Refund policy' }).focus();
    await page.keyboard.press('Tab');
    await check(buy).toBeFocused();
    expect(await buy.evaluate(el => parseFloat(getComputedStyle(el).outlineWidth))).toBeGreaterThan(0);
    await page.keyboard.press('Enter');
    await check(page.getByRole('status')).toContainText('Your ticket is ready');
    await check(page.getByRole('link', { name: /Go to My tickets/ })).toHaveAttribute('href', '/tickets');
    expect(requests).toEqual(['/v1/vat-attestations', '/v1/purchases']);
});

it('refreshes a low balance, requires consent and stops after a lost purchase response', async () => {
    balance = '1000000';
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    const buy = button(/Buy for 5 USDC/);
    const consent = page.getByRole('checkbox');
    await check(consent).not.toBeChecked();
    await check(buy).toBeDisabled();
    await check(button(/Refresh balance/)).toBeVisible();
    balance = '5000000';
    await button(/Refresh balance/).click();
    await check(page.getByText(/After payment/)).toBeVisible();
    await check(buy).toBeDisabled();
    expect(requests).toEqual([]);
    await consent.check();
    await buy.click();
    await check(page.getByText(/Do not pay again/)).toBeVisible();
    await check(buy).toHaveCount(0);
    expect(requests).toEqual(['/v1/vat-attestations', '/v1/purchases']);
});

it('requires fresh consent if the price changes while the viewer is away', async () => {
    balance = '9000000';
    await page.clock.install();
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    const consent = page.getByRole('checkbox');
    await consent.check();
    await check(button(/Buy for 5 USDC/)).toBeEnabled();
    price = '6000000';
    await page.clock.fastForward(61_000);
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await check(button(/Buy for 6 USDC/)).toBeDisabled();
    await check(consent).not.toBeChecked();
    expect(requests).toEqual([]);
});

it('does not open a card order with stale consent when the language changes during a read retry', async () => {
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    await page.getByText('Card', { exact: true }).click();
    await page.getByRole('checkbox').check();
    await page.route('**/api/near-rpc', route => route.fulfill({ status: 503 }), { times: 1 });
    const unavailable = page.waitForResponse(response => response.status() === 503);
    await button(/Continue to card payment/).click();
    await unavailable;
    await page.evaluate(() => {
        Object.defineProperty(navigator, 'languages', { value: ['tr-TR'] });
        window.dispatchEvent(new Event('languagechange'));
    });
    await check(page.getByRole('alert')).toContainText('Ödeme başlatılmadı');
    await check(page.getByRole('checkbox')).not.toBeChecked();
    expect(requests).toEqual([]);
});

it('resets consent on payment method and language changes before opening the card order', async () => {
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    const consent = page.getByRole('checkbox');
    await consent.check();
    await page.getByText('Card', { exact: true }).click();
    const card = button(/Continue to card payment/);
    await check(consent).not.toBeChecked();
    await check(card).toBeDisabled();
    await consent.check();
    // A consent given in English cannot be reused for a different version of the terms.
    await page.evaluate(() => {
        Object.defineProperty(navigator, 'languages', { value: ['tr-TR'] });
        window.dispatchEvent(new Event('languagechange'));
    });
    const pay = button(/Kartla ödemeye geç/);
    await check(consent).not.toBeChecked();
    await check(pay).toBeDisabled();
    await consent.check();
    expect(requests).toEqual([]);
    const [request] = await Promise.all([page.waitForRequest(origin + '/v1/card-orders'), pay.click()]);
    await check(page.getByRole('alert')).toContainText(/kart ödemesi/i);
    expect(request.postDataJSON()).toMatchObject({ publication_id: 'lp-saved', consent_version: INSTANT_ACCESS_CONSENT_VERSION_TR });
    expect(requests).toEqual(['/v1/card-orders']);
});

it('keeps the unused card key for a manual retry only after a confirmed pre-order failure', async () => {
    await page.clock.install();
    const keys: string[] = [];
    await page.route('**/v1/card-orders', route => {
        keys.push(route.request().postDataJSON().ticket_public_key);
        return route.fulfill({ status: 503, json: { error: keys.length === 2 ? 'provider_unavailable' : 'rpc_unavailable' } });
    });
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    await page.getByText('Card', { exact: true }).click();
    await page.getByRole('checkbox').check();
    const pay = button(/Continue to card payment/);
    await pay.click();
    await check(page.getByRole('alert')).toContainText('No order was created');
    await check(pay).toBeDisabled();
    await page.getByText('USDC', { exact: true }).click();
    await page.getByText('Card', { exact: true }).click();
    await page.getByRole('checkbox').check();
    await check(pay).toBeDisabled();
    await check(page.getByRole('alert')).toContainText('No order was created');
    await page.clock.fastForward(61000);
    await check(pay).toBeEnabled();
    expect(keys).toEqual([key.publicKey]);
    await pay.click();
    await check(page.getByRole('alert')).toContainText('card payment service');
    expect(keys).toEqual([key.publicKey, key.publicKey]);
    await page.evaluate(() => {
        Object.defineProperty(navigator, 'languages', { value: ['tr-TR'] });
        window.dispatchEvent(new Event('languagechange'));
    });
    await page.getByRole('checkbox').check();
    await button(/Kartla ödemeye geç/).click();
    await check(page.getByRole('alert')).toContainText('Sipariş oluşturulmadı');
    expect(keys).toHaveLength(3);
    expect(keys[2]).not.toBe(key.publicKey);
    expect(requests).toEqual([]);
}, 12000);

it('recovers the browser key when another tab wins the first IndexedDB insert', async () => {
    await open('/tickets?card');
    await check(button(/Sign in with Google/)).toBeVisible();
    const first = await page.evaluate(() => document.documentElement.dataset.device);
    // Simulate one stale read. The duplicate insert and recovery use the real IndexedDB store.
    await page.addInitScript(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
            if (this.name !== 'keys') return get.call(this, key);
            IDBObjectStore.prototype.get = get;
            return get.call(this, 'missing');
        };
    });
    await open('/tickets?card');
    await check(button(/Sign in with Google/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.dataset.device)).toBe(first);
});

it.each(['Pixel 7', 'iPhone 13'])('recovers after clearing browser storage on a simulated %s in Chromium', async profile => {
    const source = await buildScreens(true);
    await page.close();
    expect(devices[profile].isMobile).toBe(true);
    await newViewerPage(profile);
    // Mobile viewport, touch and user agent only. The provider UI and OS keychain are outside this test.
    const cdp = await page.context().newCDPSession(page);
    const ticket = { ticket_id: key.ticketId, ticket_public_key: key.publicKey, publication_id: 'lp-saved',
        creator_id: 'artist.testnet', gross_usdc_micro: '0', status: 'watched', rail: 'card',
        card: { currency: 'USD', gross_minor: '500' }, device_epoch: 0, purchased_at_ms: String(Date.now()),
        devices: [] as { session_public_key: string; authorized_at_ms: string; expires_at_ms: string }[] };
    const register = (session: string) => ticket.devices.push({ session_public_key: session,
        authorized_at_ms: String(Date.now()), expires_at_ms: String(Date.now() + 864000000) });
    let other = false;
    await page.route('**/v1/private-login', route => route.fulfill({ json: {
        ticket_key: (other ? '1' : '0').repeat(64), device_session: route.request().postDataJSON().device_key_hash,
    } }));
    await page.route('**/api/near-rpc', route => ticketReply(route, [ticket]));
    await open('/tickets?card', source);
    await check(button(/Sign in with Google/)).toBeVisible();
    const first = await page.evaluate(() => document.documentElement.dataset.device!);
    register(first);
    await button(/Sign in with Google/).tap();
    await check(button(/^Watch$/)).toBeVisible();
    await page.goto('about:blank');
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
    await open('/tickets?card', source);
    await check(button(/Sign in with Google/)).toBeVisible();
    const next = await page.evaluate(() => document.documentElement.dataset.device!);
    expect(next).not.toBe(first);
    other = true;
    await button(/Sign in with Google/).tap();
    await check(page.getByText('You have no tickets yet.')).toBeVisible();
    await check(button(/watch/i)).toHaveCount(0);
    await button(/Sign out/).tap();
    other = false;
    await button(/Sign in with Google/).tap();
    const link = button(/Link this device and watch/);
    await check(link).toBeVisible();
    expect(ticket.devices).toHaveLength(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.route('**/v1/devices', route => {
        const args = route.request().postDataJSON();
        if (args.ticket_id !== key.ticketId || args.session_public_key !== next || !args.device_session) return route.abort();
        register(next);
        return route.fulfill({ json: { state: 'submitted' } });
    });
    await link.tap();
    await check(button(/^Play$/)).toBeVisible();
    expect(ticket.devices).toHaveLength(2);
    expect(requests).toEqual([]);
}, 20000);

it('opens only a managed card order after consent without a public login, wallet or viewer portal', async () => {
    const source = await buildScreens(true);
    await page.route('**/v1/private-login', route => route.fulfill({ json: {
        ticket_key: '0'.repeat(64), device_session: route.request().postDataJSON().device_key_hash,
    } }));
    await open('/tickets/buy', source);
    await button(/Sign in with Google/).click();
    const pay = button(/Continue to card payment/);
    await check(pay).toBeDisabled();
    await check(page.getByText('USDC', { exact: true })).toHaveCount(0);
    await page.getByRole('checkbox').check();
    const [order] = await Promise.all([page.waitForRequest(origin + '/v1/card-orders'), pay.click()]);
    expect(order.postDataJSON().ticket_public_key).toBe(key.publicKey);
    await check(page.getByRole('alert')).toBeVisible();
    expect(requests).toEqual(['/v1/card-orders']);
});

it.each([false, true])('removes a second browser and requires re-entry before linking again (private login %s)', async privateLogin => {
    const source = privateLogin ? await buildScreens(true) : script;
    const privateLogins: string[] = [];
    let scannedOtherKeys = 0;
    const ticket = { ticket_id: key.ticketId, ticket_public_key: key.publicKey, publication_id: 'lp-saved',
        creator_id: 'artist.testnet',
        ...(privateLogin ? { gross_usdc_micro: '0', status: 'watched', rail: 'card', card: { currency: 'USD', gross_minor: '500' } }
            : { gross_usdc_micro: '5000000', status: 'watched_in_escrow', rail: 'crypto' }),
        device_epoch: 0, devices: [] as { session_public_key: string; authorized_at_ms: string; expires_at_ms: string }[],
        purchased_at_ms: String(Date.now()) };
    const link = (session: string) => ticket.devices.push({ session_public_key: session,
        authorized_at_ms: String(Date.now()), expires_at_ms: String(Date.now() + 864000000) });
    const signIn = async () => {
        page.on('request', request => {
            if (!request.url().endsWith('/api/near-rpc')) return;
            const { params } = request.postDataJSON();
            if (params.method_name === 'get_tickets'
                || (params.method_name === 'get_ticket' && JSON.parse(atob(params.args_base64)).ticket_id !== key.ticketId)) scannedOtherKeys++;
        });
        if (privateLogin) await page.route('**/v1/private-login', route => {
            const { device_key_hash: device, fingerprint, invite } = route.request().postDataJSON();
            if (!device || fingerprint !== '7'.repeat(64) || invite !== false) return route.abort();
            privateLogins.push(device);
            return route.fulfill({ json: { ticket_key: '0'.repeat(64), device_session: device } });
        });
        await page.route('**/api/near-rpc', route => ticketReply(route, [ticket]));
        await open('/tickets?card', source);
        await check(button(/Sign in with Google/)).toBeVisible();
        const session = await page.evaluate(() => document.documentElement.dataset.device!);
        if (!ticket.devices.length) link(session);
        await button(/Sign in with Google/).click();
        return session;
    };
    const first = await signIn();
    await check(button(/^Watch$/)).toBeVisible();
    const desktop = page;
    await newViewerPage();
    const second = await signIn();
    expect(second).not.toEqual(first);
    await check(button(/Link this device and watch/)).toBeVisible();
    expect(new Set(privateLogins).size).toBe(privateLogin ? 2 : 0);
    expect(requests).toEqual([]);
    await page.route('**/v1/devices', route => {
        const args = route.request().postDataJSON();
        if (args.ticket_id !== key.ticketId || args.session_public_key !== second || !args.device_session) return route.abort();
        link(second);
        return route.fulfill({ json: { state: 'submitted' } });
    });
    const previousReads = scannedOtherKeys;
    await button(/Link this device and watch/).click();
    await check(button(/^Play$/)).toBeVisible();
    expect(scannedOtherKeys).toBe(previousReads);
    expect(ticket.devices.map(d => d.session_public_key)).toEqual([first, second]);
    expect(requests).toEqual([]);
    let expired = false;
    await page.route('**/v1/devices/session', route => expired
        ? route.fulfill({ status: 401, json: { error: 'device_session_revoked' } }) : route.fallback());
    await desktop.route('**/v1/devices/revoke', route => {
        const args = route.request().postDataJSON();
        if (args.ticket_id !== key.ticketId || args.session_public_key !== second || !args.device_session) return route.abort();
        ticket.devices = ticket.devices.filter(d => d.session_public_key !== second);
        ticket.device_epoch++;
        expired = true;
        return route.fulfill({ json: { state: 'submitted' } });
    });
    await desktop.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await desktop.getByText('Linked devices', { exact: true }).click();
    await desktop.getByRole('button', { name: 'Remove ' + second.slice(-8) }).click();
    await desktop.getByRole('button', { name: 'Remove from all tickets' }).click();
    await check(desktop.getByText('Device removed.', { exact: true })).toBeVisible();
    await desktop.getByRole('button', { name: 'Watch', exact: true }).click();
    await check(desktop.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    await desktop.close();
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    await check(button(/Sign in with Google/)).toBeVisible();
    await check(page.getByRole('alert')).toContainText('Sign in again');
    await check(button(/Link this device and watch/)).toHaveCount(0);
    await check(button(/^Play$/)).toHaveCount(0);
    expect(ticket.devices).toHaveLength(1);
    expired = false;
    await button(/Sign in with Google/).click();
    await check(button(/Link this device and watch/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.dataset.loginPrompt)).toBe('login');
    await button(/Link this device and watch/).click();
    await check(button(/^Play$/)).toBeVisible();
    expect(ticket.devices).toHaveLength(2);
    await button(/Sign out/).click();
    await button(/Sign in with Google/).click();
    await check(button(/^Watch$/)).toBeVisible();
    await check(button(/^Play$/)).toHaveCount(0);
    expect(requests).toEqual([]);
    expect(privateLogins).toHaveLength(privateLogin ? 4 : 0);
}, 15000);

it('signs out a checkout tab after removal, not after a temporary status error', async () => {
    await page.clock.install();
    await open('/tickets/buy');
    await button(/Sign in with Google/).click();
    await check(button(/Sign out/)).toBeVisible();
    let reads = 0;
    await page.route('**/v1/devices/session', route => {
        const session = route.request().postDataJSON().device_session;
        if (!/^[a-f0-9]{64}$/.test(session)) return route.abort();
        return ++reads === 1 ? route.fulfill({ status: 503, json: { error: 'rpc_unavailable' } })
            : route.fulfill({ status: 401, json: { error: 'device_session_revoked' } });
    });
    const response = page.waitForResponse('**/v1/devices/session');
    await page.clock.fastForward(30_001);
    await response;
    await check(button(/Sign out/)).toBeVisible();
    await page.clock.fastForward(30_001);
    await check(button(/Sign in with Google/)).toBeVisible();
    expect(reads).toBe(2);
    expect(requests).toEqual([]);
});

it('signs out instead of linking when the session was removed before the next status check', async () => {
    ownsTicket = true;
    await open('/tickets?card');
    await button(/Sign in with Google/).click();
    await page.route('**/v1/devices', route => route.fulfill({ status: 401, json: { error: 'device_session_revoked' } }));
    await button(/Link this device and watch/).click();
    await check(button(/Sign in with Google/)).toBeVisible();
    await check(button(/Link this device and watch/)).toHaveCount(0);
    expect(requests).toEqual([]);
});

it.each([[360, false, false], [1280, false, false], [1280, true, false], [360, false, true], [1280, true, true]] as const)(
    'removes a device across tickets at %i px (interrupted: %s, self: %s)', async (width, interrupted, self) => {
    const tr = width === 360;
    await page.setViewportSize({ width, height: 780 });
    if (tr) await page.addInitScript(() => Object.defineProperty(navigator, 'languages', { value: ['tr-TR'] }));
    await open('/tickets?card');
    await check(button(/Google/)).toBeVisible();
    const current = await page.evaluate(() => document.documentElement.dataset.device!);
    const remote = ticketKey(deriveRootKey(new Uint8Array(32).fill(9)), 0).publicKey;
    const target = self ? current : remote;
    const linked = (session: string) => ({ session_public_key: session,
        authorized_at_ms: String(Date.now() - 1000), expires_at_ms: String(Date.now() + 864000000) });
    const tickets = [key, ticketKey(deriveRootKey(new Uint8Array(32)), 1)].map(owner => ({
        ticket_id: owner.ticketId, ticket_public_key: owner.publicKey, publication_id: 'lp-saved',
        gross_usdc_micro: '0', creator_id: 'artist.testnet', status: 'watched', rail: 'card',
        card: { currency: 'USD', gross_minor: '500' }, device_epoch: 0, purchased_at_ms: String(Date.now()),
        devices: [linked(current), linked(remote)],
    }));
    await page.route('**/api/near-rpc', route => ticketReply(route, tickets));
    const removed: string[] = [];
    await page.route('**/v1/devices/revoke', route => {
        const args = route.request().postDataJSON();
        const ticket = tickets.find(t => t.ticket_id === args.ticket_id);
        if (!ticket || args.session_public_key !== target || args.device_epoch !== '0' || !args.device_session) return route.abort();
        if (interrupted && ticket === tickets[1]) return route.fulfill({ status: 503, json: { error: 'rpc_unavailable' } });
        removed.push(ticket.ticket_id);
        ticket.devices = ticket.devices.filter(d => d.session_public_key !== target);
        ticket.device_epoch++;
        return route.fulfill({ json: { state: 'submitted' } });
    });
    await button(/Google/).click();
    await page.getByText(tr ? 'Bağlı cihazlar' : 'Linked devices', { exact: true }).click();
    const remove = button(new RegExp(target.slice(-8) + '$'));
    await remove.click();
    await check(page.getByRole('alertdialog')).toContainText(tr ? '2 bilet' : '2 tickets');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await button(tr ? /Vazgeç/ : /Cancel/).click();
    expect(removed).toEqual([]);
    await remove.click();
    await button(tr ? /Tüm biletlerden kaldır/ : /Remove from all tickets/).click();
    if (self) {
        await check(button(/Google/)).toBeVisible();
        await check(page.getByRole('alert')).toContainText(interrupted ? 'remaining tickets' : 'yeniden giriş');
        expect(removed).toEqual(interrupted ? [key.ticketId] : tickets.map(t => t.ticket_id));
        expect(tickets.every(t => t.devices.some(d => d.session_public_key === remote))).toBe(true);
        return;
    }
    if (interrupted) {
        await check(page.getByRole('alert')).toContainText('could not be confirmed');
        await check(page.getByText('Device removed.', { exact: true })).toHaveCount(0);
        await remove.click();
        await check(page.getByRole('alertdialog')).toContainText('1 ticket?');
        expect(removed).toEqual([key.ticketId]);
        return;
    }
    await check(page.getByText(tr ? 'Cihaz kaldırıldı.' : 'Device removed.', { exact: true })).toBeVisible();
    expect(removed).toEqual(tickets.map(t => t.ticket_id));
    await check(remove).toHaveCount(0);
    await check(button(tr ? /^İzle$/ : /^Watch$/)).toHaveCount(2);
    expect(requests).toEqual([]);
}, 15000);

async function openCardLibrary(crypto = false) {
    await open('/tickets?card');
    await check(button(/Sign in with Google/)).toBeVisible();
    const device = await page.evaluate(() => document.documentElement.dataset.device);
    const ticket = {
        ticket_id: key.ticketId, ticket_public_key: key.publicKey, publication_id: 'lp-saved',
        gross_usdc_micro: crypto ? '5000000' : '0', creator_id: 'artist.testnet', status: crypto ? 'watched_in_escrow' : 'watched', rail: crypto ? 'crypto' : 'card',
        card: crypto ? null : { currency: 'USD', gross_minor: '500' }, device_epoch: 0, purchased_at_ms: String(Date.now()),
        devices: [{ session_public_key: device, authorized_at_ms: '1', expires_at_ms: String(Date.now() + 864000000) }],
    };
    let otherReads = 0;
    await page.route('**/api/near-rpc', route => {
        const { params } = route.request().postDataJSON();
        if (params.method_name !== 'get_ticket' || JSON.parse(atob(params.args_base64)).ticket_id !== key.ticketId) {
            otherReads++;
        }
        return ticketReply(route, [ticket]);
    });
    await button(/Sign in with Google/).click();
    await check(button(/^Watch$/)).toBeVisible();
    const initial = otherReads;
    return {
        cancel() { ticket.status = crypto ? 'refunded' : 'voided'; ticket.devices = []; },
        unlink() { ticket.devices = []; ticket.device_epoch++; },
        async checkCancelled() {
            await check(page.getByText(crypto ? 'Ticket inactive' : 'Cancelled', { exact: true })).toBeVisible({ timeout: 7000 });
            await check(button(/^Watch$/)).toHaveCount(0);
            expect(otherReads).toBe(initial);
        },
    };
}

it('removes Watch when a card refund finalizes without scanning the library again', async () => {
    const library = await openCardLibrary();
    library.cancel();
    await library.checkCancelled();
    expect(requests).toEqual([]);
}, 12000);

it('clears a stale warning when the device is removed after a delayed confirmation', async () => {
    await page.clock.install();
    await open('/tickets?card');
    await check(button(/Google/)).toBeVisible();
    const other = ticketKey(deriveRootKey(new Uint8Array(32).fill(17)), 0).publicKey;
    const current = await page.evaluate(() => document.documentElement.dataset.device!);
    const ticket = { ticket_id: key.ticketId, ticket_public_key: key.publicKey, publication_id: 'lp-saved',
        creator_id: 'artist.testnet', gross_usdc_micro: '0', rail: 'card', status: 'watched', purchased_at_ms: '1',
        device_epoch: 0, devices: [current, other].map(session_public_key => ({
            session_public_key, authorized_at_ms: '1', expires_at_ms: String(Date.now() + 864000000) })) };
    await page.route('**/api/near-rpc', route => ticketReply(route, [ticket]));
    let submissions = 0;
    await page.route('**/v1/devices/revoke', route => {
        submissions++;
        return route.fulfill({ status: 503, json: { error: 'rpc_unavailable' } });
    });
    await button(/Google/).click();
    await page.getByText('Linked devices', { exact: true }).click();
    const remove = button(new RegExp(other.slice(-8) + '$'));
    await remove.click();
    await button(/Remove from all tickets/).click();
    await check(page.getByRole('alert')).toContainText('could not be confirmed');
    ticket.device_epoch++;
    ticket.devices.pop();
    await page.clock.fastForward(4500);
    await check(remove).toHaveCount(0);
    await check(page.getByRole('alert')).toHaveCount(0);
    await check(button(/^Watch$/)).toBeVisible();
    ticket.devices.push({ ...ticket.devices[0], session_public_key: other, authorized_at_ms: String(Date.now()) });
    await page.clock.fastForward(4500);
    await check(remove).toBeVisible();
    await check(page.getByRole('alert')).toHaveCount(0);
    expect(submissions).toBe(1);
}, 15000);

it('keeps an idle open player within the shared two-browser read budget', async () => {
    await page.clock.install();
    await openCardLibrary();
    await button(/^Watch$/).click();
    await check(button(/^Play$/)).toBeVisible();
    let reads = 0;
    await page.route('**/api/near-rpc', route => {
        if (['get_ticket', 'get_tickets'].includes(route.request().postDataJSON().params.method_name)) reads++;
        return route.fallback();
    });
    for (let i = 0; i < 15; i++) {
        await page.clock.fastForward(4_000);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(true))));
    }
    // A player refresh must not repeat the full recovery scan.
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(7);
    expect(requests).toEqual([]);
}, 15000);

it('backs off on read limits without reporting a false cancellation', async () => {
    await page.clock.install();
    const library = await openCardLibrary();
    let reads = 0;
    await page.route('**/api/near-rpc', route => ++reads === 1 ? route.fulfill({ status: 429 }) : route.fallback());
    const limited = page.waitForResponse(response => response.status() === 429);
    await page.clock.fastForward(4100);
    await limited;
    await check(button(/^Watch$/)).toBeVisible();
    await page.clock.fastForward(4100);
    expect(reads).toBe(1);
    library.cancel();
    await page.clock.fastForward(12000);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(reads).toBe(1);
    await page.clock.fastForward(45_000);
    await library.checkCancelled();
    expect(reads).toBe(2);
}, 12000);

it('never loads media when a startup authorization retry finds access revoked', async () => {
    await openCardLibrary();
    let checks = 0;
    let media = 0;
    await page.route('**/v3/playback-tokens', route => route.fulfill(++checks === 1
        ? { status: 503, json: { error: 'playback_authorization_unavailable' } }
        : { status: 403, json: { error: 'playback_denied' } }));
    await page.route('https://customer-fixture1.cloudflarestream.com/**', route => {
        media++;
        return route.abort();
    });
    await button(/^Watch$/).click();
    await button(/^Play$/).click();
    await check(page.getByRole('alert')).toContainText('This device may no longer be linked');
    expect(checks).toBe(2);
    expect(media).toBe(0);
    expect(requests).toEqual([]);
}, 12000);

it.each(['voided', 'refunded', 'unlinked'])('stops a playing video and clears its source when %s', async reason => {
    const library = await openCardLibrary(reason === 'refunded');
    const host = 'https://customer-fixture1.cloudflarestream.com';
    await page.route('**/v3/playback-tokens', route => route.fulfill({ json: {
        schema: 'youtick.livepeer-playback-token.v3', provider: 'cloudflare-stream', playback_id: 'screening',
        token: 'eyJabc.bbb.ccc', expires_at_ms: String(Date.now() + 180000),
        hls_url: host + '/eyJabc.bbb.ccc/manifest/video.m3u8',
    } }));
    if (reason === 'unlinked') {
        // Reproduce the Android authorization failure before any manifest request.
        await page.route('**/v3/playback-tokens', route => route.fulfill({
            status: 503, json: { error: 'playback_authorization_unavailable' },
        }), { times: 1 });
    }
    await page.route(host + '/**', async route => {
        const file = new URL(route.request().url()).pathname.split('/').at(-1)!;
        if (!['video.m3u8', 'init.mp4', 'part0.mp4'].includes(file)) return route.abort();
        const body = await readFile('__tests__/fixtures/player/' + file);
        const playlist = file === 'video.m3u8';
        return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' },
            contentType: playlist ? 'application/vnd.apple.mpegurl' : 'video/mp4',
            body: playlist ? body.toString().replace(/(init|part0)\.mp4/g, '../../0123456789abcdef0123456789abcdef/video/720/$1.mp4?p=test&s=test') : body });
    });
    await button(/^Watch$/).click();
    await button(/^Play$/).click();
    const video = await page.waitForFunction(() => {
        const player = document.querySelector('video');
        return player && !player.paused && player.currentTime > 0 ? player : null;
    });
    if (reason === 'unlinked') {
        library.unlink();
        await check(button(/Sign in with Google/)).toBeVisible({ timeout: 7000 });
        await check(button(/Link this device and watch/)).toHaveCount(0);
        expect(requests).not.toContain('/v1/devices');
    } else {
        library.cancel();
        await library.checkCancelled();
    }
    await check(page.locator('video')).toHaveCount(0);
    await check.poll(() => video.evaluate(player => player?.paused && !player.hasAttribute('src'))).toBe(true);
}, 15000);

it('checks for a refund receipt after a lost response without resubmitting', async () => {
    ownsTicket = true;
    await open('/tickets');
    await button(/Sign in with Google/).click();
    await button(/Refunds and request status/).click();
    const send = button(/Send refund request/);
    const reason = page.getByRole('textbox', { name: /Reason for request/ });
    await reason.fill('Short');
    expect(await reason.evaluate(field => parseFloat(getComputedStyle(field).fontSize))).toBeGreaterThanOrEqual(16);
    await check(send).toBeDisabled();
    await reason.fill('The film stops after ten minutes.');
    await send.click();
    await check(page.getByText('Request received', { exact: true })).toBeVisible();
    await check(send).toHaveCount(0);
    expect(requests).toEqual(['/v1/refund-requests/status', '/v1/refund-requests', '/v1/refund-requests/status']);
});

it.each([[360, 'tr'], [360, 'en'], [1280, 'tr'], [1280, 'en']] as const)(
    'separates Studio earnings, balance, withdrawals and cards at %i px in %s', async (width, language) => {
        const tr = language === 'tr';
        const creator = 'a'.repeat(64);
        await page.setViewportSize({ width, height: 850 });
        await page.addInitScript(lang => Object.defineProperty(navigator, 'languages', { value: [lang] }), language);
        await page.route('**/v1/screening?*', route => route.fulfill({ json: {
            name: 'Deniz', bio: '', synopsis: '', cover: false, trailer: null, revision: 1,
        } }));
        const refresh = Promise.withResolvers<void>();
        let firstBalance = true;
        await page.route('**/api/near-rpc', async route => {
            const method = route.request().postDataJSON().params.method_name;
            if (!['get_publications', 'get_creator_balance'].includes(method)) return route.fallback();
            if (method === 'get_creator_balance' && !firstBalance) await refresh.promise;
            const result = method === 'get_creator_balance' ? (firstBalance ? '11000000' : '7250000') : [{ ...STREAM_PROFILE, publication_id: 'lp-saved',
                creator_id: creator, title: 'Encore', generation: 1, price_usdc: '6000000', availability: 'ACTIVE',
                playback_id: 'screening', published_at_ms: 1791360000000 }];
            if (method === 'get_creator_balance') firstBalance = false;
            return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(result))] } } });
        });
        let valid = true;
        const cardEarnings = [{ currency: 'USD', gross: 1800, refunded: 600, vat: 200, fee: 64, commission: 50, share: 886 }];
        await page.route('**/v2/creator-report', route => route.fulfill({ json: {
            market: 'market.testnet', creator: valid ? creator : 'other', asOfMs: Date.now(), withdrawn: '7000000',
            cardBalances: [{ currency: 'USD', pending: 443, payable: 243, paid: 200, offset: 0, review: false }],
            items: [{ publication: 'lp-saved', generation: 1, tickets: 9, starts: 4, reversed: 2, cards: 3, cardVoids: 1, cardEarnings,
                gross: '36000000', refunded: '6000000', excluded: '0', vat: '5000000', commission: '1250000',
                pending: '9500000', settled: '14250000' }],
        } }));
        await open('/studio?new');
        await button(/Google/).click();
        await button(tr ? /Sanatçı paneli/ : /Artist dashboard/).click();
        await check(page.getByText('11 USDC', { exact: true })).toBeVisible();
        await button(tr ? /Raporu aç/ : /Open report/).click();
        const report = page.locator('section').filter({ has: button(tr ? /Raporu yenile/ : /Refresh report/) });
        await check(report).toContainText(tr ? 'İşlem masrafı' : 'Processing fee');
        const balances = report.getByRole('table', { name: tr ? 'Hakedişler' : 'Creator balances' });
        await check(balances.getByRole('columnheader', { name: tr ? 'Ödenebilir' : 'Payable' })).toBeVisible();
        await check(balances.getByRole('row').filter({ hasText: /USD$/ })).toContainText(
            tr ? '4,43 USD2,43 USD2,00 USD' : '4.43 USD2.43 USD2.00 USD');
        for (const amount of ['18.00', '−6.00', '−2.00', '−0.64', '−0.50', '8.86']) {
            await check(report.getByText((tr ? amount.replace('.', ',') : amount) + ' USD', { exact: true })).toBeVisible();
        }
        await check(report).toContainText(tr ? '3 bilet · 1 iptal' : '3 tickets · 1 void');
        expect(await report.getByText('11 USDC', { exact: true }).count()).toBe(0);
        refresh.resolve();
        for (const amount of ['36', '−6', '−5', '−1.25', '23.75', '9.5', '14.25', '7.25', '7']) {
            await check(report.getByText((tr ? amount.replace('.', ',') : amount) + ' USDC', { exact: true })).toBeVisible();
        }
        const work = page.getByRole('article', { name: 'Encore' });
        await work.locator('summary').focus();
        await page.keyboard.press('Enter');
        await check(work.getByText(tr ? '−1,25 USDC' : '−1.25 USDC')).toBeVisible();
        await check(work.getByText(tr ? '8,86 USD' : '8.86 USD')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        valid = false;
        await button(tr ? /Raporu yenile/ : /Refresh report/).click();
        await check(page.getByRole('alert')).toContainText(tr ? 'Rapor alınamadı' : 'report is unavailable');
        await check(page.getByText('36 USDC', { exact: true })).toHaveCount(0);
        await check(page.getByText(tr ? '8,86 USD' : '8.86 USD')).toHaveCount(0);
        await check(balances).toHaveCount(0);
    });

it.each([[360, 'tr'], [1280, 'tr'], [360, 'en'], [1280, 'en']] as const)(
    'requires approval and a separate verified receipt on the payout screen at %i px in %s', async (width, lang) => {
        const tr = lang === 'tr';
        await page.setViewportSize({ width, height: 870 });
        await page.addInitScript(locale => Object.defineProperty(navigator, 'languages', { value: [locale] }), lang);
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('WebAuthn.enable');
        await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
            protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
        } });
        await page.route('https://accounts.google.com/gsi/client', route => route.fulfill({
            contentType: 'text/javascript', body: `
                let options;
                window.google = { accounts: { id: {
                    initialize(input) { options = input },
                    renderButton(node) {
                        const {nonce, client_id, callback, auto_select} = options;
                        if (auto_select || client_id !== '123-review.apps.googleusercontent.com') throw new Error('Invalid prompt');
                        const button = document.createElement('button');
                        button.innerText = 'Google';
                        button.onclick = () => {
                            const token = {iss:'https://accounts.google.com',aud:client_id,nonce,exp:Math.floor(Date.now()/1000)+60};
                            callback({credential:'eyJhbGciOiJSUzI1NiJ9.'+btoa(JSON.stringify(token)).split('=')[0]+'.fixture'});
                        };
                        node.append(button);
                    }
                }}};
            `,
        }));
        const creator = 'a83b61f0'.repeat(8);
        const paid = { creator, currency: 'USD', amount_minor: 7500, approved_at_ms: Date.now() - 3900000,
            approval_id: 'f'.repeat(32), paid_at_ms: Date.now() - 3600000, receipt_ref: 'TEST-0001', cancelled_at_ms: null };
        const history = [paid];
        const account = { creator, currency: 'USD', pending: 2560, payable: 14850, paid: 7500, offset: 0, review: false };
        let approval: { approval_id: string; approved_at_ms: number; amount_minor: number } | undefined;
        const kinds: string[] = [];
        const request = { request_id: 'b'.repeat(32), beneficiary_ref: '7'.repeat(32), amount_minor: 10025, requested_at_ms: Date.now() - 20000 };
        const stale = { ...request, request_id: '9'.repeat(32), amount_minor: 100 };
        let pending = true, rejected = false, counter = 0;
        const scopes = new Map<string, string>();
        await page.route('**/v1/payout-review', route => {
            const { step, action, after, historyPage, challenge, verifier, id_token, credential, ...extra } = route.request().postDataJSON();
            const scope = JSON.stringify({ action, after, historyPage });
            if (step === 'challenge' && !challenge && !verifier && !id_token && !credential) {
                const challenge = Buffer.alloc(32, ++counter).toString('base64url');
                scopes.set(challenge, scope);
                return route.fulfill({ json: { market: 'market.testnet', challenge, verifier: 'r'.repeat(43) } });
            }
            if (step !== 'verify' || scopes.get(challenge) !== scope || verifier !== 'r'.repeat(43)
                || Object.keys(extra).length || !id_token || !credential?.response?.signature) return route.abort();
            scopes.delete(challenge);
            const token = JSON.parse(Buffer.from(id_token.split('.')[1], 'base64url').toString());
            const client = JSON.parse(Buffer.from(credential.response.clientDataJSON, 'base64url').toString());
            const auth = Buffer.from(credential.response.authenticatorData, 'base64url');
            if (token.nonce !== challenge || client.challenge !== challenge || client.origin !== origin || client.type !== 'webauthn.get'
                || !(auth[32] & 4) || Object.keys(credential.clientExtensionResults).length) return route.abort();
            kinds.push(action.kind);
            if (action.kind === 'approve') {
                expect(action).toEqual({ kind: 'approve', creator, currency: 'USD', amount_minor: request.amount_minor,
                    approval_id: request.request_id, beneficiary_ref: request.beneficiary_ref, confirmed: true });
                approval = { approval_id: action.approval_id, approved_at_ms: Date.now() - 10000, amount_minor: action.amount_minor };
            } else if (action.kind === 'record') {
                expect(action).toMatchObject({ creator, currency: 'USD', amount_minor: 10025, confirmed: true,
                    receipt_ref: 'TEST-0002', approval_id: approval?.approval_id });
                history.unshift({ ...paid, ...approval!, paid_at_ms: action.paid_at_ms, receipt_ref: action.receipt_ref });
                account.paid += action.amount_minor;
                account.payable -= action.amount_minor;
                approval = undefined;
                pending = false;
                // The receipt was booked before the connection dropped.
                return route.abort();
            } else if (action.kind === 'decline') {
                expect(action).toEqual({ kind: 'decline', request_id: stale.request_id, not_sent: true });
                rejected = true;
            } else if (action.kind === 'cancel') {
                expect(action.not_sent).toBe(true);
                return route.abort();
            }
            return route.fulfill({ json: { accounts: [{ ...account, approval, request: pending ? request : undefined, beneficiary_current: pending },
                { ...account, creator: 'df462018'.repeat(8), currency: 'EUR', pending: 1260, payable: 8900,
                    approval: { approval_id: 'e'.repeat(32), approved_at_ms: paid.approved_at_ms, amount_minor: 8900 } },
                { ...account, creator: 'ac33771e'.repeat(8), currency: 'TRY', request: rejected ? undefined : stale, beneficiary_current: false },
                { ...account, creator: 'db9e1208'.repeat(8), currency: 'GBP', pending: 3320, payable: 0, offset: 840, review: true }],
                history, unavailable: ['artist.testnet'], next: null, moreHistory: false, outcome: action.kind === 'list' ? undefined : 'applied' } });
        });
        await open('/admin/payouts', await buildScreens(false, true));
        await page.evaluate(async () => {
            await navigator.credentials.create({ publicKey: {
                rp: { name: 'Review' }, user: { name: 'fixture', displayName: 'Fixture', id: new Uint8Array(32) },
                challenge: new Uint8Array(32), pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
                authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
            } });
        });
        const verify = async () => {
            const before = kinds.length;
            await button(/^Google$/).click();
            const passkey = button(tr ? /Geçiş anahtarıyla doğrula/ : /Verify with passkey/);
            await check(passkey).toBeVisible();
            expect(kinds).toHaveLength(before);
            await passkey.click();
        };
        await check(page.getByText('TEST-0001')).toHaveCount(0);
        await button(tr ? /Yetkili girişi/ : /Verify access/).click();
        await verify();
        await check(page.getByText('TEST-0001', { exact: true })).toBeVisible();
        await check(page.getByText('artist.testnet', { exact: true })).toBeVisible();
        await check(page.getByText(tr ? /Bakiye doğrulanamadı/ : /Balance unavailable/)).toBeVisible();
        await button(tr ? /Kilitle/ : /^Lock$/).click();
        await check(page.getByText('TEST-0001', { exact: true })).toHaveCount(0);
        await button(tr ? /Yetkili girişi/ : /Verify access/).click();
        await verify();
        const first = page.getByRole('article').first();
        await check(page.getByRole('article').last().getByRole('button', { name: tr ? /Ödemeyi incele/ : /Review payment/ })).toBeDisabled();
        const suspended = page.getByRole('article').nth(2);
        await check(suspended.getByRole('button', { name: tr ? /Ödemeyi incele/ : /Review payment/ })).toBeDisabled();
        await suspended.getByRole('button', { name: tr ? /Talebi reddet/ : /Decline request/ }).click();
        await page.getByRole('checkbox').check();
        await button(tr ? /Reddi doğrula/ : /Confirm decline/).click();
        await verify();
        await check(suspended).toContainText(tr ? 'Talep yok' : 'No request');
        await first.getByRole('button', { name: tr ? /Ödemeyi incele/ : /Review payment/ }).click();
        await check(first.getByText(creator, { exact: true })).toBeVisible();
        await check(first.getByText(request.beneficiary_ref, { exact: true })).toBeVisible();
        await check(first).toContainText(tr ? '100,25 USD' : '100.25 USD');
        await check(first.locator('input:not([type=checkbox])')).toHaveCount(0);
        const approve = button(tr ? /Tutarı onayla/ : /Approve amount/);
        await check(approve).toBeDisabled();
        await page.getByRole('checkbox').check();
        await approve.click();
        await verify();
        await first.getByRole('button', { name: tr ? /Dekont ekle/ : /Add receipt/ }).click();
        await page.locator('#payout-reference').fill('TEST-0002');
        await page.locator('#payout-time').fill('2099-01-01T10:10:10');
        await page.getByRole('checkbox').check();
        const save = button(tr ? /Dekontu kaydet/ : /Save receipt/);
        await check(save).toBeDisabled();
        await page.locator('#payout-time').fill(await page.evaluate(() =>
            new Date(Date.now() - new Date().getTimezoneOffset() * 60000 - 2000).toISOString().slice(0, 19)));
        await check(save).toBeDisabled();
        await page.getByRole('checkbox').check();
        await save.click();
        await verify();
        await check(page.getByRole('alert')).toContainText(tr ? 'Sonuç doğrulanamadı' : 'Outcome unconfirmed');
        await button(tr ? /Yetkili girişi/ : /Verify access/).click();
        await verify();
        await check(page.getByText('TEST-0002', { exact: true })).toBeVisible();
        await check(first).toContainText(tr ? '48,25 USD' : '48.25 USD');
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('TEST-0002');
        await button(tr ? /Onayı iptal et/ : /Cancel approval/).click();
        await page.getByRole('checkbox').check();
        await button(tr ? /İptali doğrula/ : /Confirm cancellation/).click();
        await verify();
        await check(page.getByRole('alert')).toContainText(tr ? 'Sonuç doğrulanamadı' : 'Outcome unconfirmed');
        await check(page.getByText('TEST-0002', { exact: true })).toHaveCount(0);
        expect(kinds).toEqual(['list', 'list', 'decline', 'approve', 'record', 'list', 'cancel']);
        expect(scopes.size).toBe(0);
        expect(requests).toEqual([]);
    }, 25000);

it.each([360, 1280])('pays for an upload by card at zero balance, then activates only the paid job at %i px', async width => {
    balance = '0';
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript(() => {
        window.cleeng = { setAuthTokens: () => undefined };
        if (window.innerWidth > 600) Object.defineProperty(navigator, 'languages', { value: ['tr-TR'] });
    });
    const tr = width > 600;
    let order: Record<string, string> | undefined;
    let issued = false;
    await page.route('**/__health', route => route.fulfill({ json: { streamConfigured: true, newUploadReady: true } }));
    await page.route('**/v1/upload-preflight', route => route.fulfill({ json: { available: true } }));
    await page.route('**/v1/card-uploads**', route => {
        if (route.request().method() === 'POST') {
            requests.push('/v1/card-uploads');
            order = { ...route.request().postDataJSON(), gross_minor: '500', currency: 'USD', payment_reference_hmac: 'b'.repeat(64) };
        }
        return route.fulfill({ json: { ...order, status: issued ? 'issued' : 'awaiting_payment', checkout: { provider: 'cleeng',
            environment: 'sandbox', publisher_id: '123', offer_id: 'S123456_US', jwt: 'fixture', refresh_token: 'fixture' } } });
    });
    await page.route('**/api/near-rpc', route => {
        if (route.request().postDataJSON().params.method_name !== 'get_media_job') return route.fallback();
        const job = issued ? { ...STREAM_PROFILE, ...order, status: 'Authorized', fee_asset: 'CARD_USD', fee_amount: '500',
            fee_quote_hash: 'b'.repeat(64), upload_public_key: '', upload_key_expires_at_ms: '0' } : null;
        return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(job))] } } });
    });
    await open('/studio?new');
    await button(/Google/).click();
    await page.locator('input[type=file]').setInputFiles({ name: 'film.mp4', mimeType: 'video/mp4', buffer: Buffer.from('movie') });
    await page.locator('#studio-title').fill('İstanbul');
    await button(tr ? /Kartla öde/ : /Pay by card/).click();
    await check(page.locator('[data-cleeng-widget]')).toHaveCount(1);
    expect(order).toMatchObject({ expected_source_bytes: '5', title: 'İstanbul', creator_id: 'a'.repeat(64) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('fixture');
    if (tr) {
        await page.evaluate(() => sessionStorage.clear());
        await open('/studio?new');
        await button(/Google/).click();
        await page.locator('input[type=file]').setInputFiles({ name: 'film.mp4', mimeType: 'video/mp4', buffer: Buffer.from('movie') });
        await check(button(/Ödeme formunu yenile/)).toBeVisible();
        await check(page.locator('[data-cleeng-widget]')).toHaveCount(0);
    }
    issued = true;
    await button(tr ? /Yüklemeyi başlat/ : /Start upload/).click();
    await check(page.getByRole('alert')).toContainText(tr ? 'Önceki ödemen geçerli' : 'earlier payment still applies');
    expect(requests).toEqual(['/v1/card-uploads', '/v1/upload-keys']);
}, 15_000);

it('resumes the paid file after closing a tab without charging again when approval is declined', async () => {
    await open('/studio');
    await button(/Sign in with Google/).click();
    await page.getByLabel('Video file').setInputFiles({ name: 'film.mp4', mimeType: 'video/mp4', buffer: Buffer.from('movie') });
    await button(/Resume this upload/).click();
    await check(page.getByRole('alert')).toContainText('earlier payment still applies');
    expect(requests).toEqual(['/v1/upload-keys']);
});

it('links a public screening to checkout before sign-in', async () => {
    await open('/discover');
    await check(page.getByRole('link', { name: /Encore/ })).toHaveAttribute('href', '/tickets/buy?publication=lp-saved');
    await check(page.locator('body')).not.toContainText(RETIRED_COPY);
});

it('plays the landing concert once and only restarts it on request', async () => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.route('**/brand/landing/*.mp4', route =>
        route.fulfill({ contentType: 'video/mp4', path: 'public' + new URL(route.request().url()).pathname }));
    await open('/');
    const concert = page.locator('video[aria-hidden="true"]');
    await check(concert).toHaveJSProperty('muted', true);
    await check(concert).toHaveJSProperty('paused', false);
    // The local response has no byte ranges, so play through instead of seeking ahead.
    await concert.evaluate((el: HTMLVideoElement) => { el.playbackRate = 6; });
    await check(concert).toHaveJSProperty('ended', true, { timeout: 8_000 });
    await concert.evaluate((el: HTMLVideoElement) => { el.playbackRate = 1; });

    await page.locator('footer').last().scrollIntoViewIfNeeded();
    await check(concert).not.toBeInViewport();
    await concert.scrollIntoViewIfNeeded();
    await check(concert).toBeInViewport();
    await check(concert).toHaveJSProperty('ended', true);
    await button(/Watch the intro/).click();
    await button(/Close film/).click();
    await check(page.locator('dialog video')).toHaveCount(0);
    await check(concert).toHaveJSProperty('ended', true);

    await button(/play the background video/i).click();
    await check(concert).toHaveJSProperty('paused', false);
    await check(concert).toHaveJSProperty('ended', false);
    await button(/Pause the background video/).click();
    await check(concert).toHaveJSProperty('paused', true);
}, 15_000);

it.each([
    { path: '/', locale: 'en', width: 1280, label: 'Watch the intro', close: 'Close film' },
    { path: '/tr', locale: 'tr', width: 360, label: 'Tanıtım filmini izle', close: 'Filmi kapat' },
])('loads only the requested introduction and restores focus on $path', async ({ path, locale, width, label, close }) => {
    await page.setViewportSize({ width, height: 780 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const films: string[] = [];
    const base = `/brand/landing/showtime-${locale}`;
    await page.route('**/brand/landing/**', route => {
        const name = new URL(route.request().url()).pathname;
        if (name.endsWith('.vtt')) return route.fulfill({ contentType: 'text/vtt', path: 'public' + base + '.vtt' });
        films.push(name);
        if (name !== base + '.mp4') return route.abort();
        return route.fulfill({ contentType: 'video/mp4', path: 'public' + base + '.mp4' });
    });
    await open(path);
    const watch = page.getByRole('button', { name: label });
    await check(watch).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(films).toEqual([]);
    await watch.click();
    const dialog = page.getByRole('dialog');
    const video = dialog.locator('video[controls]');
    await check(video).toHaveAttribute('src', base + '.mp4');
    await check(video.locator('track')).toHaveAttribute('src', base + '.vtt');
    await check(video.locator('track')).toHaveAttribute('srclang', locale);
    // The two edits have different runtimes. Compare the label with the actual local media.
    await check(video).toHaveCSS('filter', 'none');
    await check.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);
    const duration = await video.evaluate((el: HTMLVideoElement) => el.duration);
    await check(watch).toContainText(`0:${Math.round(duration)}`);
    await video.evaluate((el: HTMLVideoElement) => { el.textTracks[0].mode = 'hidden'; });
    await check.poll(() => video.evaluate((el: HTMLVideoElement) => el.textTracks[0].cues?.length ?? 0)).toBeGreaterThan(0);
    const cues = await video.evaluate((el: HTMLVideoElement) => Array.from(el.textTracks[0].cues!, cue => [cue.startTime, cue.endTime]));
    expect(cues[0][0]).toBeGreaterThan(0.5);
    expect(cues.at(-1)![1]).toBeGreaterThan(duration - 1);
    expect(cues.at(-1)![1]).toBeLessThanOrEqual(duration);
    await check.poll(() => films).toContain(base + '.mp4');
    expect(new Set(films)).toEqual(new Set([base + '.mp4']));
    if (locale === 'tr') await dialog.getByRole('button', { name: close }).click();
    else await page.keyboard.press('Escape');
    await check(page.locator('dialog video')).toHaveCount(0);
    await check(watch).toBeFocused();
    expect(requests).toEqual([]);
}, 15_000);

it.each([
    ['/apply', 'Menu', 'FAQ', '/faq', 'TR', '/tr/apply'],
    ['/tr/apply', 'Menü', 'SSS', '/tr/faq', 'EN', '/apply'],
])('opens and dismisses the mobile menu on %s', async (path, menu, label, target, language, other) => {
    await open(path);
    const toggle = button(new RegExp(menu));
    const faq = page.getByRole('link', { name: label });
    await check(toggle).toBeVisible();
    await check(page.locator('body')).not.toContainText(RETIRED_COPY);
    await check(page.getByRole('link', { name: /Notify me when it opens|Açılıştan haberdar ol/ })).toHaveCount(0);
    await check(page.getByRole('link', { name: new RegExp(language) })).toHaveAttribute('href', other);
    await check(faq).toBeHidden();
    await toggle.click();
    await check(faq).toBeVisible();
    await check(faq).toHaveAttribute('href', target);
    await check(page.getByRole('link', { name: /The works|Eserler/ })).toHaveAttribute('href', path.startsWith('/tr') ? '/tr#works' : '/#works');
    await page.keyboard.press('Escape');
    await check(faq).toBeHidden();
    await check(toggle).toBeFocused();
    const report = page.getByRole('contentinfo').getByRole('link', { name: /Report content|İçerik bildir/ });
    expect((await report.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
