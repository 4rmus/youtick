import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BRIDGE, sanitizeBridgeConfig } from './v2-testnet-bridge-release.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('V2 transfers the original SQLite namespace to the Stream Bridge and removes the incident write path', () => {
    assert.equal(BRIDGE.dir, 'workers/stream-bridge');
    assert.equal(BRIDGE.worker, 'youtick-stream-bridge-v2-testnet');
    const config = sanitizeBridgeConfig(read(BRIDGE.dir + '/wrangler.toml'), {
        mode: 'closed', transfer: true, streamEnabled: true, d1Id: '0123abcd-4567-89ef-0123-456789abcdef',
    });
    assert.match(config, /^name = "youtick-stream-bridge-v2-testnet"$/m);
    assert.match(config, /name = "STREAM_CONTROL"\nclass_name = "StreamControl"/);
    assert.match(config, /tag = "stream-transfer-261217"/);
    assert.ok(config.includes('transferred_classes = [{ from = "LivepeerControl", from_script = "youtick-livepeer-bridge-v2-testnet", to = "StreamControl" }]'));
    assert.match(config, /NEAR_OPERATOR_KEY_EPOCH = "2"/);
    assert.match(config, /^crons = \[\]$/m);
    assert.doesNotMatch(config, /new_sqlite_classes|\[\[queues\.|deleted_classes|renamed_classes/i);
    assert.doesNotMatch(read(BRIDGE.dir + '/src/index.ts'), /LivepeerControl|operator-reconciliation/);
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
    ]) {
        const workflow = read('.github/workflows/' + file + '.yml');
        assert.ok(workflow.includes(name + ': ${{ ' + source + ' }}'), file);
    }
    for (const file of ['check-v2-testnet-queues', 'preview-v2']) {
        assert.match(read('scripts/' + file + '.mjs'), /bridgeHost\(\)/);
    }
});

test('the closed site alias and the inert Worker remain isolated from the new bundle', () => {
    const release = read('.github/workflows/deploy-v2-testnet-bridge.yml');
    assert.match(release, /--dry-run --cwd workers\/stream-bridge --outdir/);
    assert.doesNotMatch(release, /src\/preview|candidate\.toml/);
    assert.match(read('.github/workflows/deploy-preview.yml'), /wrangler deploy src\/preview\/index\.ts/);
    assert.match(read('.github/workflows/ci.yml'), /--dry-run --no-bundle --config retired\/wrangler\.toml/);
    assert.doesNotMatch(read(BRIDGE.dir + '/retired/index.js'), /import |fetch\(['"]https?:|\.storage\.(?:get|put|delete)\(/);
});
