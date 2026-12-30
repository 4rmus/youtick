// Real Chromium WebAuthn PRF, disposable virtual authenticator and in-memory HTTP fixtures.
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { launchBrowser } from '../../scripts/test-browser.mjs';

it('recovers the same passkey signer after clearing origin storage without posting PRF output', async () => {
    const origin = 'https://studio.test';
    const market = 'market.testnet';
    const fingerprint = 'a'.repeat(64);
    const account = '2'.repeat(64);
    const bundle = await build({
        stdin: { loader: 'ts', resolveDir: process.cwd(), contents: `
            import { KeyPair, PublicKey } from 'near-api-js';
            import { signStudioRecovery } from './lib/v2/studio-passkey';
            import { beginDirectLogin, finishDirectLogin } from './lib/v2/direct-login';
            import { studioCreator } from '../../protocol/youtick-market-v2/direct-studio';
            import { base64Decode } from './lib/crypto/codec';
            const config = {auth:{network:'testnet'},direct:{walletEnabled:false},marketContractId:'market.testnet',
                privateLoginFingerprint:'a'.repeat(64),relayerUrl:location.origin};
            const user = '2'.repeat(64);
            const signal = new AbortController().signal;
            const fresh = () => KeyPair.fromRandom('ed25519').getPublicKey().toString();
            const current = fresh();
            const creator = await studioCreator(current);
            const expires = String(Date.now()+200000);
            async function run() {
                const begin = await beginDirectLogin(config, 'register', signal);
                const confirm = await finishDirectLogin(config, begin, signal, 'create');
                await finishDirectLogin(config, confirm, signal, 'verify');
                const first = await signStudioRecovery(config, user, creator, {kind:'enroll',current,expires}, signal);
                await window.clearSite();
                const second = await signStudioRecovery(config, user, creator, {
                    kind:'recover',current,next:fresh(),epoch:0,expectedRecoveryKey:first.publicKey,expires
                }, signal);
                return first.publicKey===second.publicKey && [first, second].every(item =>
                    PublicKey.fromString(first.publicKey).verify(new TextEncoder().encode(item.message),base64Decode(item.signature)));
            }
            window.run = run;
        ` },
        format: 'esm', bundle: true, write: false,
        alias: { util: createRequire(import.meta.url).resolve('next/dist/compiled/util') },
        define: { global: 'globalThis', __dirname: '"/"', 'process.env': JSON.stringify({
            NODE_ENV: 'production', NEXT_PUBLIC_MARKET_CONTRACT_ID: market, NEXT_PUBLIC_NEAR_NETWORK: 'testnet',
        }) },
    });
    const browser = await launchBrowser();
    try {
        const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 360, height: 780 } });
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('WebAuthn.enable');
        await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
            protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal',
            hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true,
        } });
        await page.exposeFunction('clearSite', () => cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }));
        let assertions = 0, verified = 0, external = 0;
        const methods: string[] = [];
        await page.route('**/*', route => {
            const req = route.request();
            const { origin: host, hostname, pathname } = new URL(req.url());
            if (host === origin && req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: '<body></body>' });
            if (host !== origin || !pathname.startsWith('/v1/identity/')) { external++; return route.abort(); }
            const data = req.postDataJSON();
            const answer = (value: object, status = 200) => route.fulfill({ status, json: { market, fingerprint, ...value } });
            const issue = (register: boolean, id?: string) => {
                const challenge = randomBytes(32).toString('base64url'), verifier = randomBytes(32).toString('base64url');
                return answer({ challenge, verifier, options: register
                    ? { challenge, rp: { id: hostname, name: 'Studio' }, user: { id: Buffer.from(account, 'hex').toString('base64url'),
                        name: 'fixture', displayName: 'fixture' } }
                    : { challenge, rpId: hostname, allowCredentials: id ? [{ id, type: 'public-key' }] : [] } }, id ? 202 : 200);
            };
            if (pathname.endsWith('challenge')) {
                methods.push(data.method);
                return issue(data.method === 'register');
            }
            if (pathname.endsWith('finish')) {
                const credential = data.credential;
                if (Object.keys(credential.clientExtensionResults).length || /prf/i.test(Object.keys(credential).join())) return route.abort();
                if (credential.response.attestationObject) return issue(false, credential.id);
                if (!credential.response.signature || !credential.response.authenticatorData) return route.abort();
                assertions++;
                if (methods.at(-1) === 'studio') {
                    verified++;
                    return answer({ account_id: account, studio_verified: true });
                }
                return answer({ account_id: account, device_session: String(assertions).repeat(64),
                    ticket_key: '3'.repeat(64), link_token: null });
            }
            external++;
            return route.abort();
        });
        await page.goto(origin);
        await page.addScriptTag({ type: 'module', content: bundle.outputFiles[0].text });
        await page.waitForFunction(() => 'run' in window, undefined, { timeout: 3000 });
        const valid = await page.evaluate(() => (window as Window & { run?(): Promise<boolean> }).run?.());
        expect(valid).toBe(true);
        expect(methods).toEqual(['register', 'studio', 'studio']);
        expect([assertions, verified, external]).toEqual([3, 2, 0]);
    } finally { await browser.close(); }
}, 20_000);
