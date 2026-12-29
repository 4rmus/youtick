import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { enabled } from './profile';
import { isEnvelope, valid, type Archive, type Envelope } from './salt-store';

interface Env {
    SALT_MODE?: string;
    COPIES: DurableObjectNamespace<SaltCopy>;
}

export class SaltCopy extends DurableObject<Env> {
    async read() {
        return (await this.ctx.storage.get<Envelope>('sealed')) ?? null;
    }

    async create(envelope: Envelope) {
        return this.ctx.blockConcurrencyWhile(async () => {
            const existing = await this.read();
            if (existing) return existing;
            await this.ctx.storage.put('sealed', envelope);
            return envelope;
        });
    }
}

// Separate, write-once service binding. No wrapping keys or issuer access.
export default class SaltBackup extends WorkerEntrypoint<Env> implements Archive {
    async fetch() { return new Response(null, { status: 404 }); }

    async read(id: string) {
        if (!enabled(this.env.SALT_MODE) || !valid(id, 64)) throw new Error('unavailable');
        return this.env.COPIES.getByName(id).read();
    }

    async create(id: string, envelope: Envelope) {
        if (!enabled(this.env.SALT_MODE) || !valid(id, 64) || !isEnvelope(envelope)) throw new Error('unavailable');
        return this.env.COPIES.getByName(id).create(envelope);
    }
}
