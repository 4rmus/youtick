// Produce an isolated static bundle in a fresh directory outside the shop.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const outdir = process.argv[2];
if (!outdir) throw new Error('choose_new_output_directory');
await mkdir(outdir);
await mkdir(join(outdir, 'google'));
await build({ outdir, bundle: true, platform: 'browser', minify: true,
    entryPoints: ['main','callback'].map(name => fileURLToPath(new URL(name+'.mjs', import.meta.url))),
    alias: { util: createRequire(import.meta.url).resolve('next/dist/compiled/util') },
    define: { global:'globalThis', __dirname:'"/"', 'process.env':'{}' } });
const intro = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>YouTick</title>';
await writeFile(join(outdir, 'google/callback.html'), intro + '<script src="/callback.js"></script>');
await writeFile(join(outdir, 'viewer.html'), intro + '<link rel="stylesheet" href="/viewer.css"><main><h1>YouTick</h1><p role="status"></p><section></section></main><script src="/main.js"></script>');
await writeFile(join(outdir, 'viewer.css'), 'body{font:18px/1.5 system-ui;color:#f7f7fa;background:#16161b;margin:0}main{max-width:28rem;margin:10vh auto;padding:1.5rem;overflow-wrap:anywhere}section{display:grid;gap:.75rem}button{font:inherit;font-weight:600;min-height:48px;border:0;border-radius:2rem}button:first-child{background:#b7b2ff;color:#141222}button:focus-visible{outline:3px solid #ffd872;outline-offset:3px}');
await writeFile(join(outdir,'_headers'), "/*\n  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' https://test.rpc.fastnear.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'\n  Referrer-Policy: no-referrer\n  Cache-Control: no-store\n  X-Content-Type-Options: nosniff\n");
