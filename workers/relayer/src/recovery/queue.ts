// One queue per recovery service. Only the caller holds the proof input.
// A lost RPC fails closed. Never move an ambiguous job to a different slot.
export const MAX_PROVERS = 50;
const JOBS_PER_PROVER = 20;
export const MAX_DEMAND = MAX_PROVERS * JOBS_PER_PROVER;

interface Intent {
    id: string;
    until: number;
}

export class ProofQueue {
    private readonly active = new Map<number, Intent>();
    private readonly waiting: (Intent & { grant(slot: number): void })[] = [];
    private width = 0;

    get size() { return this.active.size + this.waiting.length; }

    acquire(id: string, until: number, now: number): Promise<number> {
        this.expire(now);
        if (until <= now || this.size >= MAX_DEMAND) return Promise.resolve(-1);
        return new Promise(resolve => {
            this.waiting.push({ id, until, grant: resolve });
            // Keep warm slots available until this burst drains.
            this.width = Math.max(this.width, Math.ceil(this.size / JOBS_PER_PROVER));
            this.dispatch();
        });
    }

    release(id: string, slot: number, now: number): boolean {
        this.expire(now);
        if (this.active.get(slot)?.id !== id) return false;
        this.active.delete(slot);
        this.dispatch();
        return true;
    }

    expire(now: number) {
        for (const [slot, job] of this.active) {
            if (job.until <= now) this.active.delete(slot);
        }
        for (let i = this.waiting.length - 1; i >= 0; i--) {
            if (this.waiting[i].until <= now) this.waiting.splice(i, 1)[0].grant(-1);
        }
        this.dispatch();
    }

    private dispatch() {
        for (let slot = 0; slot < this.width && this.waiting.length; slot++) {
            if (this.active.has(slot)) continue;
            const { id, until, grant } = this.waiting.shift()!;
            this.active.set(slot, { id, until });
            grant(slot);
        }
        if (!this.size) this.width = 0;
    }
}
