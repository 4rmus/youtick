// LOCAL_TEST only. Shared synthetic issuer and public setup. The unchanged
// two-use lab verifier has a separate VM state for each disposable identity.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const need = value => { if (!value) throw new Error('invalid_proof_fixture'); };
const now = () => Math.floor(Date.now() / 1000);

export async function proofPool(load, sample, width, openQueue) {
    const { worker } = await load('src/lab.mjs');
    const { meter } = await load('src/meter.mjs');
    const { G1, G2, encode1, encode2, checkPair, appPoint, pathFor, randomScalar, challenge, client, gate } = await load('src/ckd.mjs');
    const secret = randomScalar();
    const root = G2.BASE.multiply(secret);
    const directory = mkdtempSync(join(tmpdir(), 'youtick-parameters-'));
    const workers = [];
    const records = new Map();
    const used = new Set();
    const busy = new Set();
    const stats = [];
    let queue;
    const setupStart = performance.now();
    const close = () => {
        for (const item of workers) item.close();
        for (const { vm, salt } of records.values()) {
            vm?.close();
            salt?.fill(0);
        }
        records.clear();
        rmSync(directory, { recursive: true, force: true });
        return queue?.close();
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
        if (openQueue) {
            queue = await openQueue(workers, modulus);
            need(typeof queue?.prove === 'function' && typeof queue.close === 'function');
        }
        const ready = performance.now();
        const setup = { prepareMs: Math.round(prepared - setupStart), restoreMs: Math.round(ready - prepared) };

        function encrypt(p, keys) {
            const y = randomScalar();
            return { p, big_y: encode1(G1.BASE.multiply(y)),
                big_c: encode1(appPoint(root, pathFor(p)).multiply(secret).add(checkPair(keys).multiply(y))) };
        }

        async function verify(vm, statement, at) {
            const { p, pk1, pk2 } = statement;
            const result = await vm.run(statement, at);
            need(result.valid && !result.aborted && isDeepStrictEqual(result.call, { request: {
                domain_id: 2, derivation_path: pathFor(p), app_public_key: { AppPublicKeyPV: { pk1, pk2 } },
            } }));
        }

        // The mixed playback test starts with paid tickets. Seed only new synthetic
        // identities and expose only public ticket fields. Every subsequent open
        // still needs a fresh signed login, proof and VM check against the same p.
        function purchasedFixture(sub) {
            need(!queue && /^[0-9]{21}$/.test(sub) && shape.googleClient && !records.has(sub));
            const salt = randomBytes(32);
            const scope = 'yt/auth/v3|https://accounts.google.com|' + shape.googleClient + '|google-direct|';
            const p = createHash('sha256').update(scope + sub).update(salt).digest('hex');
            const recipient = client(encode2(root));
            const { id, publicKey } = recipient.open(p, { gate, path: pathFor(p), ...encrypt(p, recipient.keys) })(3);
            records.set(sub, { salt, p });
            return { ticket_id: id, ticket_public_key: 'ed25519:' + publicKey };
        }

        async function issue(slot, identity, keys, recovery, token) {
            const { signature, nonce, hidden, iat, exp } = identity;
            need(!busy.has(slot) && workers[slot] && !used.has(nonce) && nonce === challenge(keys));
            need(isDeepStrictEqual(identity.shape, shape) && identity.modulus === modulus);
            need(iat >= now() - 300 && iat <= now() && exp > now() + 120);
            used.add(nonce);
            busy.add(slot);
            try {
                if (!recovery) {
                    need(!records.has(hidden.sub));
                    // In shared mode the independent service alone manages the salt.
                    records.set(hidden.sub, queue ? {} : { salt: randomBytes(32) });
                }
                const record = records.get(hidden.sub);
                need(record && Boolean(record.p) === recovery && !record.claimed);
                if (recovery) record.claimed = true;
                if (!record.vm) {
                    record.vm = await meter('bls');
                    need((await record.vm.init(vk)).valid);
                    // Rebuild only the disposable VM's first-use state from the
                    // already verified public enrollment. No second MPC request.
                    if (queue && recovery) {
                        need(record.enrollment?.statement.p === record.p);
                        await verify(record.vm, record.enrollment.statement, record.enrollment.at);
                        delete record.enrollment;
                    }
                }
                const started = performance.now();
                const proof = queue
                    ? await queue.prove({ action: recovery ? 'recover' : 'enroll', token, pk1: keys.pk1, pk2: keys.pk2 })
                    : await workers[slot].send({ op: 'prove', signature, nonce, hidden, salt: record.salt.toString('hex') });
                need(proof);
                const { p, points } = proof;
                const proved = performance.now();
                need(!record.p || record.p === p);
                const statement = { p, points, iat, exp, pk1: keys.pk1, pk2: keys.pk2 };
                const at = now();
                await verify(record.vm, statement, at);
                // Same disposable MPC encryption fixture as the lab, one root for everyone.
                const reply = encrypt(p, keys);
                need(iat >= now() - 300 && exp > now() + 30);
                record.p = p;
                // Avoid keeping up to 1,000 verifier processes alive during setup.
                if (queue && !recovery) record.enrollment = { statement, at };
                if (recovery || queue) {
                    record.vm.close();
                    record.vm = undefined;
                    record.salt?.fill(0);
                }
                stats.push({ started, proved, finished: performance.now() });
                return reply;
            } finally { busy.delete(slot); }
        }
        return { root: encode2(root), purchasedFixture, issue, setup, stats, close };
    } catch (error) {
        await close();
        throw error;
    }
}
