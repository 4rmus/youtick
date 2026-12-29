// Private, separately bound Worker. Never export from the relayer or attach
// relayer credentials. The caller must independently verify every result.
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { MAX_DEMAND, MAX_PROVERS, ProofQueue } from './queue';
import { modulusBytes } from './jwks';
import { matchesLayout } from './google';
import { enabled as modeEnabled, reviewedTestnetProfile } from './profile';

interface Env {
    RECOVERY_MODE?: string;
    RECOVERY_QUEUE: DurableObjectNamespace<RecoveryQueue>;
    RECOVERY_PROVERS: DurableObjectNamespace<ProofLane>;
}

interface Witness {
    op: 'prove';
    kid?: string;
    modulus?: string;
    nonce: string;
    signature: string;
    salt: string;
    hidden: Record<string, string>;
}

interface Proof { p: string; points: string }

const enabled = (env: Env) => modeEnabled(env.RECOVERY_MODE);
const hex = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const MAX_WAIT_MS = 120_000;
const FRESH_MS = 300_000;

// The trusted caller has checked the signed login, consent and CKD recipient.
// Only Google public key material travels with a dynamic proof. Layout, VK and RPC endpoints stay pinned.
function deadline(input: Witness, now: number, env: Env) {
    const h = input.hidden;
    const dynamic = env.RECOVERY_MODE !== 'LOCAL_TEST' || Object.hasOwn(input, 'kid');
    const fields = !dynamic ? 'hidden,nonce,op,salt,signature' : 'hidden,kid,modulus,nonce,op,salt,signature';
    if (input.op !== 'prove' || Object.keys(input).sort().join() !== fields
        || !hex(input.salt) || typeof input.nonce !== 'string' || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(input.nonce)
        || typeof input.signature !== 'string' || !/^[A-Za-z0-9_-]{341}[AQgw]$/.test(input.signature)) return 0;
    if (dynamic) {
        if (typeof input.kid !== 'string' || !/^[0-9a-f]{40}$/.test(input.kid) || typeof input.modulus !== 'string') return 0;
        modulusBytes(input.modulus);
    }
    if (env.RECOVERY_MODE === 'LOCAL_TEST') {
        if (Object.keys(h).sort().join() !== 'exp,iat,jti,nbf,sid,sub' || h.sid !== 'simulated-oidc-session'
            || h.jti !== 'synthetic' || typeof h.sub !== 'string' || !/^[0-9]{21}$/.test(h.sub)
            || ![h.iat, h.exp, h.nbf].every(t => typeof t === 'string' && /^[1-9][0-9]{9}$/.test(t))) return 0;
    } else {
        const profile = reviewedTestnetProfile();
        if (!profile || !matchesLayout(profile, h)) return 0;
    }
    const issued = Number(h.iat) * 1000;
    const expires = Number(h.exp) * 1000;
    if (issued > now || h.nbf > h.iat || h.auth_time > h.iat || expires <= now + MAX_WAIT_MS) return 0;
    return Math.min(now + MAX_WAIT_MS, issued + FRESH_MS, expires - 30_000);
}

export default class RecoveryProver extends WorkerEntrypoint<Env> {
    async fetch() { return new Response(null, { status: 404 }); }

    async prove(input: Witness): Promise<Proof | null> {
        if (!enabled(this.env)) return null;
        try {
            const until = deadline(input, Date.now(), this.env);
            if (until <= Date.now()) return null;
            const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('viewer-proof-v1|' + input.nonce));
            const id = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
            const queue = this.env.RECOVERY_QUEUE.getByName('viewer-v1');
            const slot = await queue.acquire(id, until);
            if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_PROVERS) return null;
            let result: Proof | null = null;
            try {
                if (Date.now() < until) {
                    const prover = this.env.RECOVERY_PROVERS.getByName('proof-' + slot);
                    result = await prover.prove(input, until);
                }
            } finally {
                if (!await queue.release(id, slot)) result = null;
            }
            return Date.now() < until ? result : null;
        } catch {
            // Do not log inputs, forward an upstream error or retry uncertain work.
            return null;
        }
    }
}

export class RecoveryQueue extends DurableObject<Env> {
    // Pending RPCs die with this object. A spent nonce survives an eviction.
    private readonly queue = new ProofQueue();
    private readonly sql = this.ctx.storage.sql;
    private alarmAt = Infinity;

    constructor(ctx: DurableObjectState, env: Env) {
        super(ctx, env);
        this.sql.exec('CREATE TABLE IF NOT EXISTS spent (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
        this.sql.exec('CREATE INDEX IF NOT EXISTS spent_expiry ON spent(expires)');
    }

    async acquire(id: string, until: number): Promise<number> {
        const now = Date.now();
        if (!enabled(this.env) || !hex(id) || !Number.isSafeInteger(until) || until <= now
            || until > now + MAX_WAIT_MS || this.queue.size >= MAX_DEMAND) return -1;
        const expires = now + FRESH_MS;
        const added = this.sql.exec('INSERT OR IGNORE INTO spent VALUES (?, ?)', id, expires).rowsWritten;
        if (!added) return -1;
        this.schedule(until);
        return this.queue.acquire(id, until, now);
    }

    async release(id: string, slot: number) {
        return this.queue.release(id, slot, Date.now());
    }

    private schedule(at: number) {
        if (this.alarmAt <= at) return;
        this.alarmAt = at;
        this.ctx.waitUntil(this.ctx.storage.setAlarm(at));
    }

    async alarm() {
        this.alarmAt = Infinity;
        const now = Date.now();
        this.queue.expire(now);
        this.sql.exec('DELETE FROM spent WHERE expires <= ?', now);
        const next = this.sql.exec<{ at: number | null }>('SELECT MIN(expires) AS at FROM spent').one().at;
        if (this.queue.size) this.schedule(now + 1000);
        else if (next !== null) this.schedule(next);
    }
}

export class ProofLane extends DurableObject<Env> {
    private busy = false;
    protected get container() { return this.ctx.container; }

    async prove(input: Witness, until: number): Promise<Proof | null> {
        const container = this.container;
        if (!enabled(this.env) || !container || this.busy || !Number.isSafeInteger(until)
            || until <= Date.now() || until > deadline(input, Date.now(), this.env)) return null;
        this.busy = true;
        try {
            if (!container.running) {
                const image = container.images.proof;
                if (!image) return null;
                container.start({ image, instance: { vcpu: 2, memoryMib: 1024, diskMb: 2000 }, enableInternet: false });
                await container.setInactivityTimeout(60_000);
            }
            const port = container.getTcpPort(8080);
            // Only readiness probes may be repeated, never a proof submission.
            while (Date.now() < until) {
                const ready = await port.fetch('http://container/ready', {
                    redirect: 'manual', signal: AbortSignal.timeout(1000),
                }).catch(() => null);
                if (ready?.status === 204) break;
                if (ready && ready.status < 500) throw new Error('unexpected_readiness');
                await new Promise(resolve => setTimeout(resolve, 250));
            }
            const remaining = until - Date.now();
            if (remaining <= 0) throw new Error('expired');
            const response = await port.fetch('http://container/prove', {
                method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(remaining),
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
            });
            if (response.status !== 200) throw new Error('failed');
            const proof = await response.json<Proof>();
            if (!hex(proof.p) || typeof proof.points !== 'string' || !/^[0-9a-f]{1152}$/.test(proof.points)
                || Date.now() >= until) throw new Error('invalid');
            return { p: proof.p, points: proof.points };
        } catch {
            if (container.running) await container.destroy();
            return null;
        } finally {
            this.busy = false;
        }
    }
}
