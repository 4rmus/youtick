// LOCAL_TEST. Exercise the actual Worker and both Durable Objects in workerd.
// Only the native Container port is replaced by a local process binding.
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from 'miniflare';
import { saltWorker } from './local-salt.mjs';

export async function localProver(processRequest, mode = 'LOCAL_TEST', salt) {
    const config = JSON.parse(readFileSync(new URL('./wrangler.json', import.meta.url), 'utf8'));
    const bundle = await build({
        bundle: true, write: false, platform: 'browser', format: 'esm', external: ['cloudflare:workers'],
        stdin: { resolveDir: fileURLToPath(new URL('../src/recovery/', import.meta.url)), contents: `
            import { ProofLane } from './worker.ts';
            export { default, RecoveryQueue } from './worker.ts';
            export class LocalLane extends ProofLane {
                port = {
                    images: { proof: 'local' }, running: false,
                    start(options) {
                        if (this.running || options.image !== 'local' || options.enableInternet !== false ||
                            options.instance.vcpu !== 2 || options.instance.memoryMib !== 1024 ||
                            options.instance.diskMb !== 2000) throw Error('invalid_start');
                        this.running = true;
                    },
                    async setInactivityTimeout(ms) { if (ms !== 60000) throw Error('invalid_limit'); },
                    async destroy() { this.running = false; },
                    getTcpPort: port => {
                        if (port !== 8080 || !this.port.running) throw Error('invalid_port');
                        return { fetch: (url, init) => this.env.PROCESS.fetch(url, {
                            ...init, headers: { ...init.headers, 'X-Local-Slot': this.ctx.id.name }
                        }) };
                    }
                };
                get container() { return this.port; }
            }
        ` },
    });
    const run = crypto.randomUUID();
    const services = salt ? [
        await saltWorker('salt', salt.bindings),
        await saltWorker('backup', { SALT_MODE: 'LOCAL_TEST' }),
    ] : [];
    // Use asynchronous dispatchFetch so the Node thread can serve the port.
    // Only this loopback test driver can initiate the private service RPC.
    const driver = {
        name: 'driver', modules: true, compatibilityDate: config.compatibility_date,
        script: `export default { async fetch(request, env) {
            if (request.url !== 'https://local.invalid/test' ||
                request.headers.get('X-Test-Run') !== env.RUN) return env.TARGET.fetch(request);
            return Response.json(await env.TARGET.prove(await request.json()));
        } }`,
        bindings: { RUN: run }, serviceBindings: { TARGET: salt ? services[0].name : config.name },
        outboundService: () => new Response(null, { status: 403 }),
    };
    const instance = new Miniflare({
        ...convertV4MiniflareOptions({
            cf: false, host: '127.0.0.1', port: 0, log: new Log(LogLevel.ERROR),
            workers: [driver, ...services, {
                name: config.name, modules: true, script: bundle.outputFiles[0].text,
                compatibilityDate: config.compatibility_date,
                bindings: { RECOVERY_MODE: mode },
                durableObjects: {
                    RECOVERY_QUEUE: { className: 'RecoveryQueue', useSQLite: true },
                    RECOVERY_PROVERS: { className: 'LocalLane', useSQLite: true },
                },
                outboundService: () => new Response(null, { status: 403 }),
                serviceBindings: { PROCESS: processRequest },
            }],
        }),
        resourcePersistencePath: salt?.persist,
        enableDevRegistry: false,
    });
    try {
        await instance.ready;
        const worker = {
            fetch: (url, init) => instance.dispatchFetch(url, init),
            async prove(input) {
                const res = await instance.dispatchFetch('https://local.invalid/test', {
                    method: 'POST', headers: { 'X-Test-Run': run }, body: JSON.stringify(input),
                });
                if (!res.ok) throw new Error('local_worker_unavailable');
                return res.json();
            },
        };
        return { worker, close: () => instance.dispose() };
    } catch (error) {
        await instance.dispose();
        throw error;
    }
}
