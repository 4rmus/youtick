// Private RPC receives only public proof data. It never receives a salt,
// identity token, ticket signing key or payment authorization.
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { checkViewerGate } from './gate';
import { recoveryPacket, type ViewerProof } from './packet';
import { reviewedTestnetProfile, VIEWER_GATE } from './profile';
import { broadcast, outcome } from './submit';
import { nextNonce } from './lane';
import { checkRecipient } from './recipient';

interface Env {
    MPC_MODE?: string;
    RECOVERY_SECRET?: string;
    RECOVERY_SIGNER: DurableObjectNamespace<RecoverySigner>;
}

export class RecoverySigner extends DurableObject<Env> {
    async send(proof: ViewerProof) {
        return this.ctx.blockConcurrencyWhile(async () => {
            try {
                const profile = reviewedTestnetProfile();
                if (!profile || this.env.MPC_MODE !== 'TESTNET' || !this.env.RECOVERY_SECRET) return null;
                const now = Math.floor(Date.now()/1000);
                if (proof.iat > now || proof.iat + 300 <= now || proof.exp <= now) return null;
                const packet = recoveryPacket(proof);
                return await broadcast(profile, 'recover', packet, this.env.RECOVERY_SECRET,
                    n => nextNonce(this.ctx.storage, n));
            } catch { return null; }
        });
    }
}

export default class ViewerMpc extends WorkerEntrypoint<Env> {
    async fetch() { return new Response(null, { status: 404 }); }

    async recover(proof: ViewerProof) {
        const profile = reviewedTestnetProfile();
        if (!profile || this.env.MPC_MODE !== 'TESTNET' || !this.env.RECOVERY_SECRET) return null;
        try {
            checkRecipient(proof.pk1, proof.pk2);
            if (!(await checkViewerGate(profile)).includes(proof.keyHash)) return null;
            const now = Math.floor(Date.now()/1000);
            if (proof.iat > now || proof.iat + 300 <= now || proof.exp <= now) return null;
            const hash = await this.env.RECOVERY_SIGNER.getByName(profile.recoveryKey).send(proof);
            if (!hash) return null;
            const encoded = await outcome(VIEWER_GATE, 'recover', hash);
            const reply = JSON.parse(atob(encoded));
            const point = (s: unknown) => typeof s === 'string' && /^bls12381g1:[1-9A-HJ-NP-Za-km-z]{60,70}$/.test(s);
            if (Object.keys(reply).sort().join() !== 'big_c,big_y' || !point(reply.big_y) || !point(reply.big_c)) return null;
            return { gate: VIEWER_GATE, p: proof.p, big_y: String(reply.big_y), big_c: String(reply.big_c) };
        } catch { return null; }
    }
}
