// Offline NEAR VM only. Run in a disposable directory prepared by check.sh.
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pinnedLab } from '../../apps/web/scripts/viewer-recovery/lab.mjs';

const gate = 'yt-viewer-v3.testnet';
const clientId = '123456789012-example.apps.googleusercontent.com';
const lab = pinnedLab(process.argv[2]);
const load = file => createRequire(import.meta.url)(join(lab, file));
const { worker } = load('src/lab.mjs');
const { meter } = load('src/meter.mjs');
const { mock } = load('tests/mock.mjs');
const { trustedLogin } = load('src/identity.mjs');
const { checkPair, client, G2, encode2, randomScalar, pathFor } = load('src/ckd.mjs');
const { token, roots } = mock();
const issuer = 'https://accounts.google.com';
const now = 1800000000;
const need = value => { if (!value) throw new Error('viewer_gate_check_failed'); };
const root = encode2(G2.BASE.multiply(randomScalar()));
const generate = (id, time) => {
    const { keys } = client(root);
    checkPair(keys);
    const text = JSON.stringify(['youtick.auth.v3', 'testnet', 'isolated-lab', gate, 'ckd-2', 'yt-auth', keys.pk1, keys.pk2]);
    const nonce = createHash('sha256').update(text).digest('base64url');
    const raw = token(nonce, time, { iss: issuer, aud: clientId, azp: clientId, sub: String(id).repeat(21),
        nbf: time - 15, jti: 'synthetic' });
    return { keys, login: trustedLogin(raw, nonce, time, roots, clientId) };
};

const prover = worker();
const vm = await meter('bls');
let phase = 'setup';
try {
    need((await prover.ready).ready && vm.metadata.protocol === 89);
    const first = generate(1, now);
    const { shape, modulus } = first.login;
    const { vk } = await prover.send({ op: 'setup', shape, modulus });
    need(!(await vm.init(vk, true)).valid);
    const init = await vm.init(vk);
    need(init.valid && !(await vm.init(vk)).valid);
    const salts = [randomBytes(32), randomBytes(32)];
    const costs = [];
    let previous;
    for (let i = 0; i < 4; i++) {
        phase = 'request-' + (i + 1);
        const time = now + (i === 3 ? 301 : i);
        const user = i === 2 ? 2 : 1;
        const { keys, login } = i ? generate(user, time) : first;
        const { signature, nonce, hidden, iat, exp } = login;
        const { p, points } = await prover.send({ op: 'prove', signature, nonce, hidden, salt: salts[user - 1].toString('hex') });
        const packet = { p, points, iat, exp, ...keys };
        if (!i) {
            previous = packet;
            need(!(await vm.run(packet, time, true)).valid);
            need(!(await vm.run({ ...packet, pk1: generate(2, time).keys.pk1 }, time)).valid);
            need(!(await vm.run({ ...packet, p: '0'.repeat(64) }, time)).valid);
            need(!(await vm.run(packet, time + 300)).valid);
        }
        need((previous.p === packet.p) === (user === 1));
        const result = await vm.run(packet, time);
        need(result.valid && !result.aborted && result.storage === 0 && isDeepStrictEqual(result.call, { request: {
            domain_id: 2, derivation_path: pathFor(p), app_public_key: { AppPublicKeyPV: keys },
        } }));
        need(!(await vm.run(packet, time)).valid);
        costs.push(result.burnt);
    }
    need(!(await vm.run(previous, now + 301)).valid);
    console.log(JSON.stringify({ scope: 'LOCAL_TEST', accounts: 2, accepted: costs.length, replayDenied: costs.length,
        wasmBytes: vm.metadata.wasmBytes, initialStorage: init.storage, initGas: init.burnt, maxRecoveryGas: Math.max(...costs) }));
} catch {
    console.error('Viewer gate rehearsal failed during ' + phase);
    process.exitCode = 1;
} finally {
    vm.close();
    prover.close();
}
