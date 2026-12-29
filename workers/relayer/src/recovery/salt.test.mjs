import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { localProver } from '../../recovery/local.mjs';
import { localAuthority, saltBindings } from '../../recovery/local-salt.mjs';
import { proofEndpoint } from '../../recovery/container.mjs';

const client = '123456789012-example.apps.googleusercontent.com';
const google = 'https://accounts.google.com';
const alice = '1'.repeat(21), bob = '2'.repeat(21);
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const modulus = publicKey.export({ format: 'jwk' }).n;
const caller = localAuthority();
const config = () => saltBindings(modulus, caller.signer);
const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
function login(action, sub, overrides = {}) {
    const pk1 = 'bls12381g1:' + randomBytes(33).toString('hex').replaceAll('0', '1');
    const pk2 = 'bls12381g2:' + randomBytes(66).toString('hex').replaceAll('0', '1');
    const nonce = createHash('sha256').update(JSON.stringify([
        'youtick.auth.v3', 'testnet', 'isolated-lab', 'yt-salt-261227.testnet', 'ckd-2', 'yt-auth', pk1, pk2,
    ])).digest('base64url');
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: google, sub, aud: client, iat: now, exp: now + 36000,
        sid: 'simulated-oidc-session', nonce, azp: client, nbf: now - 15, jti: 'synthetic', ...overrides };
    const signed = encode({ alg: 'RS256', typ: 'JWT', kid: 'fixture' }) + '.' + encode(claims);
    return caller.authorize({ action, pk1, pk2,
        token: signed + '.' + sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url') });
}

let runtime, dir, calls;
async function start(bindings = config(), corrupt = false) {
    calls = 0;
    const port = proofEndpoint(async ({ hidden, salt }) => {
        calls++;
        const p = createHash('sha256').update('yt/auth/v3|' + google + '|' + client + '|google-direct|' + hidden.sub)
            .update(Buffer.from(salt, 'hex')).digest('hex');
        return { p: corrupt ? '0'.repeat(64) : p, points: 'b'.repeat(1152) };
    });
    runtime = await localProver(req => port(req), 'LOCAL_TEST', { bindings, persist: dir });
    return runtime.worker;
}
afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
});

it('serializes first enrollment, isolates accounts and consumes each login once', async () => {
    const worker = await start();
    expect(await worker.prove(login('recover', bob))).toBeNull();
    expect(calls).toBe(0);
    const [a, again, b] = await Promise.all([alice, alice, bob].map(sub => worker.prove(login('enroll', sub))));
    expect(Object.keys(a).sort()).toEqual(['p', 'points']);
    expect(a.p === again.p && b.p !== a.p).toBe(true);
    const fresh = login('recover', alice);
    const results = await Promise.all([worker.prove(fresh), worker.prove(fresh)]);
    expect(results.filter(Boolean).length).toBe(1);
    expect(results.find(Boolean).p === a.p).toBe(true);
    expect(await worker.prove({ ...fresh, action: 'enroll' })).toBeNull();
    expect((await worker.prove(login('recover', bob))).p === b.p).toBe(true);
    expect(calls).toBe(5);
});

it('retains account bindings and replay protection across a workerd restart', async () => {
    dir = mkdtempSync(join(tmpdir(), 'youtick-salt-'));
    const bindings = config();
    let worker = await start(bindings);
    const original = login('enroll', alice);
    const enrolled = await worker.prove(original);
    expect(Boolean(enrolled)).toBe(true);
    await runtime.close();
    worker = await start({ ...bindings, SALT_BACKUP_KEY: randomBytes(32).toString('hex') });
    expect(await worker.prove(login('enroll', alice))).toBeNull();
    expect(calls).toBe(0);
    await runtime.close();
    worker = await start(bindings);
    expect(await worker.prove(original)).toBeNull();
    const opened = await worker.prove(login('recover', alice));
    expect(opened?.p === enrolled.p).toBe(true);
    expect(await worker.prove(login('recover', bob))).toBeNull();
});

it('denies invalid login, audience, timing, claim layout and recipient before dispatch', async () => {
    const worker = await start();
    const now = Math.floor(Date.now() / 1000);
    const valid = login('enroll', alice);
    const parts = valid.token.split('.');
    parts[2] = randomBytes(256).toString('base64url');
    expect(await worker.prove(caller.authorize({ ...valid, token: parts.join('.') }))).toBeNull();
    for (const change of [{ iss: 'https://invalid.test' }, { aud: 'other' }, { azp: 'other' },
        { iat: now - 360 }, { exp: now + 50 }, { nonce: 'n'.repeat(43) }, { email: 'unexpected' }]) {
        expect(await worker.prove(login('enroll', alice, change))).toBeNull();
    }
    for (const change of [{ token: valid.token.slice(0, -4) }, { action: 'reset' },
        { pk1: login('enroll', bob).pk1 }, { sub: bob }, { salt: '0'.repeat(64) }]) {
        expect(await worker.prove({ ...valid, ...change })).toBeNull();
    }
    expect(await worker.prove(login('recover', alice))).toBeNull();
    expect(calls).toBe(0);
});

it('preserves all 100 account mappings when two bursts arrive in reverse order', async () => {
    const worker = await start();
    const subjects = Array.from({ length: 100 }, (_, i) => String(100000000000000000000n + BigInt(i)));
    const enroll = await Promise.all(subjects.map(sub => worker.prove(login('enroll', sub))));
    expect(enroll.every(Boolean)).toBe(true);
    expect(new Set(enroll.map(row => row.p)).size).toBe(subjects.length);
    const recover = await Promise.all(subjects.reverse().map(sub => worker.prove(login('recover', sub))));
    expect(recover.reverse().every((row, i) => row?.p === enroll[i].p)).toBe(true);
    expect(calls).toBe(200);
}, 15_000);

it('refuses misbound proof output and does not retry the same login', async () => {
    const worker = await start(config(), true);
    const original = login('enroll', alice);
    expect(await worker.prove(original)).toBeNull();
    expect(await worker.prove(original)).toBeNull();
    expect(calls).toBe(1);
});

it.each(['off', 'TESTNET'])('denies public enrollment and fallback without a reviewed profile in %s', async mode => {
    const worker = await start({ ...config(), SALT_MODE: mode });
    expect((await worker.fetch('https://local.invalid/enroll', { method: 'POST' })).status).toBe(404);
    expect(await worker.prove(login('enroll', alice))).toBeNull();
    expect(calls).toBe(0);
});

it('binds an approved action independently from the signed recipient', async () => {
    const worker = await start();
    const missing = login('recover', alice);
    expect(await worker.prove({ ...missing, action: 'enroll' })).toBeNull();
    expect(await worker.prove(localAuthority().authorize({ ...missing, action: 'enroll' }))).toBeNull();
    const other = login('enroll', bob);
    expect(await worker.prove(caller.authorize({ ...other, pk1: missing.pk1 }))).toBeNull();
    expect(await worker.prove(missing)).toBeNull();
    expect(await worker.prove(caller.authorize({ ...missing, action: 'enroll' }))).toBeNull();
    expect(calls).toBe(0);
});
