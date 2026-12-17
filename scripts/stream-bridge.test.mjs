import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BRIDGE, sanitizeBridgeConfig } from './v2-testnet-bridge-release.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('the Stream source migration keeps the deployed operator object and drops retired provider settings', () => {
    assert.equal(BRIDGE.dir, 'workers/stream-bridge');
    assert.equal(BRIDGE.worker, 'youtick-livepeer-bridge-v2-testnet');
    const config = sanitizeBridgeConfig(read(BRIDGE.dir + '/wrangler.toml'), {
        mode: 'closed', d1Id: '0123abcd-4567-89ef-0123-456789abcdef',
    });
    assert.match(config, /name = "STREAM_CONTROL"\nclass_name = "LivepeerControl"/);
    assert.match(config, /tag = "v1"\nnew_sqlite_classes = \["LivepeerControl"\]/);
    assert.match(config, /NEAR_OPERATOR_KEY_EPOCH = "2"/);
    assert.doesNotMatch(config, /LIVEPEER_|\[\[queues\.|youtick-livepeer-events/);
    assert.match(read(BRIDGE.dir + '/src/index.ts'), /StreamControl as LivepeerControl/);
});

test('active media code has no retired SDK, API endpoint or provider configuration', () => {
    const paths = execFileSync('git', ['ls-files', '-z', '--', 'apps/web', 'workers', 'protocol', 'read-model', 'scripts'], { cwd, encoding: 'utf8' });
    assert.ok(paths.includes('workers/stream-bridge/src/index.ts'));
    const findings = [];
    for (const path of paths.split('\0')) {
        if (/(?:^|\/)(?:\.env|\.dev\.vars)/.test(path)) continue;
        if (!/\.(?:[cm]?[jt]sx?|json|toml)$/.test(path) || /(?:^|\/)(?:__tests__|fixtures)\/|\.(?:test|spec)\./.test(path)) continue;
        const text = read(path);
        if (/@livepeer\/|\blivepeer(?:cdn)?\.(?:com|studio|org|net)\b|\blp-playback\b|["']livepeer["']/i.test(text)) findings.push(path);
        if (/^(?:workers\/stream-bridge\/src|apps\/web\/(?:lib|app|components))\//.test(path)
            && /\bLIVEPEER_|\blivepeer_[a-z]/.test(text)) findings.push(path);
    }
    assert.deepEqual(findings, []);
});

test('the protected operations share one credential source and the current Bridge origin', () => {
    const source = 'secrets.V2_LIVEPEER_PAID_MEDIA_OPERATOR_TOKEN';
    for (const [file, name] of [
        ['deploy-v2-testnet-bridge', 'MEDIA_OPERATOR_TOKEN'],
        ['check-v2-testnet-queues', 'OPERATOR_TOKEN'],
        ['reconcile-v2-testnet-outbox', 'OPERATOR_TOKEN'],
    ]) {
        const workflow = read('.github/workflows/' + file + '.yml');
        assert.ok(workflow.includes(name + ': ${{ ' + source + ' }}'), file);
    }
    for (const file of ['check-v2-testnet-queues', 'reconcile-v2-testnet-outbox', 'preview-v2']) {
        assert.match(read('scripts/' + file + '.mjs'), /bridgeHost\(\)/);
    }
});

test('only the incumbent is a release target while the new namespace is isolated', () => {
    const config = read(BRIDGE.dir + '/wrangler.candidate.toml');
    assert.match(config, /^name = "youtick-stream-bridge-v2-testnet"$/m);
    assert.match(config, /^class_name = "StreamControl"$/m);
    assert.match(config, /^new_sqlite_classes = \["StreamControl"\]$/m);
    assert.match(config, /^workers_dev = false$/m);
    assert.match(config, /^preview_urls = false$/m);
    assert.doesNotMatch(config, /livepeer|(?:enabled\s*=\s*"true"|\[triggers\]|\[\[queues|\[\[d1_databases|^routes?\s*=|_TOKEN|_SECRET|_PRIVATE_KEY)/im);
    assert.doesNotMatch(read('.github/workflows/deploy-v2-testnet-bridge.yml'), /candidate\.toml|youtick-stream-bridge-v2-testnet/);
    assert.match(read('.github/workflows/ci.yml'), /wrangler deploy --dry-run --config wrangler\.candidate\.toml/);
});
