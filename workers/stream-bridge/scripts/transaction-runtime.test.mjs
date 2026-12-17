import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sanitizeBridgeConfig } from '../../../scripts/v2-testnet-bridge-release.mjs';

// Exercise the actual fetch implementation. A Node mock accepts options that a Worker may reject.
test('the closed release can read NEAR receipts and refuses redirects in workerd', async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const config = sanitizeBridgeConfig(await readFile(join(root, 'wrangler.toml'), 'utf8'), {
        d1Id: '0123abcd-4567-89ef-0123-456789abcdef', mode: 'closed',
    });
    const setting = key => JSON.parse(config.match(new RegExp('^' + key + ' = (.+)$', 'm'))[1]);
    const dir = await mkdtemp(join(tmpdir(), 'bridge-rpc-'));
    try {
        execFileSync(join(root, 'node_modules/.bin/esbuild'), [
            '--log-level=error', '--bundle', '--format=esm', '--platform=browser', '--outfile=' + join(dir, 'test.js'),
        ], { cwd: root, input: `
            import { nearRpcRaw } from './src/near-rpc.ts';
            export default { async test() {
                const read = path => nearRpcRaw({ NEAR_RPC_URL: 'https://mock.invalid/' + path }, 'tx', {});
                if ((await read('ok')).result !== 'FINAL') throw Error('valid receipt rejected');
                for (const code of [301, 302, 303, 307, 308]) {
                    let blocked = false;
                    try { await read(code); } catch (error) { blocked = error.message === 'near_finalize_pending'; }
                    if (!blocked) throw Error('redirect followed');
                }
            }};
        ` });
        await writeFile(join(dir, 'mock.js'), `
            export default { fetch(request) {
                const path = new URL(request.url).pathname.slice(1);
                return path === 'ok' ? Response.json({ result: 'FINAL' })
                    : Response.redirect('https://mock.invalid/ok', Number(path));
            }};
        `);
        await writeFile(join(dir, 'config.capnp'), `
            using Workerd = import "/workerd/workerd.capnp";
            const config :Workerd.Config = (services = [
                (name = "test", worker = (compatibilityDate = "${setting('compatibility_date')}",
                    compatibilityFlags = ${JSON.stringify(setting('compatibility_flags'))},
                    globalOutbound = "mock", modules = [(name = "test.js", esModule = embed "test.js")])),
                (name = "mock", worker = (compatibilityDate = "${setting('compatibility_date')}",
                    modules = [(name = "mock.js", esModule = embed "mock.js")]))
            ]);
        `);
        execFileSync(join(root, 'node_modules/.bin/workerd'), ['test', 'config.capnp'], { cwd: dir, env: { ...process.env, PWD: dir } });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
