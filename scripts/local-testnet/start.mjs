// A disposable local test stack. All operator keys and provider fixtures are per run.
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startChain } from './chain.mjs';
import { localKeys, market, origin, startWorkers } from './runtime.mjs';
import { hash, client, secret } from './identity.mjs';
import { createMedia } from './media.mjs';
import { createPayment } from './payment.mjs';
import { startCatalog } from './catalog.mjs';
import { gateway } from './gateway.mjs';
import { startWeb } from './web.mjs';

const smoke = process.argv[2] === '--smoke';
if (process.argv.length !== (smoke ? 3 : 2)) {
    console.error('Usage: node scripts/local-testnet/start.mjs [--smoke]');
    process.exit(1);
}
process.umask(0o077);
const directory = await mkdtemp(join(await realpath(tmpdir()), 'youtick-sandbox-'));
const keys = localKeys();
const ticketRoot = secret();
let chain, web, runtime, closeGateway, stopping;
async function shutdown() {
    if (!stopping) stopping = (async () => {
        await closeGateway?.();
        await Promise.allSettled([web?.close(), runtime?.close()]);
        await chain?.close();
        ticketRoot.fill(0);
        await rm(directory, { recursive: true, force: true });
    })();
    return stopping;
}
const stop = code => shutdown().finally(() => process.exit(code));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => stop(0));
let phase = 'NEAR Sandbox';
try {
    console.log('Starting disposable NEAR Sandbox...');
    chain = await startChain({ directory: join(directory, 'chain'), port: 3030, networkPort: 3031, keys });
    chain.child.once('exit', () => { if (!stopping) void stop(1); });
    phase = 'local Workers';
    console.log('Market V2 verified. Starting local Workers...');
    runtime = await startWorkers({ directory, chain, keys, ticketRoot, createMedia, createPayment, startCatalog });
    phase = 'gateway';
    closeGateway = await gateway(runtime);
    phase = 'local web build';
    console.log('Local Workers ready. Building the isolated app...');
    web = await startWeb({ origin, port: 3011, market: market.market, directory, fingerprint: hash(ticketRoot),
        client, customerCode: runtime.media.customerCode });
    web.child.once('exit', () => { if (!stopping) void stop(1); });
    console.log('YouTick local sandbox ready: ' + origin + '/studio');
    if (smoke) {
        phase = 'local browser checks';
        const { journey } = await import('./journey.mjs');
        await journey(runtime);
        await stop(0);
    }
} catch (error) {
    // Do not emit provider bodies, configuration or user contents.
    const frame = String(error.stack).split('\n').map(line => line.match(/local-testnet\/([a-z-]+\.mjs:\d+)/)?.[1]).find(Boolean);
    if (smoke && /^Local check failed at [a-z -]+$/.test(error.message)) console.error(error.message);
    console.error('Startup stopped during ' + phase + (frame ? ' (' + frame + ')' : ''));
    await stop(1);
}
