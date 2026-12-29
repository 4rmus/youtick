// Entrypoint inside a private proof image, with no outbound network or user
// configuration. The image supplies the pinned binary and public parameters.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { proofEndpoint, proofServer } from './container.mjs';

const digest = process.env.PROOF_PARAMETERS_SHA256;
const verifier = process.env.PROOF_VERIFIER_SHA256;
if (![digest, verifier].every(value => /^[a-f0-9]{64}$/.test(value ?? ''))) process.exit(1);
const child = spawn('./out/prover', ['serve', digest], {
    env: { GOMAXPROCS: '2', GOMEMLIMIT: '800MiB' }, stdio: ['pipe', 'pipe', 'ignore'],
});
const stop = () => {
    child.kill();
    process.exit(1);
};
child.once('exit', stop);
child.once('error', stop);
child.stdin.once('error', stop);
const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function reply() {
    const line = await replies.next();
    if (line.done) stop();
    return JSON.parse(line.value);
}
const handle = proofEndpoint(async job => {
    child.stdin.write(JSON.stringify(job) + '\n');
    return reply();
});
try {
    const setup = await reply();
    if (setup.ready !== true || !/^[a-f0-9]{4050}$/.test(setup.vk)
        || createHash('sha256').update(Buffer.from(setup.vk, 'hex')).digest('hex') !== verifier) stop();
    const server = proofServer(handle);
    server.on('error', stop);
    server.listen(8080, '0.0.0.0');
} catch {
    stop();
}
