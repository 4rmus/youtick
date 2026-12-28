// LOCAL_TEST only. Shared synthetic issuer and public setup. The unchanged
// two-use lab verifier has a separate VM state for each disposable identity.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const need = value => { if (!value) throw new Error('invalid_proof_fixture'); };
const now = () => Math.floor(Date.now() / 1000);

export async function proofPool(load, sample, width) {
    const { worker } = await load('src/lab.mjs');
    const { meter } = await load('src/meter.mjs');
    const { G1, G2, encode1, encode2, checkPair, appPoint, pathFor, randomScalar, challenge } = await load('src/ckd.mjs');
    const secret = randomScalar();
    const root = G2.BASE.multiply(secret);
    const directory = mkdtempSync(join(tmpdir(), 'youtick-parameters-'));
    const workers = [];
    const records = new Map();
    const used = new Set();
    const busy = new Set();
    const stats = [];
    const setupStart = performance.now();
    const close = () => {
        for (const item of workers) item.close();
        for (const { vm, salt } of records.values()) {
            vm.close();
            salt.fill(0);
        }
        records.clear();
        rmSync(directory, { recursive: true, force: true });
    };
    try {
        mkdirSync(join(directory, 'out'));
        const { shape, modulus } = sample;
        const prep = spawnSync(join(process.cwd(), 'out/prover'), ['prepare'], {
            cwd: directory, env: { GOMAXPROCS: '6', GOMEMLIMIT: '6GiB' }, encoding: 'utf8', timeout: 300_000,
            input: JSON.stringify({ op: 'prepare', shape, modulus }) + '\n',
        });
        need(prep.status === 0);
        const pin = JSON.parse(prep.stdout).digest;
        const prepared = performance.now();
        for (let i = 0; i < width; i++) workers.push(worker(pin, directory));
        const setups = await Promise.all(workers.map(w => w.ready));
        const vk = setups[0].vk;
        need(setups.every(value => value.vk === vk && value.modulus === modulus));
        const ready = performance.now();
        const setup = { prepareMs: Math.round(prepared - setupStart), restoreMs: Math.round(ready - prepared) };

        async function issue(slot, identity, keys, recovery) {
            const { signature, nonce, hidden, iat, exp } = identity;
            need(!busy.has(slot) && workers[slot] && !used.has(nonce) && nonce === challenge(keys));
            need(isDeepStrictEqual(identity.shape, shape) && identity.modulus === modulus);
            need(iat >= now() - 300 && iat <= now() && exp > now() + 120);
            used.add(nonce);
            busy.add(slot);
            try {
                if (!recovery) {
                    need(!records.has(hidden.sub));
                    const vm = await meter('bls');
                    records.set(hidden.sub, { vm, salt: randomBytes(32) });
                    need((await vm.init(vk)).valid);
                }
                const record = records.get(hidden.sub);
                need(record && Boolean(record.p) === recovery);
                const started = performance.now();
                const { p, points } = await workers[slot].send({ op: 'prove', signature, nonce, hidden,
                    salt: record.salt.toString('hex') });
                const proved = performance.now();
                need(!record.p || record.p === p);
                const { pk1, pk2 } = keys;
                const path = pathFor(p);
                const result = await record.vm.run({ p, points, iat, exp, pk1, pk2 }, now());
                need(result.valid && !result.aborted && isDeepStrictEqual(result.call, { request: {
                    domain_id: 2, derivation_path: path, app_public_key: { AppPublicKeyPV: { pk1, pk2 } },
                } }));
                // Same disposable MPC encryption fixture as the lab, one root for everyone.
                const y = randomScalar();
                const reply = { p, big_y: encode1(G1.BASE.multiply(y)),
                    big_c: encode1(appPoint(root, path).multiply(secret).add(checkPair(keys).multiply(y))) };
                need(iat >= now() - 300 && exp > now() + 30);
                record.p = p;
                if (recovery) record.vm.close();
                stats.push({ started, proved, finished: performance.now() });
                return reply;
            } finally { busy.delete(slot); }
        }
        return { root: encode2(root), issue, setup, stats, close };
    } catch (error) {
        close();
        throw error;
    }
}
