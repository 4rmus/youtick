import { DIRECT_GOOGLE_CLIENT_ID } from './direct-testnet-workers.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { STREAM } from './v2-testnet-bridge-release.mjs';
import { buildDirectBundle, directWebBuildInputs, directWebConfig } from './direct-testnet-bundle.mjs';

const resources = {
    payments: '11111111-1111-4111-a111-111111111111', catalog: '22222222-2222-4222-b222-222222222222',
    queue: 'a'.repeat(32), dlq: 'b'.repeat(32), subscription: 'c'.repeat(32),
};
const login = {
    googleClientId: DIRECT_GOOGLE_CLIENT_ID, ticketFingerprint: '7'.repeat(64),
    streamCustomerCode: STREAM.customerCode,
};

function fixture(t) {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'direct-bundle-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const output = join(root, 'packet');
    const calls = [];
    for (const dir of ['workers/payment-service/migrations', 'read-model/d1', 'workers/stream-bridge', 'workers/relayer', 'apps/web']) {
        mkdirSync(join(root, dir), { recursive: true });
        if (dir.endsWith('migrations') || dir.endsWith('d1')) writeFileSync(join(root, dir, '0001_initial.sql'), 'SELECT 1;');
    }
    function run(binary, args, { env, cwd }) {
        calls.push({ binary, args, cwd, env });
        assert.ok(!Object.keys(env).some(key => /^(CLOUDFLARE|GITHUB|DIRECT_|V2_|NEAR_RPC_URL)/.test(key)));
        if (binary === 'npm') {
            assert.deepEqual(args, ['run', 'build:cloudflare']);
            assert.equal(env.NEXT_PUBLIC_V2_CARD_RAIL, 'off');
            mkdirSync(join(cwd, '.open-next/assets'), { recursive: true });
            writeFileSync(join(cwd, '.open-next/worker.js'), 'export default {};');
            writeFileSync(join(cwd, '.open-next/assets/app.js'), 'export {};');
            return;
        }
        assert.equal(basename(binary), 'wrangler');
        assert.equal(args[0], 'deploy');
        assert.ok(args.includes('--dry-run'));
        if (!args.includes('--outdir')) return;
        const out = args[args.indexOf('--outdir') + 1];
        mkdirSync(out, { recursive: true });
        const entry = args.includes('wrangler.managed.toml') ? 'managed-recovery.js'
            : basename(cwd) === 'read-model' ? 'worker.js' : 'index.js';
        writeFileSync(join(out, entry), 'export default {};');
        writeFileSync(join(out, entry + '.map'), '{}');
    }
    return { root, output, calls, run };
}

test('closed and close use only a maintenance page and package isolated backend entrypoints', t => {
    for (const mode of ['closed', 'close']) {
        const f = fixture(t);
        buildDirectBundle({ ...f, mode, settings: {}, resources });
        assert.deepEqual(readdirSync(f.output).sort(), ['bridge', 'catalog', 'payments', 'recovery', 'relayer', 'web']);
        for (const dir of readdirSync(f.output)) {
            const root = join(f.output, dir);
            const config = JSON.parse(readFileSync(join(root, 'wrangler.json')));
            assert.equal(config.main, 'index.js');
            assert.ok(existsSync(join(root, config.main)));
            assert.deepEqual(readdirSync(root).sort(), ['index.js',
                ...(['payments', 'catalog'].includes(dir) ? ['migrations'] : []), 'wrangler.json']);
        }
        assert.match(readFileSync(join(f.output, 'web/index.js'), 'utf8'), /status: 503/);
        assert.equal(directWebConfig(mode).assets, undefined);
        assert.equal(f.calls.filter(c => c.binary === 'npm').length, 0);
        assert.equal(f.calls.filter(c => c.args.includes('--no-bundle')).length, 6);
        assert.throws(() => buildDirectBundle({ ...f, mode, resources, settings: {} }), { code: 'EEXIST' });
    }
});

test('login packages the entire OpenNext tree with card checkout off', t => {
    const f = fixture(t);
    buildDirectBundle({ ...f, mode: 'login', resources, settings: login });
    const web = join(f.output, 'web');
    assert.equal(f.calls.filter(c => c.binary === 'npm').length, 1);
    assert.ok(existsSync(join(web, '.open-next/worker.js')));
    assert.ok(existsSync(join(web, '.open-next/assets/app.js')));
    assert.equal(directWebConfig('login').routes[0].pattern, 'direct-01-testnet.youtick.net');
    assert.equal(directWebBuildInputs('login', login).NEXT_PUBLIC_V2_CARD_RAIL, 'off');
    const active = directWebBuildInputs('acceptance', { ...login, creatorIds: ['ab'.repeat(32)] });
    assert.equal(active.NEXT_PUBLIC_V2_CARD_RAIL, 'sandbox');
    assert.ok(!JSON.stringify(active).includes('ab'.repeat(32)));
    assert.throws(() => directWebBuildInputs('close', login));
    assert.throws(() => directWebConfig('preview'));
});

test('stops on unexpected entrypoints, links or stale OpenNext output', t => {
    for (const scenario of ['unexpected', 'symlink', 'stale', 'migration', 'gap']) {
        const f = fixture(t);
        if (scenario === 'stale') mkdirSync(join(f.root, 'apps/web/.open-next'));
        if (scenario === 'migration') symlinkSync(f.root, join(f.root, 'read-model/d1/0002_link.sql'));
        if (scenario === 'gap') writeFileSync(join(f.root, 'read-model/d1/0003_extra.sql'), 'SELECT 2;');
        const run = (binary, args, context) => {
            f.run(binary, args, context);
            if (scenario === 'unexpected' && args.includes('--outdir')) {
                writeFileSync(join(args[args.indexOf('--outdir') + 1], 'extra.js'), 'extra');
            }
            if (scenario === 'symlink' && binary === 'npm') {
                symlinkSync(f.root, join(context.cwd, '.open-next/link'));
            }
        };
        assert.throws(() => buildDirectBundle({ ...f, run, mode: 'login', settings: login, resources }), /direct_bundle/);
        assert.ok(!existsSync(join(f.output, 'web/.open-next/link')));
    }
});

test('CLI refuses a non-dispatch invocation without disclosing settings', t => {
    const f = fixture(t);
    const { status, stderr } = spawnSync(process.execPath, [
        fileURLToPath(new URL('./direct-testnet-bundle.mjs', import.meta.url)), 'closed', f.output,
    ], { env: { DIRECT_SETTINGS: 'DO_NOT_ECHO' }, encoding: 'utf8' });
    assert.notEqual(status, 0);
    assert.match(stderr, /direct_bundle/);
    assert.doesNotMatch(stderr, /DO_NOT_ECHO/);
    assert.equal(existsSync(f.output), false);
});
