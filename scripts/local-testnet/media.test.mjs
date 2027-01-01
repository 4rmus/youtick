import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import profile from '../../protocol/paid-media-v1/stream-profile.json' with { type: 'json' };
import market from '../../protocol/youtick-market-v2/direct-testnet.json' with { type: 'json' };
import { createMedia } from './media.mjs';

const bridge = join(import.meta.dirname, '../../workers/stream-bridge');
const require = createRequire(join(bridge, 'package.json'));
const { KeyPair, decodeSignedTransaction } = require('near-api-js');
const { build } = require('esbuild');
const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = require('miniflare');
const origin = 'http://localhost:3000';
const creator = 'a'.repeat(64);

test('Bridge admits a local creator, verifies a resumed upload and publishes once', { timeout: 20000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'local-stream-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const video = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:size=320x180:duration=1',
        '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']);
    const creators = new Set();
    const signer = KeyPair.fromRandom('ed25519');
    const request = { creator_id: creator, job_id: 'job-1', generation: 1, expected_source_bytes: String(video.length) };
    const job = { ...request, profile_id: 'paid-media-v1', profile_config_sha256: profile.stream.hash, status: 'Authorized',
        upload_public_key: signer.getPublicKey().toString(), upload_key_expires_at_ms: String(Date.now() + 600000) };
    let publication = null, sends = 0, callback, notified, worker;
    const studio = KeyPair.fromRandom('ed25519');
    const device = KeyPair.fromRandom('ed25519');
    const ticket = { ticket_id: 'b'.repeat(64), publication_id: job.job_id, status: 'purchased', device_epoch: 1,
        devices: [{ session_public_key: device.getPublicKey().toString(), expires_at_ms: String(Date.now() + 600000) }] };
    const rpc = async input => {
        const { method, params } = await input.json();
        const block_hash = '1'.repeat(32);
        if (method === 'query' && params.request_type === 'view_access_key') {
            return Response.json({ result: { nonce: sends, block_hash, permission: { FunctionCall: { receiver_id: market.market,
                allowance: '1000000', method_names: ['finalize_publication', 'suspend_sales', 'release_expired', 'mark_watched'] } } } });
        }
        if (method === 'send_tx') {
            const tx = decodeSignedTransaction(Buffer.from(params.signed_tx_base64, 'base64')).transaction;
            const action = tx.actions[0].functionCall;
            if (action.methodName === 'mark_watched') {
                assert.equal(JSON.parse(Buffer.from(action.args).toString()).ticket_id, ticket.ticket_id);
                assert.equal(ticket.status, 'purchased');
                ticket.status = 'watched';
                sends++;
                return Response.json({ result: { status: { SuccessValue: '' } } });
            }
            assert.equal(action.methodName, 'finalize_publication');
            const { submission } = JSON.parse(Buffer.from(action.args).toString());
            publication = { ...submission, publication_id: submission.job_id, published_availability: submission.availability };
            sends++;
            return Response.json({ result: { status: { SuccessValue: '' } } });
        }
        const args = JSON.parse(atob(params.args_base64));
        const value = { get_media_job: job, get_publication: publication, get_ticket: ticket,
            resolve_studio_creator: args.creator_public_key === studio.getPublicKey().toString() ? creator : null,
            is_direct_studio_job: args.job_id === job.job_id, get_governance_state: { bridge_frozen: false },
        }[params.method_name];
        return Response.json({ result: { block_hash, result: [...Buffer.from(JSON.stringify(value))] } });
    };
    const ready = async (name, request) => {
        assert.equal(name, 'bridge');
        callback = request.clone();
        const result = await worker.fetch(request.url, { method: 'POST', headers: request.headers, body: await request.text() });
        notified = await result.clone().json();
        return result;
    };
    const media = await createMedia({ directory, market, origin, keys: { bridge: KeyPair.fromRandom('ed25519') },
        rpc, ready, reader: randomBytes(32).toString('hex'), getCreators: () => creators });
    const bundle = await build({ stdin: { contents: media.entry, resolveDir: join(bridge, 'src') },
        bundle: true, write: false, platform: 'browser', format: 'esm', external: ['cloudflare:workers', 'node:*'],
        banner: { js: "import {createRequire} from 'node:module'; const require=createRequire('file:///index.js');" }, alias: { util: 'node:util' } });
    const mf = new Miniflare({ ...convertV4MiniflareOptions({
        modules: true, script: bundle.outputFiles[0].text, cf: { country: 'US' }, host: '127.0.0.1', port: 0,
        compatibilityDate: '2024-09-23',
        log: new Log(LogLevel.ERROR), ...media.worker,
    }), enableDevRegistry: false });
    t.after(async () => { await mf.dispose(); await media.close(); });
    worker = await mf.getWorker();
    const post = (path, data, headers = {}) => worker.fetch('https://bridge.invalid/v1/' + path, { method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });
    assert.equal((await media.worker.outboundService(new Request('https://other.invalid'))).status, 403);
    const health = await (await worker.fetch('https://bridge.invalid/__health')).json();
    for (const flag of ['newUploadReady', 'streamConfigured', 'operatorMutationEnabled', 'playbackReady']) assert.equal(health[flag], true, flag);
    assert.equal((await (await post('upload-preflight', request)).json()).error, 'admission_closed');
    creators.add(creator);
    assert.equal((await (await post('upload-preflight', request)).json()).available, true);
    assert.equal((await post('upload-preflight', { ...request, expected_source_bytes: '300000000' })).status, 409);
    const { creator_id, ...fields } = request;
    const body = { ...fields, source_type: 'mp4', source_fingerprint_sha256: 'a'.repeat(64),
        profile_id: job.profile_id, profile_config_sha256: job.profile_config_sha256 };
    const envelope = {
        domain: 'youtick.paid-media-livepeer-v1.control', version: '3', method: 'POST', route: '/v1/upload-intents',
        network: 'testnet', contract_id: market.market, account_id: creator_id, resource: 'job:job-1:1',
        session_public_key: job.upload_public_key, origin, device_nonce: randomBytes(32).toString('base64url'),
        expires_at_ms: String(Date.now() + 120000),
        body_sha256: createHash('sha256').update(JSON.stringify(body, Object.keys(body).sort())).digest('hex'),
    };
    const signature = Buffer.from(signer.sign(Buffer.from(Object.values(envelope).join('\n'))).signature).toString('base64');
    const intent = await (await post('upload-intents', { body, envelope }, { 'X-Youtick-Signature': signature })).json();
    assert.equal(intent.error, undefined);
    const url = intent.tus_endpoint.replace('https://upload.cloudflarestream.com', origin + '/__local/stream-upload');
    assert.equal((await media.handle(new Request(url, { method: 'PATCH', headers: { Origin: 'https://other.invalid' } }))).status, 403);
    const tus = (offset, body) => media.handle(new Request(url, { method: body ? 'PATCH' : 'HEAD', body,
        headers: { Origin: origin, 'Tus-Resumable': '1.0.0', 'Upload-Offset': String(offset) } }));
    assert.equal((await tus(0, video.subarray(0, 100))).status, 204);
    assert.equal((await tus(0)).headers.get('Upload-Offset'), '100');
    assert.equal((await tus(0, video)).status, 409);
    assert.equal((await tus(100, video)).status, 413);
    assert.equal((await tus(100, video.subarray(100))).status, 204);
    for (let i = 0; i < 100 && !notified; i++) await delay(60);
    assert.equal(notified?.error, undefined);
    assert.equal(notified?.finalized, true);
    assert.equal((await ready('bridge', callback)).status, 200);
    assert.equal(sends, 1);
    assert.equal(publication.verified_source_bytes, String(video.length));

    const delivery = path => media.handle(new Request(origin + '/__local/stream-delivery/' + path));
    const playback = async () => {
        const request = { network: 'testnet', contract_id: market.market, ticket_id: ticket.ticket_id,
            session_public_key: ticket.devices[0].session_public_key, origin, device_nonce: randomBytes(16).toString('hex'),
            expires_at_ms: String(Date.now() + 120000) };
        const message = ['youtick.market-v2.playback.v1', ...Object.values(request)].join('\n');
        const signature = Buffer.from(device.sign(Buffer.from(message)).signature).toString('base64');
        return worker.fetch('https://bridge.invalid/v3/playback-tokens', { method: 'POST',
            headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ request, signature }) });
    };
    assert.equal((await delivery(publication.playback_id + '/manifest/video.m3u8')).status, 403);
    const nonce = randomBytes(16).toString('hex');
    const expiry = Date.now() + 90000;
    const approval = ['youtick.studio.v1', 'testnet', market.market, 'playback', creator,
        JSON.stringify(['https://bridge.invalid', origin, job.job_id, job.generation, nonce, expiry])].join('\n');
    const preview = () => worker.fetch('https://bridge.invalid/v3/studio-playback-tokens', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ creator, creator_public_key: studio.getPublicKey().toString(), publication: job.job_id,
            generation: job.generation, nonce, expires_at_ms: expiry,
            signature: Buffer.from(studio.sign(Buffer.from(approval)).signature).toString('base64') }),
    });
    const artist = await (await preview()).json();
    assert.equal(artist.error, undefined);
    assert.equal((await delivery(artist.token + '/manifest/video.m3u8')).status, 200);
    assert.equal((await preview()).status, 403);
    assert.equal(ticket.status, 'purchased');
    assert.equal(sends, 1);

    const access = await (await playback()).json();
    assert.equal(access.error, undefined);
    assert.equal(ticket.status, 'watched');
    assert.equal(sends, 2);
    assert.equal((await delivery(access.token + 'bad/manifest/video.m3u8')).status, 403);
    assert.equal((await delivery(access.token + '/manifest/video.m3u8')).status, 200);
    const playlist = await (await delivery(access.token + '/manifest/local.m3u8')).text();
    const path = playlist.match(/^\.\.\/\.\.\/(.+\.mp4\?.+)$/m)?.[1];
    assert.ok(path);
    assert.equal((await delivery(path.split('?')[0])).status, 403);
    assert.equal((await delivery(path + '0')).status, 403);
    assert.equal((await delivery(path)).status, 200);
    ticket.devices[0].expires_at_ms = String(Date.now() - 1);
    assert.equal((await (await playback()).json()).error, 'playback_denied');
    assert.equal(sends, 2);
});
