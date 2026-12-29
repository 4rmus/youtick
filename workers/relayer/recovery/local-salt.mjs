// Ephemeral fixtures only. No environment files, credentials or hosted identities.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// The independent recovery driver authorizes a specific operation before it
// crosses the service boundary. Never give this authority to the Salt Worker.
export function localAuthority() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return {
        signer: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex'),
        authorize({ action, pk1, pk2, token }) {
            const command = ['youtick.viewer-salt.intent.v1', 'testnet', 'yt-salt-261227.testnet', action, pk1, pk2, token];
            const approval = sign(null, Buffer.from(JSON.stringify(command)), privateKey).toString('hex');
            return { action, pk1, pk2, token, approval };
        },
    };
}

export function saltBindings(modulus, signer) {
    const index = randomBytes(32);
    return {
        SALT_MODE: 'LOCAL_TEST', FIXTURE_MODULUS: modulus, CALLER_PUBLIC: signer,
        SALT_INDEX_KEY: index.toString('hex'), SALT_INDEX_PIN: createHash('sha256').update(index).digest('hex'),
        SALT_PRIMARY_KEY: randomBytes(32).toString('hex'), SALT_BACKUP_KEY: randomBytes(32).toString('hex'),
    };
}

export async function saltWorker(name, bindings) {
    const file = new URL('./' + name + '/wrangler.json', import.meta.url);
    const config = JSON.parse(readFileSync(file, 'utf8'));
    const bundle = await build({
        bundle: true, write: false, platform: 'browser', format: 'esm', external: ['cloudflare:workers'],
        entryPoints: [fileURLToPath(new URL(config.main, file))],
    });
    return {
        name: config.name, modules: true, script: bundle.outputFiles[0].text, compatibilityDate: config.compatibility_date,
        bindings, outboundService: () => new Response(null, { status: 403 }),
        durableObjects: Object.fromEntries(config.durable_objects.bindings.map(b => [b.name, { className: b.class_name, useSQLite: true }])),
        serviceBindings: Object.fromEntries((config.services ?? []).filter(b => b.binding !== 'MPC').map(s => [s.binding, s.service])),
    };
}
