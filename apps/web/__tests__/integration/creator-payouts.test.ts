// Local browser, synthetic Studio replacement key and intercepted Market and payment requests.
import { createRequire } from 'node:module';
import { expect as check, type Browser } from '@playwright/test';
import { build } from 'esbuild';
import { PublicKey } from 'near-api-js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { creatorPayoutMessage, type CreatorPayoutRow } from '../../../../protocol/youtick-market-v2/payout-review';
import { appStyles, launchBrowser } from '../../scripts/test-browser.mjs';

vi.unmock('near-api-js');
const origin = 'https://studio.example', market = 'market.testnet';
const creator = 'a'.repeat(64), reference = 'b'.repeat(32);
let browser: Browser, script: string, css: string;

beforeAll(async () => {
    const result = await build({
        stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
            import { createRoot } from 'react-dom/client';
            import { QueryProvider } from './components/providers/QueryProvider';
            import { CreatorDashboard } from './components/v2/CreatorDashboard';
            import { studioKeyAt } from './lib/v2/direct-studio';
            import { v2Config } from './lib/v2/config';
            const root = createRoot(document.body), config = v2Config(), creator = 'a'.repeat(64);
            const render = () => root.render(<QueryProvider>
                <CreatorDashboard tr={navigator.language.startsWith('tr')} creator={creator} report={null} />
            </QueryProvider>);
            studioKeyAt(config, '1'.repeat(64), creator, 1, true).then(studio => {
                function login() {
                    window.auth = { config, session: {status:'signed_in', accountId:creator, publicKey:studio.publicKey,
                        direct:{loginId:crypto.randomUUID()}, studio} };
                    render();
                }
                login();
                window.addEventListener('replace-login', login);
            });
        ` },
        alias: { util: createRequire(import.meta.url).resolve('next/dist/compiled/util') },
        plugins: [{ name: 'creator', setup(plugin) {
            plugin.onLoad({ filter: /NearAuthV2Provider\.tsx$/ }, () => ({ contents: 'export const useNearAuthV2 = () => window.auth;' }));
            plugin.onLoad({ filter: /\.jpg$/ }, () => ({ contents: 'export default {src:"/artist.jpg", width:640, height:360}' }));
        } }],
        bundle: true, write: false, jsx: 'automatic',
        define: { global: 'globalThis', __dirname: '"/"', 'process.env': JSON.stringify({
            NODE_ENV: 'production', NEXT_PUBLIC_NEAR_NETWORK: 'testnet', NEXT_PUBLIC_MARKET_CONTRACT_ID: market,
            NEXT_PUBLIC_MARKET_V2_CONTRACT_ID: market, NEXT_PUBLIC_V2_DIRECT_LOGIN: 'true',
            NEXT_PUBLIC_V2_CARD_PAYOUTS: 'true', NEXT_PUBLIC_V2_GOOGLE_STUDIO_RECOVERY: 'true',
            NEXT_PUBLIC_V2_STUDIO_RECOVERY: 'true', NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED: 'true',
            NEXT_PUBLIC_GOOGLE_CLIENT_ID: '123-artist.apps.googleusercontent.com',
            NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT: '8'.repeat(64), NEXT_PUBLIC_RELAYER_URL: origin,
            NEXT_PUBLIC_MEDIA_BRIDGE_URL: origin, NEXT_PUBLIC_PAYMENT_SERVICE_URL: origin,
            NEXT_PUBLIC_V2_CARD_RAIL: 'sandbox', NEXT_PUBLIC_V2_CRYPTO_RAIL: 'off',
        }) },
    });
    script = result.outputFiles[0].text;
    css = await appStyles();
    browser = await launchBrowser();
}, 30_000);

afterAll(async () => { await browser?.close(); });

it.each([360, 1280])('confirms one artist payout after recovery and checks a lost reply at %i px', async width => {
    const tr = width === 360;
    const page = await browser.newPage({ locale: tr ? 'tr-TR' : 'en-GB', hasTouch: true, viewport: { width, height: 810 }, serviceWorkers: 'block' });
    const row: CreatorPayoutRow = { currency: 'TRY', paid: 0, pending: 250, payable: 12345, offset: 0, review: false };
    const calls: string[] = [];
    let unexpected = 0, verified = true;
    try {
        await page.route('**/*', route => {
            const request = route.request();
            const reject = () => { unexpected++; return route.abort(); };
            if (request.url() === origin + '/studio' && request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
                body: '<!doctype html><meta name="viewport" content="width=device-width"><body></body>' });
            if (request.method() !== 'POST') return reject();
            const body = request.postDataJSON();
            if (request.url() === origin + '/api/near-rpc' && body.params.method_name === 'get_publications_count') {
                return route.fulfill({ json: { result: { result: [48] } } });
            }
            if (request.url() !== origin + '/v1/creator-payouts' || body.creator !== creator) return reject();
            const { action, creator_public_key: key, nonce, issued, signature } = body;
            const message = creatorPayoutMessage(origin, market, origin, creator, key, issued, nonce, action);
            if (!PublicKey.fromString(key).verify(Buffer.from(message), Buffer.from(signature, 'base64'))) return reject();
            calls.push(action.kind);
            if (action.kind === 'request') {
                if (row.request || action.currency !== 'TRY' || action.amount_minor !== 12345 || action.beneficiary_ref !== reference) return reject();
                row.request = { status: 'requested', request_id: action.request_id, amount_minor: action.amount_minor, requested_at_ms: issued };
                if (tr) return route.abort();
            }
            return route.fulfill({ json: { creator, balances: [row], beneficiary_ref: verified ? reference : null,
                ...(action.kind === 'request' ? { outcome: 'applied' } : {}) } });
        });
        await page.goto(origin + '/studio');
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: script });
        const open = page.getByRole('button', { name: tr ? 'Ödemeleri aç' : 'View payouts' });
        const refresh = page.getByRole('button', { name: tr ? 'Durumu kontrol et' : 'Check status' });
        const submit = page.getByRole('button', { name: tr ? /Ödeme talep et/ : /Request payout/ });
        const consent = page.getByRole('checkbox', { name: tr ? /123,45 TRY/ : /123\.45 TRY/ });
        await check(open).toBeVisible();
        expect(calls).toEqual([]);
        await open.tap();
        await check(submit).toBeDisabled();
        await consent.check();
        await check(submit).toBeEnabled();
        await page.evaluate(() => window.dispatchEvent(new Event('replace-login')));
        await check(open).toBeVisible();
        await open.tap();
        await check(consent).not.toBeChecked();
        await check(submit).toBeDisabled();
        await consent.focus();
        await page.keyboard.press('Space');
        await check(submit).toBeEnabled();
        await check(page.getByText(reference, { exact: false })).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await submit.tap();
        if (tr) {
            await check(page.getByRole('alert')).toContainText('Talebin sonucu doğrulanamadı');
            await check(submit).toHaveCount(0);
            await refresh.tap();
        }
        await check(page.getByText(tr ? /Talep incelemede/ : /Request in review/)).toBeVisible();
        await check(submit).toHaveCount(0);
        expect(calls).toEqual(tr ? ['list', 'list', 'request', 'list'] : ['list', 'list', 'request']);
        row.request!.status = 'approved';
        await refresh.tap();
        await check(page.getByText(tr ? /Onaylandı, transfer bekleniyor/ : /Approved, awaiting transfer/)).toBeVisible();
        await check(submit).toHaveCount(0);
        row.request!.status = 'paid';
        row.paid = row.payable;
        row.payable = 0;
        await refresh.tap();
        await check(page.getByText(tr ? /Ödendi/ : /Paid ·/)).toBeVisible();
        await check(submit).toHaveCount(0);
        // New earnings are locked until a bank account is independently verified.
        verified = false;
        row.payable = 860;
        await refresh.tap();
        await check(page.getByText(tr ? /banka hesabını doğrula/ : /Verify your bank account/)).toBeVisible();
        await check(submit).toHaveCount(0);
        await check(page.locator('input')).toHaveCount(0);
        expect(calls.filter(kind => kind === 'request')).toHaveLength(1);
        expect(unexpected).toBe(0);
    } finally { await page.close(); }
}, 25_000);
