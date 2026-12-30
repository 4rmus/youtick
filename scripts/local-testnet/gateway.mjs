import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { origin, market } from './runtime.mjs';
import { googleJs } from './identity.mjs';
import { localClient } from './web.mjs';

const script = source => new Response(source, { headers: { 'Content-Type': 'text/javascript; charset=UTF-8' } });
const denied = (status = 403) => new Response(null, { status });
const hosts = new Set(['localhost:3000', '127.0.0.1:3000']);

function send(response, out, head) {
    out.statusCode = response.status;
    for (const [name, value] of response.headers) {
        if (!['connection', 'transfer-encoding', 'set-cookie', 'content-encoding', 'content-length'].includes(name)) out.setHeader(name, value);
    }
    out.setHeader('Cache-Control', 'no-store');
    out.setHeader('X-Content-Type-Options', 'nosniff');
    out.setHeader('Referrer-Policy', 'no-referrer');
    if (!response.body || head) { out.end(); return; }
    Readable.fromWeb(response.body).on('error', () => out.destroy()).pipe(out);
}

async function payload(req, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new RangeError('Too large');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function next(req, out) {
    const headers = { host: 'localhost:3000' };
    for (const key of ['accept', 'accept-language', 'user-agent', 'rsc', 'next-router-state-tree', 'next-router-prefetch',
        'next-router-segment-prefetch', 'next-url', 'range']) {
        if (req.headers[key]) headers[key] = req.headers[key];
    }
    const upstream = httpRequest({ host: '127.0.0.1', port: 3011, path: req.url, method: req.method, headers }, result => {
        const target = result.headers.location;
        if (target && new URL(target, origin).origin !== origin) { result.resume(); return send(denied(), out); }
        out.writeHead(result.statusCode, { ...result.headers, 'referrer-policy': 'no-referrer' });
        result.pipe(out);
    });
    upstream.on('error', () => { if (!out.headersSent) send(denied(503), out); else out.destroy(); });
    upstream.end();
}

async function route(req, url, runtime) {
    const path = url.pathname;
    const reading = req.method === 'GET' || req.method === 'HEAD';
    if (path === '/__local/client.js' && reading) return script(localClient);
    if (path === '/__local/google.js' && reading) return script(googleJs);
    if (path === '/__local/cleeng.js' && reading) return script(runtime.payment.checkoutJs);
    if (path === '/__local/health' && reading) {
        const status = await runtime.query('status');
        const state = await runtime.query('query', { request_type: 'call_function', account_id: market.market,
            method_name: 'direct_studio_enabled', args_base64: 'e30=', finality: 'final' });
        const health = await runtime.dispatch('bridge', new Request('https://bridge.invalid/__health', { headers: { Origin: origin } }));
        const bridge = health.ok ? await health.json() : {};
        return Response.json({ scope: 'LOCAL_SANDBOX_ONLY', market: market.market,
            sandbox: status.chain_id.startsWith('youtick-sandbox-'), height: status.sync_info.latest_block_height,
            directStudio: JSON.parse(Buffer.from(state.result).toString()), catalog: runtime.status(),
            upload: bridge.newUploadReady === true, playback: bridge.playbackReady === true, externalProviders: false });
    }
    const data = reading ? undefined : await payload(req, path.startsWith('/__local/stream-upload/') ? 32 * 1024 * 1024 : 7 * 1024 * 1024);
    if (path === '/api/near-rpc' && req.method === 'POST') return runtime.publicView(JSON.parse(data));
    if (path === '/__local/identity' && req.method === 'POST') {
        const credential = runtime.issuer.issue(JSON.parse(data));
        return credential ? Response.json({ credential }) : denied();
    }
    const headers = new Headers({ Origin: origin });
    for (const [k, v] of Object.entries(req.headers)) {
        if (/^(content-type|accept|range|tus-resumable|upload-[a-z-]+|x-youtick-[a-z-]+|x-requested-with)$/.test(k)) headers.set(k, v);
    }
    const options = { headers, method: req.method, body: data };
    if (path.startsWith('/__local/checkout/')) return runtime.payment.handle(new Request(url, options));
    if (/^\/__local\/stream-(upload|delivery)\//.test(path)) return runtime.media.handle(new Request(url, options));
    const match = /^\/__local\/(relay|pay|bridge|catalog)(\/.*)$/.exec(path);
    if (!match) return denied(404);
    const [, name, route] = match;
    if (!/^\/(?:__health$|v[1-3]\/)/.test(route) || /^\/v1\/(?:operations|stream-webhooks)(?:\/|$)/.test(route)
        || route.includes('%') || route.includes('\\')) return denied();
    const request = new Request('https://' + name + '.invalid' + route + url.search, options);
    return runtime.dispatch(name, request);
}

export async function gateway(runtime) {
    const server = createServer(async (req, out) => {
        try {
            const { host, origin: source } = req.headers;
            if (!hosts.has(host) || !req.url.startsWith('/') || req.url.startsWith('//')) return send(denied(), out);
            const url = new URL(req.url, origin);
            if (url.origin !== origin) return send(denied(), out);
            // A link from another app can open a landing page, never a local API or action.
            const entry = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate'
                && req.headers['sec-fetch-dest'] === 'document' && ['/', '/studio', '/discover', '/tickets'].includes(url.pathname)
                && !url.search;
            if (!entry && ((source && source !== origin)
                || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']))) return send(denied(), out);
            const reading = req.method === 'GET' || req.method === 'HEAD';
            if (!reading && source !== origin && !(url.pathname === '/api/near-rpc' && !source)) return send(denied(), out);
            if (url.pathname.startsWith('/__local/') || url.pathname.startsWith('/api/')) {
                const result = await route(req, url, runtime);
                return send(result, out, req.method === 'HEAD');
            }
            if (!reading) return send(denied(405), out);
            if (host !== 'localhost:3000') {
                out.writeHead(302, { Location: url.href });
                return out.end();
            }
            return next(req, out);
        } catch (error) {
            if (out.headersSent) return out.destroy();
            send(denied(error instanceof RangeError ? 413 : error instanceof SyntaxError ? 400 : 503), out);
        }
    });
    await once(server.listen(3000, '127.0.0.1'), 'listening');
    return () => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    });
}
