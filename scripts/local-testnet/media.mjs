// Local-only Stream substitute. Keep the real Bridge, including its admission,
// signed control requests, webhook verification and publication outbox.
import { execFile } from 'node:child_process';
import { createHmac, generateKeyPairSync, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const random = () => randomBytes(16).toString('hex');
const maxBytes = 256 * 1024 * 1024;
const customerCode = 'localtestnet';
const delivery = 'https://customer-' + customerCode + '.cloudflarestream.com';
const upload = 'https://upload.cloudflarestream.com';
const empty = status => new Response(null, { status });

// The synthetic Studio identity is created by the browser after startup.
// Refresh both entrypoints, preserving the Durable Object's execution queue.
const entry = `
import bridge, { StreamControl as Control } from './index.ts';

async function creators(env) {
    return (await env.LOCAL_CREATORS.fetch('https://creators.invalid/')).text();
}

export default {
    async fetch(request, env, ctx) {
        if (request.method === 'POST' && new URL(request.url).pathname === '/v1/upload-preflight') {
            const data = await request.clone().json().catch(() => null);
            if (Number(data?.expected_source_bytes) > ${maxBytes}) {
                return Response.json({ error: 'admission_denied', reason: 'source_too_large' }, { status: 409 });
            }
        }
        return bridge.fetch(request, { ...env, MEDIA_CREATOR_ALLOWLIST: await creators(env) }, ctx);
    }
};

export class StreamControl {
    constructor(state, env) {
        this.bindings = { ...env };
        this.control = new Control(state, this.bindings);
    }
    async fetch(request) {
        this.bindings.MEDIA_CREATOR_ALLOWLIST = await creators(this.bindings);
        return this.control.fetch(request);
    }
    async alarm() {
        this.bindings.MEDIA_CREATOR_ALLOWLIST = await creators(this.bindings);
        return this.control.alarm();
    }
}
`;

// Only decode local files in known containers. Generate one small fMP4 rendition
// and its poster. Never accept a playlist, path, command or URL from the client.
async function transcode(asset, signal) {
    await run('ffmpeg', [
        '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file',
        '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,flv', '-i', 'source',
        '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-vf',
        'scale=426:240:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=426:240:(ow-iw)/2:(oh-ih)/2,setsar=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-threads', '2',
        '-r', '24', '-g', '96', '-c:a', 'aac', '-t', '7201', '-f', 'hls',
        '-hls_segment_type', 'fmp4', '-hls_time', '4', '-hls_playlist_type', 'vod', 'local.m3u8',
        '-map', '0:v:0', '-map_metadata', '-1', '-frames:v', '1', '-vf',
        'scale=426:426:force_original_aspect_ratio=decrease:force_divisible_by=2', 'thumbnail.jpg',
    ], { cwd: asset.dir, signal, timeout: 120_000, killSignal: 'SIGKILL', env: { PATH: process.env.PATH } });
    const playlist = await readFile(join(asset.dir, 'local.m3u8'), 'utf8');
    const duration = [...playlist.matchAll(/^#EXTINF:([\d.]+),/gm)].reduce((sum, [, value]) => sum + Number(value), 0);
    if (!duration || duration > asset.video.maxDurationSeconds) throw new Error('invalid_duration');
    Object.assign(asset.video, {
        status: { state: 'ready', pctComplete: 100 }, readyToStream: true, duration,
        input: { width: 426, height: 240 }, readyToStreamAt: new Date().toISOString(),
    });
}

function verifiedClaims(token, kid, key) {
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) || token.length > 2048) return;
    const [header, payload, signature] = token.split('.');
    if (!verify('RSA-SHA256', Buffer.from(header + '.' + payload), key, Buffer.from(signature, 'base64url'))) return;
    const parse = encoded => JSON.parse(Buffer.from(encoded, 'base64url'));
    const { alg, kid: signingKey } = parse(header);
    const claims = parse(payload);
    const now = Math.floor(Date.now() / 1000);
    if (alg === 'RS256' && signingKey === kid && claims.kid === kid
        && Number.isInteger(claims.nbf) && claims.nbf <= now
        && Number.isInteger(claims.exp) && claims.exp > now) return claims;
}

export async function createMedia({ origin, market, keys, rpc, ready, directory, reader, getCreators }) {
    if (new URL(origin).origin !== origin || new URL(origin).protocol !== 'http:' || new URL(origin).hostname !== 'localhost'
        || !market.market.endsWith('.testnet') || !market.bridge.endsWith('.testnet')) throw new Error('local_media_only');
    await run('ffmpeg', ['-version'], { timeout: 5000, env: { PATH: process.env.PATH } });
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const kid = random(), account = random(), apiToken = random(), webhook = random(), segmentKey = random();
    const api = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/stream';
    const assets = new Map();
    const tasks = new Set();
    const controller = new AbortController();
    async function close() {
        controller.abort();
        assets.clear();
        await Promise.allSettled(tasks);
    }
    const pendingCreator = random() + random();

    async function provide(request, url) {
        if (request.headers.get('Authorization') !== 'Bearer ' + apiToken) return empty(403);
        if (request.method === 'GET' && url.href === api + '/storage-usage') {
            const seconds = [...assets.values()].reduce((sum, asset) => sum + (asset.video.duration || 0), 0);
            return Response.json({ success: true, result: { totalStorageMinutes: seconds / 60, totalStorageMinutesLimit: 1000 } });
        }
        if (request.method === 'POST' && url.href === api + '?direct_user=true') {
            const size = Number(request.headers.get('Upload-Length'));
            const fields = request.headers.get('Upload-Metadata') || '';
            const meta = Object.fromEntries(fields.split(',').map(item => {
                const [key, value] = item.trim().split(' ');
                return [key, Buffer.from(value || '', 'base64').toString()];
            }));
            if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes) return empty(413);
            if (meta.requiresignedurls !== '' || !meta.jobid || !meta.generation || meta.maxDurationSeconds !== '7200') return empty(400);
            const uid = random(), path = '/tus/' + uid + '/' + random();
            const dir = join(directory, uid);
            await mkdir(dir, { recursive: true, mode: 0o700 });
            const video = {
                uid, size, meta, created: new Date().toISOString(), requireSignedURLs: true, maxDurationSeconds: 7200,
                status: { state: 'pendingupload', pctComplete: 0 }, readyToStream: false,
                playback: { hls: delivery + '/' + uid + '/manifest/video.m3u8' },
            };
            assets.set(uid, { dir, video, path, offset: 0, busy: false });
            return new Response(null, { status: 201, headers: { Location: upload + path, 'stream-media-id': uid } });
        }
        const asset = assets.get(url.href.slice(api.length + 1));
        if (!asset) return empty(404);
        if (request.method === 'GET') return Response.json({ success: true, result: asset.video });
        if (request.method !== 'DELETE') return empty(405);
        assets.delete(asset.video.uid);
        await rm(asset.dir, { recursive: true, force: true });
        return empty(204);
    }

    async function finish(asset) {
        try {
            await transcode(asset, controller.signal);
        } catch {
            asset.video.status = { state: 'error', errorReasonCode: 'ERR_NON_VIDEO' };
        }
        await rm(join(asset.dir, 'source'), { force: true });
        if (!assets.has(asset.video.uid)) return;
        const time = Math.floor(Date.now() / 1000);
        const body = JSON.stringify(asset.video);
        const signature = createHmac('sha256', webhook).update(time + '.' + body).digest('hex');
        const response = await ready('bridge', new Request(origin + '/v1/stream-webhooks', {
            method: 'POST', body, headers: { 'Content-Type': 'application/json', 'Webhook-Signature': 'time=' + time + ',sig1=' + signature },
        }));
        await response.body?.cancel();
        if (!response.ok) throw new Error('local_webhook_failed');
    }

    async function tus(request, path) {
        const asset = assets.get(path.split('/')[2]);
        if (!asset || asset.path !== path) return empty(404);
        if (request.headers.get('Tus-Resumable') !== '1.0.0') return empty(412);
        const progress = () => new Response(null, {
            status: request.method === 'HEAD' ? 200 : 204,
            headers: {
                'Tus-Resumable': '1.0.0', 'Upload-Offset': String(asset.offset),
                'Upload-Length': String(asset.video.size), 'Cache-Control': 'no-store',
            },
        });
        if (request.method === 'HEAD') return progress();
        if (request.method !== 'PATCH') return empty(405);
        if (asset.busy || request.headers.get('Upload-Offset') !== String(asset.offset)
            || asset.offset === asset.video.size) return empty(409);
        asset.busy = true;
        try {
            const bytes = new Uint8Array(await request.arrayBuffer());
            if (!bytes.length || bytes.length > 32 * 1024 * 1024 || asset.offset + bytes.length > asset.video.size) return empty(413);
            await writeFile(join(asset.dir, 'source'), bytes, { flag: 'a', mode: 0o600 });
            asset.offset += bytes.length;
            if (asset.offset === asset.video.size) {
                asset.video.status = { state: 'inprogress' };
                // A completed tus transfer stays complete even if processing fails.
                // Bridge's regular status poll also observes terminal provider state.
                const task = finish(asset).catch(() => console.warn('Local media notification failed'));
                tasks.add(task);
                task.finally(() => tasks.delete(task));
            }
            return progress();
        } finally {
            asset.busy = false;
        }
    }

    function segmentSignature(path, expiry) {
        return createHmac('sha256', segmentKey).update(path + ':' + expiry).digest('hex');
    }

    async function serve(request, path) {
        if (request.method !== 'GET') return empty(405);
        const url = new URL(request.url);
        const headers = { 'Cache-Control': 'private, no-store', 'Content-Type': 'application/vnd.apple.mpegurl' };
        // hls.js enforces the Stream URL shape. Each segment has a signed path
        // and the same expiry as the token used to fetch this variant.
        const segment = path.match(/^\/([\da-f]{32})\/video\/240\/(init|local\d+)\.mp4$/);
        if (segment) {
            const expiry = url.searchParams.get('p'), signature = url.searchParams.get('s') || '';
            const asset = assets.get(segment[1]);
            if (!asset?.video.readyToStream || url.searchParams.size !== 2 || Number(expiry) <= Date.now() / 1000
                || !/^[\da-f]{64}$/.test(signature)
                || !timingSafeEqual(Buffer.from(signature), Buffer.from(segmentSignature(path, expiry)))) return empty(403);
            const name = segment[2] === 'init' ? 'init.mp4' : segment[2] + '.m4s';
            const data = await readFile(join(asset.dir, name)).catch(() => null);
            return data ? new Response(data, { headers: { ...headers, 'Content-Type': 'video/mp4' } }) : empty(404);
        }
        const [, token, kind, name, ...rest] = path.split('/');
        const claims = verifiedClaims(token, kid, publicKey);
        const asset = assets.get(claims?.sub);
        if (!asset?.video.readyToStream || url.search || rest.length) return empty(403);
        if (kind === 'manifest' && name === 'video.m3u8') {
            return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=426x240\nlocal.m3u8\n', { headers });
        }
        if (kind === 'thumbnails' && name === 'thumbnail.jpg') {
            const data = await readFile(join(asset.dir, name));
            return new Response(data, { headers: { ...headers, 'Content-Type': 'image/jpeg' } });
        }
        if (kind !== 'manifest' || name !== 'local.m3u8') return empty(404);
        const playlist = await readFile(join(asset.dir, name), 'utf8');
        return new Response(playlist.replace(/(init|local\d+)\.(mp4|m4s)/g, (_, base) => {
            const path = '/' + claims.sub + '/video/240/' + base + '.mp4';
            return '../..' + path + '?p=' + claims.exp + '&s=' + segmentSignature(path, claims.exp);
        }), { headers });
    }

    const worker = {
        compatibilityFlags: ['nodejs_compat', 'fetch_redirect_error', 'handle_cross_request_promise_resolution'],
        bindings: {
            CF_VERSION_METADATA: { id: 'local-bridge', tag: 'local', timestamp: new Date().toISOString() },
            MARKET_PROTOCOL: 'v2', NEAR_NETWORK: 'testnet', NEAR_RPC_URL: 'https://rpc.invalid',
            DIRECT_LOGIN_ENABLED: 'true', DIRECT_CARD_EARNINGS_TOKEN: reader,
            MARKET_CONTRACT_ID: market.market, ALLOWED_ORIGINS: origin,
            NEAR_OPERATOR_ACCOUNT_ID: market.bridge, NEAR_OPERATOR_PRIVATE_KEY: keys.bridge.toString(), NEAR_OPERATOR_KEY_EPOCH: '1',
            MEDIA_BRIDGE_ENABLED: 'true', MEDIA_NEW_UPLOADS_ENABLED: 'true', MEDIA_PLAYBACK_ISSUANCE_ENABLED: 'true',
            MEDIA_PLAYBACK_V3_ENABLED: 'true', MEDIA_PROVIDER_MUTATIONS_ENABLED: 'true', MEDIA_OPERATOR_MUTATIONS_ENABLED: 'true',
            MEDIA_MONTHLY_OPERATION_BUDGET_USD_MICROS: '1000000000', MEDIA_JOB_OPERATION_RESERVATION_USD_MICROS: '1000000',
            MEDIA_OPERATOR_ID: 'local-operator', MEDIA_OPERATOR_TOKEN: random(),
            MEDIA_PROVIDER_STREAM_ENABLED: 'true', STREAM_ACCOUNT_ID: account,
            STREAM_API_TOKEN: apiToken, STREAM_CUSTOMER_CODE: customerCode, STREAM_WEBHOOK_SECRET: webhook,
            STREAM_SIGNING_KEY_ID: kid, STREAM_SIGNING_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
            STREAM_SIGNING_KEY_PEM: privateKey.export({ type: 'pkcs8', format: 'pem' }),
            STREAM_MAX_DURATION_SECONDS: '7200', STREAM_STORAGE_MINUTES_CAPACITY: '1000',
            STREAM_RESERVATION_SECONDS_BUDGET: '14400', STREAM_STUCK_TIMEOUT_MS: '1800000',
        },
        durableObjects: { STREAM_CONTROL: { className: 'StreamControl', useSQLite: true } },
        ratelimits: { PUBLIC_BETA_RATE_LIMITER: { namespace_id: '3001', simple: { limit: 30, period: 60 } } },
        serviceBindings: {
            LOCAL_CREATORS: async () => new Response([...getCreators()].filter(id => /^[a-f0-9]{64}$/.test(id)).join(',') || pendingCreator),
        },
        async outboundService(request) {
            const url = new URL(request.url);
            if (request.method === 'POST' && url.href === 'https://rpc.invalid/') return rpc(request);
            if (request.method === 'POST' && url.href === market.paymentOrigin + '/internal/card-earnings'
                && request.headers.get('Authorization') === 'Bearer ' + reader) return ready('pay', request);
            if (url.href.startsWith(api + '/') || url.href === api + '?direct_user=true') return provide(request, url);
            if (url.origin === upload && request.method === 'HEAD') return tus(request, url.pathname);
            if (url.origin === delivery) return serve(request, url.pathname);
            return empty(403);
        },
    };
    async function handle(request) {
        const url = new URL(request.url);
        const source = request.headers.get('Origin');
        if (url.origin !== origin || url.username || url.password
            || ((source !== null || request.method === 'PATCH') && source !== origin)) return empty(403);
        if (url.pathname.startsWith('/__local/stream-upload/')) return tus(request, url.pathname.slice('/__local/stream-upload'.length));
        if (url.pathname.startsWith('/__local/stream-delivery/')) return serve(request, url.pathname.slice('/__local/stream-delivery'.length));
        return empty(404);
    }
    return { worker, entry, handle, customerCode, close };
}
