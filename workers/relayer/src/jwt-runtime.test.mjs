import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from 'miniflare';
import { expect, it } from 'vitest';

// Node promises alone cannot exercise workerd's request-specific I/O contexts.
it('finishes a shared public-key read when the first client disconnects', async () => {
    const template = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
    const setting = name => JSON.parse(template.match(new RegExp('^' + name + ' = (.+)$', 'm'))[1]);
    const bundle = await build({
        bundle: true, write: false, platform: 'browser', format: 'esm',
        stdin: { resolveDir: fileURLToPath(new URL('.', import.meta.url)), contents: `
            import { createJwtVerifier } from './jwt.ts';
            const verify = createJwtVerifier({ issuer: 'https://issuer.invalid/', clientId: 'test' });
            let entered = 0;
            export default { async fetch(request, env, context) {
                if (request.method === 'GET') return Response.json(entered);
                entered++;
                const identity = await verify(request.headers.get('Authorization'), { context });
                // Read the caller's own stream after awaiting the common key set.
                const matched = (await request.text()) === identity.nonce;
                return new Response(null, { status: matched ? 204 : 401 });
            } };
        ` },
    });
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', use: 'sig', alg: 'RS256' };
    const release = Promise.withResolvers();
    let reads = 0;
    const mf = new Miniflare({
        ...convertV4MiniflareOptions({
            modules: true, script: bundle.outputFiles[0].text, cf: false, host: '127.0.0.1', port: 0,
            compatibilityDate: setting('compatibility_date'), compatibilityFlags: setting('compatibility_flags'),
            log: new Log(LogLevel.ERROR),
            outboundService: async request => {
                if (request.url !== 'https://issuer.invalid/.well-known/jwks.json') return new Response(null, { status: 403 });
                reads++;
                await release.promise;
                return Response.json({ keys: [jwk] });
            },
        }),
        enableDevRegistry: false,
    });
    try {
        const url = await mf.ready;
        const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
        function call(nonce, signal) {
            const payload = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({
                iss: 'https://issuer.invalid/', aud: 'test', sub: 'fixture-' + nonce, nonce,
                exp: Math.floor(Date.now() / 1000) + 120,
            });
            const token = payload + '.' + sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url');
            return fetch(url, { method: 'POST', headers: { Authorization: token }, body: nonce, signal }).then(r => r.status);
        }
        const client = new AbortController();
        const first = call('first', client.signal).catch(error => error.name);
        await expect.poll(() => reads).toBe(1);
        const others = Promise.all([call('second'), call('third')]);
        await expect.poll(async () => (await fetch(url)).json()).toBe(3);
        client.abort();
        expect(await first).toBe('AbortError');
        release.resolve();
        expect(await others).toEqual([204, 204]);
        expect(await call('warm')).toBe(204);
        expect(reads).toBe(1);
    } finally {
        release.resolve();
        await mf.dispose();
    }
}, 15_000);
