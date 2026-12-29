// Private viewer-only issuer adapter. No public enrollment, export or reset API.
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { createJwtVerifier } from '../jwt';
import { rotatingLogin } from './google';
import { fingerprint } from './jwks';
import { checkViewerGate } from './gate';
import { enabled, reviewedTestnetProfile, type ViewerProfile } from './profile';
import { accountId, bytes, digest, hex, openSalt, utf8, valid, type Archive, type SaltKeys } from './salt-store';
import type ViewerMpc from './mpc';
import type RecoveryProver from './worker';

interface Env extends SaltKeys {
    SALT_MODE?: string;
    FIXTURE_MODULUS: string;
    CALLER_PUBLIC: string;
    ACCOUNTS: DurableObjectNamespace<ViewerSalt>;
    ARCHIVE: Archive;
    MPC?: Pick<ViewerMpc, 'recover'>;
    PROVER: Pick<RecoveryProver, 'prove'>;
}

interface Operation {
    action: 'enroll' | 'recover';
    approval: string;
    token: string;
    pk1: string;
    pk2: string;
}

// Pinned to the direct Google layout and challenge in the offline viewer lab.
// This is a separate protocol from the classic ckd-gate sign-in.
const issuer = 'https://accounts.google.com';
const fixture = { clientId: '123456789012-example.apps.googleusercontent.com', gate: 'yt-salt-261227.testnet' };
const encode = (value: string) => btoa(value).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const header = encode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'fixture' }));
const denied = (): never => { throw new Error('recovery_unavailable'); };

async function verified(input: Operation, env: Env, profile: ViewerProfile | null) {
    const { gate, clientId } = profile ?? fixture;
    if (!input || Object.keys(input).sort().join() !== 'action,approval,pk1,pk2,token'
        || (input.action !== 'enroll' && input.action !== 'recover')
        || typeof input.token !== 'string' || input.token.length > 7168
        || typeof input.pk1 !== 'string' || !/^bls12381g1:[1-9A-HJ-NP-Za-km-z]{60,70}$/.test(input.pk1)
        || typeof input.pk2 !== 'string' || !/^bls12381g2:[1-9A-HJ-NP-Za-km-z]{120,135}$/.test(input.pk2)) return denied();
    const { pk1, pk2, token } = input;
    // The existing ZK transcript binds the recipient. Bind the operation
    // separately, so a missing recovery cannot be converted to enrollment.
    const command = ['youtick.viewer-salt.intent.v1', 'testnet', gate, input.action, pk1, pk2, token];
    const signer = await crypto.subtle.importKey('raw', bytes(env.CALLER_PUBLIC, 32), 'Ed25519', false, ['verify']);
    if (!await crypto.subtle.verify('Ed25519', signer, bytes(input.approval, 64), utf8(JSON.stringify(command)))) return denied();
    const challenge = JSON.stringify(['youtick.auth.v3', 'testnet', 'isolated-lab', gate, 'ckd-2', 'yt-auth', pk1, pk2]);
    const nonce = encode(String.fromCharCode(...await digest(utf8(challenge))));
    if (profile) return rotatingLogin(profile, token, nonce, await checkViewerGate(profile));
    const modulus = env.FIXTURE_MODULUS;
    if (env.SALT_MODE !== 'LOCAL_TEST' || typeof modulus !== 'string' || !/^[A-Za-z0-9_-]{342}$/.test(modulus)) return denied();
    // Only the local issuer's pinned public modulus. No runtime discovery or external fetch.
    const verify = createJwtVerifier({ issuer, clientId, fetch: async () => Response.json({
        keys: [{ kid: 'fixture', kty: 'RSA', n: modulus, e: 'AQAB', alg: 'RS256', use: 'sig' }],
    }) });
    const identity = await verify(token);
    const { sub, iat, exp } = identity;
    const now = Math.floor(Date.now() / 1000);
    if (identity.nonce !== nonce || !/^[0-9]{21}$/.test(sub) || !iat || !Number.isSafeInteger(iat)
        || iat > now || iat <= now - 300 || exp <= now + 120) return denied();
    const [head, payload, signature] = token.split('.');
    const { nbf } = JSON.parse(atob(payload.replaceAll('-', '+').replaceAll('_', '/')));
    const sid = 'simulated-oidc-session', jti = 'synthetic';
    const expected = { iss: issuer, sub, aud: clientId, iat, exp, sid, nonce, azp: clientId, nbf, jti };
    if (head !== header || payload !== encode(JSON.stringify(expected)) || !Number.isSafeInteger(nbf) || nbf > iat
        || ![iat, exp, nbf].every(t => /^[1-9][0-9]{9}$/.test(String(t)))
        || !/^[A-Za-z0-9_-]{341}[AQgw]$/.test(signature)) return denied();
    return { nonce, signature, hidden: { sub, iat: String(iat), exp: String(exp), nbf: String(nbf), sid, jti } };
}

export class ViewerSalt extends DurableObject<Env> {
    async open(action: Operation['action'], used: string, until: number) {
        return this.ctx.blockConcurrencyWhile(async () => {
            const id = this.ctx.id.name;
            const now = Date.now();
            if (!enabled(this.env.SALT_MODE) || !valid(id, 64) || !valid(used, 64)
                || !Number.isSafeInteger(until) || now >= until || until > now + 300_000
                || (action !== 'enroll' && action !== 'recover')) return null;
            const db = this.ctx.storage;
            const recent = (await db.get<{ hash: string; until: number }[]>('recent') ?? []).filter(row => row.until > now);
            if (recent.length >= 64 || recent.some(row => row.hash === used)) return null;
            // A failed or ambiguous request consumes the nonce as well.
            await db.put('recent', [...recent, { hash: used, until }]);
            try {
                return await openSalt(db, this.env.ARCHIVE, this.env, id, action);
            } catch {
                return null;
            }
        });
    }
}

export default class ViewerSaltService extends WorkerEntrypoint<Env> {
    async fetch() { return new Response(null, { status: 404 }); }

    async prove(input: Operation) {
        if (!enabled(this.env.SALT_MODE) || (this.env.SALT_MODE === 'TESTNET' && !this.env.MPC)) return null;
        let salt: Uint8Array | null = null;
        try {
            const profile = this.env.SALT_MODE === 'TESTNET' ? reviewedTestnetProfile() : null;
            const { gate, clientId } = profile ?? fixture;
            const prefix = 'yt/auth/v3|' + issuer + '|' + clientId + '|google-direct|';
            const scope = JSON.stringify(['youtick.viewer-salt.v1', 'testnet', gate, prefix]);
            const job = await verified(input, this.env, profile);
            const id = await accountId(this.env, scope, job.hidden.sub);
            const until = Math.min(Number(job.hidden.iat) + 300, Number(job.hidden.exp) - 120) * 1000;
            const used = hex(await digest(utf8(job.nonce)));
            salt = await this.env.ACCOUNTS.getByName(id).open(input.action, used, until);
            if (!salt || salt.length !== 32 || Date.now() >= until) return null;
            const tag = utf8(prefix + job.hidden.sub);
            const value = new Uint8Array(tag.length + salt.length);
            value.set(tag);
            value.set(salt, tag.length);
            const expected = hex(await digest(value));
            value.fill(0);
            const result = await this.env.PROVER.prove({ op: 'prove', ...job, salt: hex(salt) });
            if (!result || result.p !== expected || Date.now() >= until) return null;
            if (!profile) return { p: result.p, points: result.points };
            if (!('kid' in job) || !this.env.MPC) return null;
            // Clear the salt before waiting for final NEAR receipts.
            salt.fill(0);
            return await this.env.MPC.recover({ p: result.p, points: result.points,
                keyHash: await fingerprint(job.kid, job.modulus), iat: Number(job.hidden.iat),
                exp: Number(job.hidden.exp), pk1: input.pk1, pk2: input.pk2 });
        } catch {
            return null;
        } finally {
            salt?.fill(0);
        }
    }
}
