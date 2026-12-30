// Build without provider credentials. The protected job consumes the attested packet separately.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { directWebEnvironment, directWebWorker } from './direct-testnet-web.mjs';
import { directWorkerConfigs } from './direct-testnet-workers.mjs';

const repo = resolve(import.meta.dirname, '..');
const services = {
    recovery: ['workers/relayer', 'managed-recovery.js', 'wrangler.managed.toml'],
    relayer: ['workers/relayer', 'index.js'],
    payments: ['workers/payment-service', 'index.js'],
    bridge: ['workers/stream-bridge', 'index.js'],
    catalog: ['read-model', 'worker.js'],
};

function check(ok) {
    if (!ok) throw new Error('direct_bundle_invalid');
}

function closed(mode) {
    check(['closed', 'login', 'acceptance', 'close'].includes(mode));
    return mode === 'closed' || mode === 'close';
}

export function directWebConfig(mode) {
    const config = directWebWorker();
    if (closed(mode)) {
        delete config.assets;
        config.main = 'index.js';
    }
    return config;
}

export function directWebBuildInputs(mode, { googleClientId, ticketFingerprint, streamCustomerCode }) {
    check(!closed(mode));
    const inputs = directWebEnvironment({ googleClientId, ticketFingerprint, streamCustomerCode });
    if (mode === 'login') inputs.NEXT_PUBLIC_V2_CARD_RAIL = 'off';
    return inputs;
}

function regular(file) {
    const stat = lstatSync(file);
    check(stat.isFile() && stat.size > 0 && realpathSync(file) === file);
    return file;
}

function checkTree(directory) {
    check(lstatSync(directory).isDirectory());
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        check(!/^(?:\.env|\.dev\.vars)|\.(?:pem|key)$/i.test(entry.name));
        if (entry.isDirectory()) checkTree(join(directory, entry.name));
        else check(entry.isFile());
    }
}

// Wrangler and Next can load dotenv files independently of the inherited environment.
function cleanSource(directory) {
    check(realpathSync(directory) === directory && !readdirSync(directory).some(name =>
        /^(?:\.env|\.dev\.vars)(?:\.|$)/i.test(name) && name !== '.env.example'));
}

function migrations(source, target) {
    const files = readdirSync(source).filter(name => name.endsWith('.sql')).sort();
    check(files.length > 0);
    mkdirSync(target);
    for (const [index, name] of files.entries()) {
        check(/^\d{4}_[a-z0-9_]+\.sql$/.test(name) && name.startsWith(String(index + 1).padStart(4, '0') + '_'));
        copyFileSync(regular(join(source, name)), join(target, name));
    }
}

export function buildDirectBundle({ mode, settings, resources, output, root = repo, run = execFileSync }) {
    const dark = closed(mode);
    const workers = directWorkerConfigs({ mode: dark ? 'closed' : mode, resources, settings: dark ? {} : settings });
    const destination = resolve(output);
    check(realpathSync(dirname(destination)) === dirname(destination));
    cleanSource(root);
    mkdirSync(destination, { mode: 0o700 });
    const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'yt-direct-bundle-'));
    const env = { HOME: scratch, PATH: process.env.PATH, CI: 'true', WRANGLER_SEND_METRICS: 'false', NEXT_TELEMETRY_DISABLED: '1' };
    const web = join(root, 'apps/web');
    const dryRun = (tool, cwd, ...args) => run(join(root, tool, 'node_modules/.bin/wrangler'),
        ['deploy', '--dry-run', ...args], { cwd, env, stdio: ['ignore', 'ignore', 'inherit'] });
    try {
        for (const [role, [source, entry, config = 'wrangler.toml']] of Object.entries(services)) {
            const tool = role === 'catalog' ? 'workers/stream-bridge' : source;
            const build = join(scratch, role);
            const cwd = join(root, source);
            const target = join(destination, role);
            const worker = workers[role].config;
            check(worker.main === 'index.js');
            cleanSource(cwd);
            dryRun(tool, cwd, '--config', config, '--outdir', build);
            // Never silently omit an imported module when copying the bundle into the release.
            check(readdirSync(build).every(name => [entry, entry + '.map', 'README.md'].includes(name)));
            mkdirSync(target);
            copyFileSync(regular(join(build, entry)), join(target, 'index.js'));
            if (role === 'catalog' || role === 'payments') {
                migrations(join(cwd, role === 'catalog' ? 'd1' : 'migrations'), join(target, 'migrations'));
            }
            writeFileSync(join(target, 'wrangler.json'), JSON.stringify(worker));
            dryRun(tool, target, '--config', 'wrangler.json', '--no-bundle');
        }
        const target = join(destination, 'web');
        mkdirSync(target);
        writeFileSync(join(target, 'wrangler.json'), JSON.stringify(directWebConfig(mode)));
        if (dark) {
            writeFileSync(join(target, 'index.js'), "export default { fetch() { return new Response('Testnet closed', { status: 503, headers: { 'Cache-Control': 'no-store' } }); } };\n");
        } else {
            cleanSource(web);
            check(!readdirSync(web).includes('.open-next'));
            run('npm', ['run', 'build:cloudflare'], { cwd: web, stdio: 'inherit',
                env: { ...env, ...directWebBuildInputs(mode, settings) } });
            const bundle = join(web, '.open-next');
            checkTree(bundle);
            regular(join(bundle, 'worker.js'));
            check(readdirSync(join(bundle, 'assets')).length > 0);
            cpSync(bundle, join(target, '.open-next'), { recursive: true, force: false, errorOnExist: true });
        }
        dryRun('apps/web', target, '--config', 'wrangler.json', ...(dark ? ['--no-bundle'] : []));
        // Wrangler creates a scratch directory even in dry runs. It is not part of the release.
        for (const role of [...Object.keys(services), 'web']) {
            rmSync(join(destination, role, '.wrangler'), { recursive: true, force: true });
        }
        checkTree(destination);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const [mode, output, ...extra] = process.argv.slice(2);
        const env = process.env;
        check(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === '4rmus/youtick'
            && env.GITHUB_REF === 'refs/heads/main' && env.GITHUB_EVENT_NAME === 'workflow_dispatch'
            && process.versions.node.startsWith('24.') && !!output && !extra.length);
        buildDirectBundle({ mode, output, resources: JSON.parse(env.DIRECT_RESOURCES),
            settings: closed(mode) ? {} : JSON.parse(env.DIRECT_SETTINGS) });
    } catch {
        console.error('direct_bundle_failed');
        process.exitCode = 1;
    }
}
