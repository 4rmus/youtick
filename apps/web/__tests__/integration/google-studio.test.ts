// LOCAL_TEST. The browser owns the Studio key. GIS, the managed signer and final Market reads are local fixtures.
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { expect as check, type Browser } from '@playwright/test';
import { build } from 'esbuild';
import { KeyPair, PublicKey } from 'near-api-js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { appStyles, launchBrowser } from '../../scripts/test-browser.mjs';

vi.unmock('near-api-js');
const origin = 'https://artist.test';
const client = '123-artist.apps.googleusercontent.com';
const market = 'market.testnet', fingerprint = 'a'.repeat(64);
const account = '2'.repeat(64);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const opaque = () => randomBytes(32).toString('base64url');
const message = (...fields: string[]) => new TextEncoder().encode(['youtick.studio.v1', 'testnet', market, ...fields].join('\n'));
const verify = (key: string, bytes: Uint8Array, signature: string) =>
    PublicKey.fromString(key).verify(bytes, Buffer.from(signature, 'base64'));
const keys = (object: object) => Object.keys(object).sort().join(',');
let browser: Browser, script: string, css: string;

beforeAll(async () => {
    const result = await build({
        stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
            import { createRoot } from 'react-dom/client';
            import { QueryProvider } from './components/providers/QueryProvider';
            import { NearAuthV2Provider } from './components/v2/NearAuthV2Provider';
            import { UploadForm } from './components/v2/UploadForm';
            createRoot(document.body).render(<QueryProvider><NearAuthV2Provider><UploadForm/></NearAuthV2Provider></QueryProvider>);
        ` },
        alias: { util: createRequire(import.meta.url).resolve('next/dist/compiled/util') },
        plugins: [{ name: 'studio', setup(plugin) {
            plugin.onLoad({ filter: /\.jpg$/ }, () => ({ contents: 'export default {src:"/artist.jpg", width:640, height:360}' }));
            plugin.onLoad({ filter: /next\/navigation\.js$/ }, () => ({ contents: 'export const usePathname=()=>location.pathname;' }));
        } }],
        bundle: true, write: false, jsx: 'automatic',
        define: { global: 'globalThis', __dirname: '"/"', 'process.env': JSON.stringify({
            NODE_ENV: 'production', NEXT_PUBLIC_NEAR_NETWORK: 'testnet', NEXT_PUBLIC_MARKET_CONTRACT_ID: market,
            NEXT_PUBLIC_MARKET_V2_CONTRACT_ID: market, NEXT_PUBLIC_V2_DIRECT_LOGIN: 'true',
            NEXT_PUBLIC_V2_STUDIO_RECOVERY: 'true', NEXT_PUBLIC_V2_GOOGLE_STUDIO_RECOVERY: 'true',
            NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED: 'true', NEXT_PUBLIC_GOOGLE_CLIENT_ID: client,
            NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT: fingerprint, NEXT_PUBLIC_RELAYER_URL: origin,
            NEXT_PUBLIC_MEDIA_BRIDGE_URL: origin, NEXT_PUBLIC_PAYMENT_SERVICE_URL: origin,
            NEXT_PUBLIC_V2_CARD_RAIL: 'sandbox', NEXT_PUBLIC_V2_MEDIA_PROFILE: 'stream', NEXT_PUBLIC_STREAM_CUSTOMER_CODE: 'fixture1',
            NEXT_PUBLIC_V2_CRYPTO_RAIL: 'on', NEXT_PUBLIC_V2_CRYPTO_RAIL_DISABLED_LANGUAGES: 'xx',
        }) },
    });
    script = result.outputFiles[0].text;
    css = await appStyles();
    browser = await launchBrowser();
}, 30_000);

afterAll(async () => { await browser?.close(); });

type Intent = {
    action: string; creator_id: string; creator_public_key: string; expires_at_ms: string;
    epoch?: number; recovery_public_key?: string; new_public_key?: string;
};

it.each([360, 1280])('moves a Google-only Studio after storage loss without opening payment or wallet binding at %i px', async width => {
    const tr = width === 360;
    const page = await browser.newPage({ locale: tr ? 'tr-TR' : 'en-US', hasTouch: true,
        viewport: { width, height: 800 }, serviceWorkers: 'block' });
    const recovery = KeyPair.fromRandom('ed25519');
    const backup = recovery.getPublicKey().toString();
    const challenges = new Map<string, { verifier: string; intent?: Intent }>();
    const approvals: string[] = [];
    let creator = '', current = '', device = '', session = '', enrolled = false, epoch = 0;
    let registrations = 0, unexpected = 0, moves = 0, enrollments = 0, logins = 0;
    const fields = (intent: Intent) => intent.action === 'enroll_google_studio'
        ? message(intent.action, creator, current, backup, intent.expires_at_ms)
        : message(intent.action, creator, String(epoch), current, intent.new_public_key!, intent.expires_at_ms);
    try {
        await page.addInitScript(() => {
            Object.defineProperty(window, 'PublicKeyCredential', { value: undefined });
            Object.defineProperty(navigator, 'credentials', { value: undefined });
        });
        await page.route('**/*', route => {
            const request = route.request();
            const { origin: host, pathname } = new URL(request.url());
            const reject = () => { unexpected++; return route.abort(); };
            if (request.url() === 'https://accounts.google.com/gsi/client') return route.fulfill({
                contentType: 'text/javascript', body: `
                    let options;
                    window.google = { accounts: { id: {
                        initialize(config) { options = config },
                        renderButton(node) {
                            const {nonce, client_id, callback} = options;
                            const button = document.createElement('button');
                            button.innerText = 'Google';
                            button.onclick = () => {
                                const token = {iss: 'https://accounts.google.com', aud: client_id, nonce, exp: Math.floor(Date.now()/1000)+90};
                                callback({credential:'eyJhbGciOiJSUzI1NiJ9.'+btoa(JSON.stringify(token)).split('=')[0]+'.fixture'});
                            };
                            node.append(button);
                        }
                    }}};
                `,
            });
            if (host !== origin) return reject();
            if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html',
                body: '<!doctype html><meta name="viewport" content="width=device-width"><body></body>' });
            if (request.resourceType() === 'image') return route.abort();
            if (request.method() !== 'POST') return reject();
            const data = request.postDataJSON();
            if (pathname === '/api/near-rpc') {
                const { method_name, account_id, finality, args_base64 } = data.params;
                const args = JSON.parse(atob(args_base64));
                if (account_id !== market || finality !== 'final') return reject();
                if (method_name !== 'resolve_studio_creator' && args.creator_id !== creator) return reject();
                const values: Record<string, unknown> = {
                    get_studio_authority: enrolled ? { creator_public_key: current, recovery_public_key: backup, epoch } : null,
                    resolve_studio_creator: args.creator_public_key === current ? creator : null,
                    is_google_studio_recovery: enrolled, can_enroll_studio_recovery: !enrolled,
                    // One profile sees an earlier readiness result while the final recovery epoch has advanced.
                    get_creator_wallet: null, can_bind_creator_wallet: !tr || epoch === 0,
                };
                if (!(method_name in values)) return reject();
                return route.fulfill({ json: { result: { result: [...Buffer.from(JSON.stringify(values[method_name]))] } } });
            }
            const answer = (body: object) => route.fulfill({ json: { ...body, market, fingerprint } });
            if (pathname === '/v1/identity/challenge') {
                const intent: Intent | undefined = data.intent;
                if (data.method === 'google') {
                    if (keys(data) !== 'device_key_hash,method' || !/^[0-9a-f]{64}$/.test(data.device_key_hash)) return reject();
                    device = data.device_key_hash;
                } else if (data.method === 'studio-google' && intent) {
                    if (keys(data) !== 'device_key_hash,device_session,intent,method'
                        || !session || data.device_session !== session || data.device_key_hash !== device || !creator
                        || intent.creator_id !== creator || intent.creator_public_key !== current
                        || !/^\d{13}$/.test(intent.expires_at_ms) || Number(intent.expires_at_ms) <= Date.now()
                        || Number(intent.expires_at_ms) > Date.now() + 300_000) return reject();
                    if (intent.action === 'enroll_google_studio') {
                        if (enrolled || keys(intent) !== 'action,creator_id,creator_public_key,expires_at_ms') return reject();
                    } else if (intent.action !== 'recover_studio' || !enrolled || intent.epoch !== epoch || intent.recovery_public_key !== backup
                        || !intent.new_public_key || intent.new_public_key === current
                        || keys(intent) !== 'action,creator_id,creator_public_key,epoch,expires_at_ms,new_public_key,recovery_public_key') return reject();
                } else return reject();
                const challenge = opaque(), verifier = opaque();
                challenges.set(challenge, { verifier, intent });
                return answer({ challenge, verifier });
            }
            if (pathname === '/v1/identity/finish') {
                const claim = challenges.get(data.challenge);
                challenges.delete(data.challenge);
                if (!claim || claim.verifier !== data.verifier || typeof data.credential !== 'string') return reject();
                const token = JSON.parse(Buffer.from(data.credential.split('.')[1], 'base64url').toString());
                if (token.nonce !== data.challenge || token.aud !== client) return reject();
                if (!claim.intent) {
                    if (data.device_session || data.studio_google) return reject();
                    session = randomBytes(32).toString('hex');
                    logins++;
                    return answer({ account_id: account, ticket_key: '4'.repeat(64), link_token: opaque(), device_session: session });
                }
                if (keys(data) !== 'challenge,credential,device_session,studio_google,verifier'
                    || data.studio_google !== true || data.device_session !== session) return reject();
                approvals.push(claim.intent.action);
                // First recovery returns a mismatched account or a signature for a different target key.
                const mismatch = approvals.length === 2;
                const bytes = fields(mismatch && !tr ? { ...claim.intent, new_public_key: current } : claim.intent);
                return answer({ account_id: mismatch && tr ? '3'.repeat(64) : account, creator_id: creator,
                    studio_google_verified: true, recovery_public_key: backup,
                    signature: Buffer.from(recovery.sign(bytes).signature).toString('base64') });
            }
            if (!session || data.device_session !== session) return reject();
            if (pathname === '/v1/devices/session') return route.fulfill({ json: { active: true } });
            if (pathname === '/v1/studio/status') return route.fulfill({ json: { creator_id: creator || null } });
            if (pathname === '/v1/studio/register') {
                if (!current) {
                    current = data.creator_public_key;
                    creator = hash('youtick.studio.v1|' + current);
                }
                if (data.creator_public_key !== current || !verify(current, message('register', creator, hash(session)), data.signature)) return reject();
                registrations++;
                return route.fulfill({ json: { creator_id: creator } });
            }
            if (pathname === '/v1/studio/enroll-google') {
                const bytes = fields({ ...data, action: 'enroll_google_studio' });
                if (enrolled || data.creator_public_key !== current || data.recovery_public_key !== backup
                    || keys(data) !== 'creator_public_key,device_session,expires_at_ms,recovery_public_key,recovery_signature,signature'
                    || !verify(current, bytes, data.signature) || !verify(backup, bytes, data.recovery_signature)) return reject();
                enrolled = true;
                enrollments++;
                return route.fulfill({ json: { state: 'submitted' } });
            }
            if (pathname === '/v1/studio/recover') {
                const bytes = fields({ ...data, action: 'recover_studio' });
                if (!enrolled || data.creator_id !== creator || data.epoch !== epoch || data.new_public_key === current
                    || keys(data) !== 'creator_id,device_session,epoch,expires_at_ms,new_public_key,new_signature,signature'
                    || !verify(backup, bytes, data.signature) || !verify(data.new_public_key, bytes, data.new_signature)) return reject();
                current = data.new_public_key;
                epoch++;
                moves++;
                // The response disappears after the simulated Market has committed the change.
                return route.abort();
            }
            return reject();
        });
        const open = async () => {
            await page.goto(origin + '/studio');
            await page.addStyleTag({ content: css });
            await page.addScriptTag({ content: script });
        };
        const google = page.getByRole('button', { name: 'Google', exact: true });
        const confirm = async (name: RegExp) => {
            const checkbox = page.getByRole('checkbox', { name });
            await check(checkbox).toBeVisible();
            await check(checkbox).not.toBeChecked();
            await check(google).toHaveCount(0);
            expect([...challenges.values()].some(item => item.intent)).toBe(false);
            await checkbox.check();
            await google.tap({ timeout: 4000 });
        };
        const protectedNotice = page.getByText(tr ? /Google ile kurtarma açık/ : /Google recovery is on/);
        const payouts = page.locator('summary').filter({ hasText: tr ? 'USDC satışları ve kazançlar' : 'USDC sales and payouts' });
        const wallet = page.getByRole('button', { name: tr ? 'NEAR cüzdanı bağla' : 'Connect NEAR wallet' });
        await open();
        await google.tap({ timeout: 4000 });
        await confirm(tr ? /Kurtarmayı bu Google hesabına/ : /Use this Google account/);
        await check(protectedNotice).toBeVisible();
        const first = current;
        await payouts.click();
        await check(wallet).toBeVisible();
        await page.goto('about:blank');
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
        await open();
        await google.tap({ timeout: 4000 });
        const authorize = tr ? /Bu tarayıcıya yayın yetkisi/ : /Authorize this browser/;
        await check(page.getByRole('checkbox', { name: authorize })).toBeVisible();
        await check(page.locator('input[type=file]')).toHaveCount(0);
        expect({ logins, registrations, moves }).toEqual({ logins: 2, registrations: 1, moves: 0 });
        await confirm(authorize);
        await check(page.getByRole('alert').filter({ hasText: tr ? /Google doğrulaması/ : /Google verification failed/ })).toBeVisible();
        expect({ moves, unexpected }).toEqual({ moves: 0, unexpected: 0 });
        await check(page.locator('input[type=file]')).toHaveCount(0);
        await confirm(authorize);
        await check(protectedNotice).toBeVisible();
        await check(page.locator('input[type=file]')).toHaveCount(1);
        await payouts.click();
        await check(page.getByText(tr ? /Google ile kurtarılan Stüdyoya/ : /A Google-recovered Studio/)).toBeVisible();
        await check(wallet).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        expect(current !== first && creator === hash('youtick.studio.v1|' + first)).toBe(true);
        await open();
        await google.tap({ timeout: 4000 });
        await check(protectedNotice).toBeVisible();
        expect(approvals).toEqual(['enroll_google_studio', 'recover_studio', 'recover_studio']);
        expect({ enrollments, moves, registrations, unexpected }).toEqual({ enrollments: 1, moves: 1, registrations: 3, unexpected: 0 });
    } finally { await page.close(); }
}, 25_000);
