// LOCAL_TEST only. Feed the Container endpoint with the same pinned provers
// and verifier parameters as the offline viewer sandbox.
import { proofEndpoint } from './container.mjs';
import { localProver } from './local.mjs';
import { localAuthority, saltBindings } from './local-salt.mjs';

export async function openLocalQueue(workers, modulus) {
    const caller = localAuthority();
    const ports = new Map(workers.map((worker, i) => ['proof-' + i, proofEndpoint(job => worker.send(job))]));
    const runtime = await localProver(req => {
        const port = ports.get(req.headers.get('X-Local-Slot'));
        return port ? port(req) : new Response(null, { status: 404 });
    }, 'LOCAL_TEST', { bindings: saltBindings(modulus, caller.signer) });
    return { prove: input => runtime.worker.prove(caller.authorize(input)), close: runtime.close };
}
