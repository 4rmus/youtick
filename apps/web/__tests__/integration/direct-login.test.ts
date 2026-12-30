import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { expect as check, type Browser } from '@playwright/test';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { appStyles, launchBrowser } from '../../scripts/test-browser.mjs';

const origin = 'https://viewer.test';
const client = '123-example.apps.googleusercontent.com';
const binding = { market: 'market.testnet', fingerprint: 'a'.repeat(64) };
const account = '1'.repeat(64), session = '2'.repeat(64);
const random = () => randomBytes(32).toString('base64url');
let browser: Browser, script: string, css: string;

beforeAll(async () => {
    const result = await build({
        stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
            import { createRoot } from 'react-dom/client';
            import { NearAuthV2Provider, useNearAuthV2 } from './components/v2/NearAuthV2Provider';
            import { SignInPanel, SignedInBar } from './components/v2/SignInPanel';
            import { DirectLogin } from './components/v2/DirectLogin';
            function Screen() {
                const {session} = useNearAuthV2();
                const tr = navigator.language.startsWith('tr');
                return session.status !== 'signed_in' ? <SignInPanel turkish={tr}/> : <>
                    <SignedInBar tr={tr} /><DirectLogin link turkish={tr} />
                </>;
            }
            createRoot(document.body).render(<NearAuthV2Provider><Screen/></NearAuthV2Provider>);
        ` },
        bundle: true, write: false, jsx: 'automatic',
        alias: { util: createRequire(import.meta.url).resolve('next/dist/compiled/util') },
        define: { global: 'globalThis', __dirname: '"/"', 'process.env': JSON.stringify({
            NODE_ENV: 'production', NEXT_PUBLIC_NEAR_NETWORK: 'testnet', NEXT_PUBLIC_MARKET_CONTRACT_ID: binding.market,
            NEXT_PUBLIC_MARKET_V2_CONTRACT_ID: binding.market, NEXT_PUBLIC_V2_DIRECT_LOGIN: 'true',
            NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED: 'true', NEXT_PUBLIC_GOOGLE_CLIENT_ID: client,
            NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT: binding.fingerprint, NEXT_PUBLIC_RELAYER_URL: origin,
            NEXT_PUBLIC_MEDIA_BRIDGE_URL: origin,
        }) },
    });
    script = result.outputFiles[0].text;
    css = await appStyles();
    browser = await launchBrowser();
}, 30_000);

afterAll(async () => { await browser?.close(); });

// The Google UI and Worker are fixtures. Chromium performs the actual ES256 enrollment and assertions.
it.each([true, false])('uses a discoverable passkey across sign-out (linked to Google: %s)', async link => {
    const page = await browser.newPage({ locale: link ? 'tr-TR' : 'en-US', serviceWorkers: 'block',
        hasTouch: true, viewport: { width: link ? 320 : 1200, height: 780 } });
    try {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('WebAuthn.enable');
        await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
            protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
        } });
        if (link) await page.addInitScript(() => { Reflect.deleteProperty(PublicKeyCredential.prototype, 'toJSON'); });
        const challenges = new Map<string, { method: string; verifier: string }>();
        const methods: string[] = [];
        let unexpected = 0;
        const linkToken = random();
        await page.route('**/*', route => {
            const request = route.request();
            const { origin: host, pathname } = new URL(request.url());
            if (request.url() === 'https://accounts.google.com/gsi/client') return route.fulfill({
                contentType: 'text/javascript', body: `
                    let options;
                    window.google = { accounts:{ id:{
                        initialize(config){options=config},
                        renderButton(target){
                            const button=document.createElement('button');
                            button.innerText='Google';
                            button.onclick=()=>{
                                const token={iss:'https://accounts.google.com',aud:options.client_id,
                                    nonce:options.nonce,exp:Math.floor(Date.now()/1000)+90};
                                options.callback({credential:'eyJhbGciOiJSUzI1NiJ9.'+btoa(JSON.stringify(token)).split('=')[0]+'.fixture'});
                            };
                            target.append(button);
                        }
                    }}};
                `,
            });
            if (host === origin && request.isNavigationRequest()) return route.fulfill({
                contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width"><body></body>',
            });
            if (host !== origin || !pathname.startsWith('/v1/identity/')) { unexpected++; return route.abort(); }
            const data = request.postDataJSON();
            const answer = (value: object, status = 200) => route.fulfill({ status, json: { ...binding, ...value } });
            const next = (method: string, id?: string) => {
                const challenge = random(), verifier = random();
                challenges.set(challenge, { method, verifier });
                const options = method === 'google' ? undefined : method === 'passkey' || id
                    ? { challenge, rpId: 'viewer.test', allowCredentials: id ? [{ type: 'public-key', id }] : [] }
                    : { challenge, rp: { id: 'viewer.test', name: 'YouTick' },
                        user: { id: Buffer.from(account, 'hex').toString('base64url'), name: 'fixture', displayName: 'fixture' } };
                return answer({ challenge, verifier, options }, id ? 202 : 200);
            };
            if (pathname.endsWith('/logout')) return answer({});
            if (pathname.endsWith('/challenge')) {
                if (!/^[0-9a-f]{64}$/.test(data.device_key_hash) || (data.method === 'link'
                    ? data.device_session !== session || data.link_token !== linkToken
                    : data.device_session || data.link_token)) return route.abort();
                return next(data.method);
            }
            const claim = challenges.get(data.challenge);
            challenges.delete(data.challenge);
            if (!claim || data.verifier !== claim.verifier || data.link_token ||
                (claim.method.startsWith('link') ? data.device_session !== session : data.device_session)) return route.abort();
            methods.push(claim.method);
            if (claim.method !== 'google') {
                const { response, id } = data.credential;
                const clientData = JSON.parse(Buffer.from(response.clientDataJSON, 'base64url').toString());
                if (clientData.origin !== origin || clientData.challenge !== data.challenge) return route.abort();
                if (response.attestationObject) return next(claim.method + '-verify', id);
                if (!response.signature || !response.authenticatorData) return route.abort();
            }
            return answer({ account_id: account, device_session: session, ticket_key: '3'.repeat(64),
                link_token: claim.method === 'google' ? linkToken : null });
        });
        await page.goto(origin);
        await page.addStyleTag({ content: css });
        await page.addScriptTag({ content: script });
        const tap = (name: string) => page.getByRole('button', { name, exact: true }).tap({ timeout: 4000 });
        if (link) await tap('Google');
        await tap(link ? 'Bu hesaba geçiş anahtarı ekle' : 'Create a new account with a passkey');
        await tap(link ? 'Geçiş anahtarını doğrula' : 'Verify passkey');
        await tap(link ? 'Çıkış yap' : 'Sign out');
        await tap(link ? 'Geçiş anahtarıyla gir' : 'Sign in with a passkey');
        await check(page.getByText(link ? 'Giriş yaptın' : 'Signed in', { exact: true })).toBeVisible();
        expect(methods).toEqual(link ? ['google', 'link', 'link-verify', 'passkey'] : ['register', 'register-verify', 'passkey']);
        expect(unexpected).toBe(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally { await page.close(); }
}, 20_000);
