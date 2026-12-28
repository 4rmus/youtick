// LOCAL_TEST only. Stdin/stdout are private pipes to the local Market sandbox.
// Only a fixed enrollment, a device link and aggregate decisions cross them.
import { execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { launchBrowser } from '../test-browser.mjs';

const origin = 'https://recover.example.test';
const viewerOrigin = 'https://viewer.example.test';
const clientId = '123456789012-example.apps.googleusercontent.com';
const source = fileURLToPath(new URL('.', import.meta.url));
const need = value => { if (!value) throw new Error('rehearsal_failed'); };
const now = () => Math.floor(Date.now() / 1000);
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
let stage = 'startup';
async function receive(expected) {
    stage = expected;
    const line = await lines.next();
    need(!line.done);
    const value = JSON.parse(line.value);
    need(value.stage === expected);
    return value;
}

async function check() {
    need(!process.stdin.isTTY && !process.stdout.isTTY);
    const config = await receive('enroll');
    need(config.market === 'paid-media-v1.testnet');
    const lab = realpathSync(process.argv[2]);
    const git = (...args) => execFileSync('git', args, { cwd: lab, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    need(git('rev-parse', 'HEAD^{tree}') === '6de19b45d5c36f7956ab8aed4e1bcc738c6cbebd');
    git('diff', '--quiet', 'HEAD', '--', 'src', 'tests', 'studio', 'proof', 'wasm', 'vm', 'package-lock.json');
    need(createHash('sha256').update(readFileSync(join(lab, 'out/bls.wasm'))).digest('hex')
        === 'd08c2865b6805737a1f76012b1c19b458cf773e842b217d13dd5b96e7e220f25');
    const load = path => import(pathToFileURL(join(lab, path)).href);
    const { localAuthority } = await load('src/local-authority.mjs');
    const { independentRecovery } = await load('src/independent.mjs');
    const { trustedLogin } = await load('src/identity.mjs');
    const { challenge } = await load('src/ckd.mjs');
    const { challengeNonce } = await load('studio/model.mjs');
    const { validate: validateStudio } = await load('studio/google.mjs');
    const issuer = (await load('tests/mock.mjs')).mock();
    stage = 'browser bundle';
    const scripts = await Promise.all(['viewer', 'recovery'].map(async entry => (await build({
        entryPoints: [join(source, entry + '.mjs')], bundle: true, write: false, platform: 'browser',
        alias: { 'recovery-lab': join(lab, 'src'), util: createRequire(import.meta.url).resolve('next/dist/compiled/util') },
        define: { global: 'globalThis', __dirname: '"/"', 'process.env': '{}' }, logLevel: 'silent',
    })).outputFiles[0].text));
    // Bundle the same TypeScript relayer and Bridge checks used by YouTick.
    // Worker log messages must not enter the sandbox's JSON pipe.
    const entry = join(source, 'checks.mjs');
    const checks = await build({
        entryPoints: [entry], platform: 'node', format: 'esm', bundle: true, write: false, drop: ['console'],
        banner: { js: "import {createRequire as loadFrom} from 'node:module';const require=loadFrom(" + JSON.stringify(entry) + ");" },
        define: { 'import.meta.url': JSON.stringify(new URL('../../../../workers/stream-bridge/src/stream-test-fixtures.ts', import.meta.url).href) },
    });
    const { checkLink, localBridge, decideTicketPlayback } = await import('data:text/javascript;base64,' + Buffer.from(checks.outputFiles[0].contents).toString('base64'));
    const authorize = await localBridge();
    stage = 'launch';
    const browser = await launchBrowser();
    let authority;
    try {
        stage = 'local authority';
        process.chdir(lab);
        const subject = '123456789012345678901';
        const salt = randomBytes(32);
        const login = (nonce, sub = subject) => issuer.token(nonce, now(), {
            iss: 'https://accounts.google.com', aud: clientId, azp: clientId, sub, nbf: now() - 15, jti: 'synthetic',
        });
        const authenticate = (token, nonce) => trustedLogin(token, nonce, now(), issuer.roots, clientId);
        let proofs = 0;
        async function issue(identity, keys) {
            // Immutable, single-identity in-memory salt fixture. No automatic re-enrollment.
            need(identity.hidden.sub === subject);
            const started = Date.now();
            const { reply } = await authority.issue(identity, salt.toString('hex'), keys);
            process.stderr.write('LOCAL_TEST proof ' + (++proofs) + ' and simulated CKD: ' + (Date.now() - started) + ' ms\n');
            return reply;
        }
        async function freshDevice() {
            const context = await browser.newContext({ serviceWorkers: 'block' });
            await context.route('**/*', route => {
                const request = route.request();
                if (request.isNavigationRequest() && [origin + '/', viewerOrigin + '/'].includes(request.url())) {
                    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>LOCAL_TEST</title>' });
                }
                return route.abort();
            });
            const [app, client] = await Promise.all([viewerOrigin, origin].map(async (host, i) => {
                const page = await context.newPage();
                await page.goto(host);
                await page.addScriptTag({ content: scripts[i] });
                return page;
            }));
            const device = await app.evaluate(() => window.describeDevice());
            return { context, app, client, device };
        }
        if (config.users !== undefined) {
            const { runCohort } = await import('./cohort.mjs');
            return await runCohort(config.users, { load, login, authenticate, challenge, origin,
                independentRecovery, freshDevice, authorize, checkLink, decideTicketPlayback, send, receive });
        }
        authority = await localAuthority();
        const { root } = authority;
        stage = 'enrollment browser';
        const first = await freshDevice();
        let original;
        await first.client.exposeFunction('enrollment', keys => {
            original = challenge(keys);
            // Even for the same issuer, OAuth client and user the two purposes must not mix.
            const studioNonce = challengeNonce(randomBytes(32).toString('hex'), 1);
            const studioKeys = [{ kty: 'RSA', kid: 'fixture', use: 'sig', alg: 'RS256', e: 'AQAB', n: issuer.roots.fixture }];
            const studioToken = login(studioNonce);
            const viewerToken = login(original);
            const rejected = check => {
                try { check(); } catch { return true; }
                return false;
            };
            need(validateStudio(studioToken, studioKeys, clientId, studioNonce, now()).nonce === studioNonce);
            need(rejected(() => validateStudio(viewerToken, studioKeys, clientId, studioNonce, now())));
            need(rejected(() => authenticate(studioToken, original)));
            return issue(authenticate(viewerToken, original), keys);
        });
        stage = 'enrollment proof';
        const order = await first.client.evaluate(args => window.enroll(args), { root, device: first.device });
        await first.context.close();
        send(order);

        const snapshot = await receive('recover');
        need(snapshot.ticket.ticket_public_key === order.ticket_public_key);
        const owner = snapshot.ticket.ticket_public_key.slice(8);
        const { context, app, client, device } = await freshDevice();
        need(device.sessionPublicKey !== first.device.sessionPublicKey);
        const decision = async (state, mark) => authorize(state,
            await app.evaluate(id => window.playbackRequest(id), snapshot.ticket.ticket_id), mark);
        need(await decision(snapshot) === 'playback_denied');
        let wrongAccountDenied = false;
        const service = independentRecovery({
            origin, authenticate,
            prove: async (identity, keys) => {
                if (identity.hidden.sub !== subject) wrongAccountDenied = true;
                return { reply: await issue(identity, keys), owner };
            },
        });
        let nonce;
        await client.exposeFunction('begin', data => {
            nonce = challenge(data);
            need(nonce !== original);
            return service('/begin', data);
        });
        await client.exposeFunction('proveDevice', text => app.evaluate(value => window.proveDevice(value), text));
        await client.exposeFunction('authenticate', data => service('/login', {
            ...data, token: login(nonce, wrongAccountDenied ? subject : '223456789012345678901'),
        }));
        await client.exposeFunction('finish', async data => {
            stage = 'owner receipt';
            const receipt = await service('/finish', data);
            need(await service('/finish', data).then(() => false, () => true));
            return receipt;
        });
        let latest;
        await client.exposeFunction('refresh', async () => {
            send('refresh');
            latest = await receive('refresh');
            return latest;
        });
        stage = 'wrong Google account';
        const recover = () => client.evaluate(args => window.recover(args), { root, device, snapshot });
        need(await recover().then(() => false, () => true));
        need(wrongAccountDenied && proofs === 1);
        stage = 'recovery proof';
        const link = await recover();
        await client.close();
        salt.fill(0);
        authority.close();
        authority = undefined;
        stage = 'relayer verification';
        need(proofs === 2 && await decision(latest) === 'playback_denied');
        await checkLink(latest, link, device);
        send(link);
        const linked = await receive('linked');
        need(await decision(linked) === 'playback_pending');
        let watched;
        const result = await decision(linked, async () => {
            send('watch');
            watched = await receive('watched');
            return watched;
        });
        need(result === 'play' && await decision(watched) === 'play' && proofs === 2);
        send('play');
        need(await decision(await receive('voided')) === 'playback_denied');
        send('denied');
        process.stderr.write('LOCAL_TEST passed: role isolation, wrong identity, receipt replay, device link, first watch, renewal and void\n');
        await context.close();
    } finally {
        authority?.close();
        await browser.close();
    }
}
check().then(() => process.exit(0), () => {
    process.stderr.write('LOCAL_TEST failed during ' + stage + '\n');
    process.exit(1);
});
