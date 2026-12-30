import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { localClient, startWeb } from '../web.mjs';

const origin = 'http://localhost:3000';

function browser() {
    const window = { fetch: async target => target };
    class XMLHttpRequest {
        open(method, url) { return [method, url]; }
    }
    runInNewContext(localClient, { location: new URL(origin), window, document: { addEventListener() {} },
        URL, Request, XMLHttpRequest });
    return { fetch: window.fetch, xhr: new XMLHttpRequest() };
}

test('routes the simulated APIs, Stream upload and delivery only through the local proxy', async () => {
    const { fetch, xhr } = browser();
    assert.equal(await fetch('/api/near-rpc'), origin + '/api/near-rpc');
    for (const service of ['relay', 'pay', 'bridge', 'catalog']) {
        assert.equal(await fetch('https://' + service + '.invalid/v1/test?x=1'),
            origin + '/__local/' + service + '/v1/test?x=1');
    }
    const request = await fetch(new Request('https://pay.invalid/order', { method: 'POST', body: 'test' }));
    assert.equal(request.url, origin + '/__local/pay/order');
    assert.equal(request.method, 'POST');
    assert.equal(await request.text(), 'test');
    assert.deepEqual(xhr.open('PATCH', 'https://upload.cloudflarestream.com/video?x=1'),
        ['PATCH', origin + '/__local/stream-upload/video?x=1']);
    const playlist = 'https://customer-localtestnet.cloudflarestream.com/example/manifest/video.m3u8';
    assert.deepEqual(xhr.open('GET', playlist), ['GET', origin + '/__local/stream-delivery/example/manifest/video.m3u8']);
    assert.equal(xhr.responseURL, playlist);
});

test('refuses nonlocal destinations, userinfo and lookalike hosts before transport', async () => {
    const { fetch, xhr } = browser();
    for (const target of ['//example.invalid', 'http://localhost:8000', 'https://relay.invalid.example.invalid',
        'http://bridge.invalid', 'https://user@relay.invalid', 'https://upload.cloudflarestream.com.example.invalid']) {
        await assert.rejects(fetch(target), /External requests disabled/);
        assert.throws(() => xhr.open('GET', target), /External requests disabled/);
    }
    await assert.rejects(startWeb({ origin: 'https://example.invalid', port: 3011 }), /Invalid local/);
});

test('Next TCP guard rejects off-host connections before DNS resolution', () => {
    class Socket {
        connect() { return 'local'; }
    }
    runInNewContext(readFileSync(new URL('./loopback.cjs', import.meta.url), 'utf8'), { require: () => ({ Socket }) });
    const socket = new Socket();
    assert.equal(socket.connect([{ host: '127.0.0.1' }]), 'local');
    assert.throws(() => socket.connect({ host: 'example.invalid' }), /External requests disabled/);
    assert.throws(() => socket.connect(443, '192.0.2.1'), /External requests disabled/);
});
