// One private workerd instance. Browser traffic goes through the loopback-only gateway.
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { client, hash, localIssuer, secret } from './identity.mjs';
import target from '../../protocol/youtick-market-v2/direct-testnet.json' with { type: 'json' };

const root = resolve(import.meta.dirname, '../..');
const require = createRequire(join(root, 'workers/relayer/package.json'));
const { build } = require('esbuild');
const { KeyPair } = require('near-api-js');
const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = require('miniflare');

export const origin = 'http://localhost:3000';
export const market = target;
export const localKeys = () => Object.fromEntries(['relayer', 'bridge', 'payments', 'vat']
    .map(role => [role, KeyPair.fromRandom('ed25519')]));

const refuse = () => new Response(null, { status: 403 });
const reads = new Set(['status', 'query', 'block', 'chunk', 'tx', 'gas_price', 'EXPERIMENTAL_tx_status']);
const writes = new Set(['send_tx', 'broadcast_tx_async', 'broadcast_tx_commit']);

// Only signed requests from the sandbox's isolated Workers can use the local write transport.
// The browser receives a read-only Market adapter and no route to the patch-state API.
export function localRpc(chain, observe = () => {}) {
    const url = new URL(chain.rpcUrl);
    if (url.origin !== chain.rpcUrl || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
        throw new Error('Non-local RPC rejected');
    }
    async function call(payload) {
        if (chain.child.exitCode !== null || chain.child.signalCode !== null) throw new Error('Sandbox stopped');
        const response = await fetch(chain.rpcUrl, { method: 'POST', redirect: 'error', credentials: 'omit',
            signal: AbortSignal.timeout(16000), headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload) });
        if (!response.ok) throw new Error('Sandbox RPC unavailable');
        return response.json();
    }
    return {
        async query(method, params = []) {
            if (!reads.has(method)) throw new Error('Read required');
            const result = await call({ id: 1, method, params, jsonrpc: '2.0' });
            if (result?.error || result?.result?.error) throw new Error('Sandbox read failed');
            return result.result;
        },
        async publicView(payload) {
            const params = payload?.params;
            if (payload?.method !== 'query' || params?.request_type !== 'call_function'
                || params.account_id !== market.market || !/^(get_|is_|can_|resolve_studio_creator$|direct_studio_enabled$)/.test(params.method_name)
                || typeof params.args_base64 !== 'string' || params.args_base64.length > 64000) return refuse();
            return Response.json(await call({ id: payload.id, jsonrpc: '2.0', method: 'query', params: {
                request_type: 'call_function', account_id: market.market, method_name: params.method_name,
                args_base64: params.args_base64, finality: 'final',
            } }));
        },
        async rpc(request) {
            if (request.method !== 'POST' || request.url !== 'https://rpc.invalid/') return refuse();
            const payload = await request.json();
            const { method, params } = payload;
            if (!reads.has(method) && !writes.has(method)) return refuse();
            // Wait for the actual local outcome so the card operator need not wake up
            // on its 30-second reconciliation timer for a merely included receipt.
            if (method === 'send_tx' && params?.wait_until === 'INCLUDED_FINAL') params.wait_until = 'FINAL';
            const body = await call(payload);
            if (writes.has(method) || method === 'tx') observe(method, params, body);
            return Response.json(body);
        },
    };
}

async function bundle(file, entry) {
    const result = await build({
        ...(entry ? { stdin: { contents: entry, resolveDir: resolve(root, file, '..'), loader: 'js' } }
            : { entryPoints: [resolve(root, file)] }),
        bundle: true, write: false, platform: 'browser', format: 'esm', logLevel: 'silent',
        define: { 'process.argv': '[]' }, drop: ['console'],
        banner: file.includes('managed-recovery') ? {} : {
            js: "import {createRequire} from 'node:module'; const require=createRequire('file:///index.js');",
        },
        alias: { util: 'node:util' }, external: ['cloudflare:workers', 'node:*'],
    });
    return result.outputFiles[0].text;
}

function loginWorkers(keys, ticketRoot, issuer, rpc) {
    const studioRoot = secret();
    const shared = { NEAR_NETWORK: 'testnet', MARKET_V2_CONTRACT_ID: market.market, DIRECT_LOGIN_ENABLED: 'true',
        GOOGLE_STUDIO_RECOVERY_ENABLED: 'true', ALLOWED_ORIGINS: origin, GOOGLE_CLIENT_ID: client,
        PRIVATE_TICKET_FINGERPRINT: hash(ticketRoot) };
    const db = className => ({ className, useSQLite: true });
    return {
        relay: {
            bindings: { ...shared, RELAYER_ENABLED: 'true', RELAYER_MUTATIONS_ENABLED: 'true',
                STUDIO_RECOVERY_ENABLED: 'true', NEAR_RPC_URL: 'https://rpc.invalid',
                RELAYER_ACCOUNT_ID: market.relayer, RELAYER_PRIVATE_KEY: keys.relayer.toString(),
                DAILY_DEVICE_LIMIT: '1000', TICKET_DAILY_DEVICE_LIMIT: '6', DAILY_UPLOAD_LIMIT: '100', IDENTITY_DAILY_UPLOAD_LIMIT: '10' },
            durableObjects: { RELAYER_CONTROL: db('RelayerControl'), SCREENINGS: db('ScreeningDetails') },
            serviceBindings: { PRIVATE_TICKET_RECOVERY: 'recovery' }, outboundService: rpc,
        },
        recovery: {
            bindings: { ...shared, PASSKEY_RP_ID: 'localhost', PRIVATE_TICKET_KEY_V1: ticketRoot.toString('hex'),
                GOOGLE_STUDIO_RECOVERY_KEY_V1: studioRoot.toString('hex'), GOOGLE_STUDIO_RECOVERY_FINGERPRINT: hash(studioRoot) },
            durableObjects: { DIRECT_IDENTITY: db('DirectIdentity') }, outboundService: issuer.publicKeys,
        },
    };
}

export async function startWorkers({ directory, chain, keys, ticketRoot, createMedia, createPayment, startCatalog }) {
    let mf, catalog;
    const issuer = localIssuer();
    const creators = new Set();
    const { query, rpc, publicView } = localRpc(chain, (...args) => catalog?.observe(...args));
    const ready = async (name, request) => {
        const worker = await mf.getWorker(name);
        const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer();
        return worker.fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers.entries()),
            body, redirect: 'manual', cf: { country: 'US' } });
    };
    const params = { origin, market, keys, rpc, reader: secret().toString('hex'), ready, directory,
        getCreators: () => [...creators] };
    const media = await createMedia(params);
    const payment = await createPayment(params);
    const { relay, recovery } = loginWorkers(keys, ticketRoot, issuer, rpc);
    const setup = async (name, file, options, entry) => ({
        name, modules: true, compatibilityDate: '2024-09-23',
        compatibilityFlags: name === 'recovery' ? ['handle_cross_request_promise_resolution']
            : ['nodejs_compat', 'fetch_redirect_error', 'handle_cross_request_promise_resolution'],
        script: await bundle(file, entry), outboundService: refuse, ...options,
    });
    const database = 'catalog-' + randomUUID();
    const catalogBinding = { MARKET_READ_MODEL: database };
    const workers = [
        { name: 'unrouted', modules: true, compatibilityDate: '2024-09-23', outboundService: refuse,
            script: 'export default {fetch(){return new Response(null,{status:404})}}' },
        ...await Promise.all([
            setup('relay', 'workers/relayer/src/index.ts', relay),
            setup('recovery', 'workers/relayer/src/managed-recovery.ts', recovery),
            setup('pay', 'workers/payment-service/src/index.ts', payment.worker, payment.entry),
            setup('bridge', 'workers/stream-bridge/src/index.ts', { ...media.worker, d1Databases: catalogBinding }, media.entry),
            setup('catalog', 'read-model/api.mjs', { bindings: {
                READ_MODEL_ENABLED: 'true', READ_MODEL_NETWORK: 'testnet', MARKET_CONTRACT_ID: market.market,
                READ_MODEL_CONTRACT_ID: market.market, READ_MODEL_WEB_ORIGIN: origin, VIDEO_ENVIRONMENT: 'v2-testnet',
                READ_MODEL_INGESTION_ENABLED: 'false', READ_MODEL_CURRENT_CATALOG_ENABLED: 'false',
            }, d1Databases: catalogBinding }),
        ]),
    ];
    const close = async () => {
        try { await catalog?.close(); } finally {
            try { await mf?.dispose(); } finally { await media.close?.(); }
        }
    };
    try {
        mf = new Miniflare({ ...convertV4MiniflareOptions({ workers, cf: { country: 'US' },
            host: '127.0.0.1', port: 0, resourcePersistencePath: join(directory,'objects'),
            log: new Log(LogLevel.ERROR) }), enableDevRegistry: false });
        await mf.ready;
        await payment.init(await mf.getD1Database('REFUNDS', 'pay'));
        catalog = await startCatalog({ db: await mf.getD1Database('MARKET_READ_MODEL', 'catalog'), market, query });
        return {
            close, issuer, query, publicView, media, payment,
            status: () => catalog.status(),
            async dispatch(name, request) {
                const path = new URL(request.url).pathname;
                const result = await ready(name, request);
                if (name === 'relay' && result.status === 200) {
                    if (path === '/v1/identity/challenge') issuer.remember((await result.clone().json()).challenge);
                    if (path === '/v1/studio/register') {
                        const id = (await result.clone().json()).creator_id;
                        if (typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)) creators.add(id);
                    }
                }
                return result;
            },
        };
    } catch (error) {
        await close();
        throw error;
    }
}
