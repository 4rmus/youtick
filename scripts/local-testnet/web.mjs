import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const repo = resolve(import.meta.dirname, '../..');
const assets = join(import.meta.dirname, 'web');
export const localClient = readFileSync(join(assets, 'client.js'), 'utf8');

// Only these tracked application inputs are needed. Never copy developer configuration,
// ignored files, credential stores, tests or a previous Next build.
async function copyApp(directory) {
    const root = join(await realpath(directory), 'web');
    await mkdir(root, { mode: 0o700 });
    const configs = ['package.json', 'package-lock.json', 'tsconfig.json', 'next.config.ts', 'middleware.ts',
        'postcss.config.mjs', 'tailwind.config.js'].map(name => 'apps/web/' + name);
    const files = execFileSync('git', ['ls-files', '-z', '--', ...configs, 'apps/web/app', 'apps/web/lib',
        'apps/web/hooks', 'apps/web/components', 'apps/web/public', 'protocol', 'read-model'],
        { cwd: repo, encoding: 'utf8' }).split('\0');
    for (const file of files) {
        if (!configs.includes(file) && file !== 'protocol/paid-media-v1/stream-profile.json'
            && !/\.(?:tsx?|css|ico|webp|jpg|png|mp4|vtt)$/.test(file)) continue;
        if (file.split('/').some(part => /^(?:\.|node_modules$|credentials?\b|secrets?\b)/i.test(part))) continue;
        const source = join(repo, file);
        if (!(await lstat(source)).isFile() || await realpath(source) !== source) throw new Error('Unsafe local app input');
        const destination = join(root, file);
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(source, destination);
    }
    const app = join(root, 'apps/web');
    await symlink(join(repo, 'apps/web/node_modules'), join(app, 'node_modules'), 'dir');
    return app;
}

async function configureApp(app, origin, localProxy) {
    async function replace(file, before, after) {
        const path = join(app, file);
        const input = await readFile(path, 'utf8');
        const output = input.replace(before, () => after);
        if (output === input) throw new Error('Local app patch no longer matches ' + file);
        await writeFile(path, output);
    }
    await copyFile(join(assets, 'LocalBanner.tsx'), join(app, 'components/LocalBanner.tsx'));
    await replace('components/RootShell.tsx', "import { connection } from 'next/server';",
        "import { connection } from 'next/server';\nimport Script from 'next/script';\nimport { LocalBanner } from './LocalBanner';");
    await replace('components/RootShell.tsx', '<QueryProvider>',
        '<Script src="/__local/client.js" strategy="beforeInteractive" /><LocalBanner /><QueryProvider>');
    await replace('components/v2/GoogleButton.tsx', 'https://accounts.google.com/gsi/client', '/__local/google.js');
    await replace('lib/v2/card-checkout.ts', 'https://widgets.sandbox.cleeng.com/cleeng.js', '/__local/cleeng.js');
    await replace('lib/media-upload.ts', 'return MEDIA_UPLOAD_POLICY.paidSourceMaxBytes;', 'return 256 * 1024 * 1024;');
    await replace('lib/csp.ts', /export function contentSecurityPolicy[\s\S]*$/, `export function contentSecurityPolicy(nonce: string) {
    return "default-src 'self'; script-src 'self' 'nonce-" + nonce + "'; connect-src 'self'; "
        + "style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; "
        + "worker-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
}`);
    // The metadata renderer calls the RPC proxy in-process. Replace its upstream
    // table, including fallback endpoints, and route SSR cover lookups locally.
    await replace('app/api/near-rpc/proxy.ts', /const PUBLIC_UPSTREAMS = [\s\S]*?as const;/,
        `const PUBLIC_UPSTREAMS = { mainnet: [], testnet: ['${localProxy}/api/near-rpc'] } as const;`);
    await replace('lib/v2/screening-card.ts', 'return fetch(url, {',
        `return fetch(url.replace('https://relay.invalid/', '${localProxy}/__local/relay/'), {`);
    // Image and native HLS loads bypass fetch/XHR.
    await replace('lib/media-publication.ts', 'return url.toString();', "return '/__local/bridge' + url.pathname;");
    await replace('lib/v2/screening-editor.ts', 'const cover = data?.cover ? `${endpoint}',
        "const cover = data?.cover ? `${endpoint?.replace('https://relay.invalid/', '/__local/relay/')}");
    await replace('components/v2/TicketPlayer.tsx', 'video.src = next.hlsUrl;',
        "const local = new URL(next.hlsUrl); video.src = '/__local/stream-delivery' + local.pathname + local.search;");
    for (const file of ['app/robots.ts', 'app/sitemap.ts', 'lib/site-metadata.ts']) {
        await replace(file, 'https://youtick.net', origin);
    }
}

export async function startWeb({ directory, port, origin, market, fingerprint, client, customerCode }) {
    const url = new URL(origin);
    if (url.origin !== origin || url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)
        || !url.port || !Number.isInteger(port) || port < 1024 || port > 65535 || port === Number(url.port)
        || !/^[a-z0-9._-]+\.testnet$/.test(market) || !/^(?!0+$)[a-f0-9]{64}$/.test(fingerprint)
        || !/^\d+-[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(client)
        || !/^[a-z0-9]{8,64}$/.test(customerCode)) throw new Error('Invalid local web configuration');
    const app = await copyApp(directory);
    await configureApp(app, origin, 'http://127.0.0.1:' + url.port);
    const env = {
        HOME: app, PATH: dirname(process.execPath) + ':/usr/bin:/bin', NODE_ENV: 'production',
        NODE_OPTIONS: '--require=' + JSON.stringify(join(assets, 'loopback.cjs')),
        NEXT_FONT_GOOGLE_MOCKED_RESPONSES: join(assets, 'fonts.cjs'),
        NEXT_TELEMETRY_DISABLED: '1', NEXT_IGNORE_INCORRECT_LOCKFILE: '1', npm_config_offline: 'true',
        NEXT_PUBLIC_APP_URL: origin, NEXT_PUBLIC_NEAR_NETWORK: 'testnet',
        NEXT_PUBLIC_MARKET_CONTRACT_ID: market, NEXT_PUBLIC_MARKET_V2_CONTRACT_ID: market,
        NEXT_PUBLIC_V2_DIRECT_LOGIN: 'true', NEXT_PUBLIC_V2_DEVICE_LINK_ENABLED: 'true',
        NEXT_PUBLIC_V2_STUDIO_RECOVERY: 'true', NEXT_PUBLIC_V2_GOOGLE_STUDIO_RECOVERY: 'true',
        NEXT_PUBLIC_GOOGLE_CLIENT_ID: client, NEXT_PUBLIC_V2_PRIVATE_KEY_FINGERPRINT: fingerprint,
        NEXT_PUBLIC_V2_CARD_RAIL: 'sandbox', NEXT_PUBLIC_V2_CARD_PAYOUTS: 'false', NEXT_PUBLIC_V2_CRYPTO_RAIL: 'off',
        NEXT_PUBLIC_V2_MEDIA_PROFILE: 'stream', NEXT_PUBLIC_STREAM_CUSTOMER_CODE: customerCode,
        NEXT_PUBLIC_ENABLE_DERIVED_READ_MODEL: 'false', NEXT_PUBLIC_ENABLE_CURRENT_CATALOG: 'false',
        NEXT_PUBLIC_RELAYER_URL: 'https://relay.invalid', NEXT_PUBLIC_PAYMENT_SERVICE_URL: 'https://pay.invalid',
        NEXT_PUBLIC_MEDIA_BRIDGE_URL: 'https://bridge.invalid', NEXT_PUBLIC_MARKET_READ_MODEL_URL: 'https://catalog.invalid',
    };
    const next = (args, stdio) => spawn(process.execPath, ['node_modules/next/dist/bin/next', ...args],
        { cwd: app, env, stdio });
    const [code] = await once(next(['build', '--webpack'], 'inherit'), 'exit');
    if (code !== 0) throw new Error('Local Next build failed');
    // Do not forward runtime request logs. An error may contain a signed URL.
    const child = next(['start', '--hostname', '127.0.0.1', '--port', String(port)], ['ignore', 'pipe', 'ignore']);
    let started = false;
    child.stdout.on('data', chunk => { if (chunk.includes('Ready in')) started = true; });
    const exited = once(child, 'exit');
    const close = async () => {
        if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
        await exited;
    };
    for (let i = 0; i < 100 && child.exitCode === null && !child.signalCode; i++) {
        await delay(100);
        if (!started) continue;
        const ready = await fetch('http://127.0.0.1:' + port + '/robots.txt',
            { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(1000) }).catch(() => null);
        if (ready?.ok) return { child, close };
    }
    await close();
    throw new Error('Local Next server did not start');
}
