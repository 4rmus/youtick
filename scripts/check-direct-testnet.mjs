// Public observations only. A clean report cannot establish login, payment or playback.
import { pathToFileURL } from 'node:url';
import { ACCEPTANCE_ORIGIN, COMPONENTS, MARKET_V2, componentHost } from './v2-testnet-release.mjs';
import { DIRECT_RELAYER_METHODS as methods, planDirectTestnet } from './prepare-direct-testnet.mjs';
import { bridgeHost } from './v2-testnet-bridge-release.mjs';

const rpc = 'https://test.rpc.fastnear.com/';
const unavailable = 'unavailable';
const hash = value => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const observe = async read => {
    try { return await read(); } catch { return unavailable; }
};

function scoped({ access_key }, market) {
    const rule = access_key?.permission?.FunctionCall;
    return rule?.receiver_id === market && typeof rule.allowance === 'string' && /^[1-9][0-9]{0,38}$/.test(rule.allowance)
        && Array.isArray(rule.method_names) && rule.method_names.length === methods.length
        && methods.every(name => rule.method_names.includes(name));
}

async function chain(send, market, relayer) {
    async function query(params) {
        const response = await send(rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 'direct-check', method: 'query', params }) });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (data.id !== 'direct-check' || data.jsonrpc !== '2.0') throw new Error();
        return data;
    }
    const account = await query({ request_type: 'view_account', account_id: market, finality: 'final' });
    const { block_hash, block_height, code_hash } = account.result;
    if (account.error || !hash(block_hash) || !hash(code_hash) || !count(block_height)) throw new Error();
    const check = data => {
        if (data.error || data.result?.block_hash !== block_hash || data.result.block_height !== block_height) throw new Error();
        return data.result;
    };
    const view = method_name => observe(async () => {
        const data = await query({ request_type: 'call_function', account_id: market, block_id: block_hash, method_name, args_base64: 'e30=' });
        const cause = data.error?.cause;
        if (!data.result && cause?.name === 'CONTRACT_EXECUTION_ERROR' && /\bMethodNotFound\b/.test(cause.info?.vm_error)) return 'method_not_found';
        const result = check(data);
        // Some testnet endpoints return execution failures inside the pinned result.
        if (result.error !== undefined) {
            if (!result.result && typeof result.error === 'string' && /\bMethodNotFound\b/.test(result.error)) return 'method_not_found';
            throw new Error();
        }
        const bytes = result.result;
        if (!Array.isArray(bytes) || bytes.length > 8192 || !bytes.every(n => count(n) && n <= 255)) throw new Error();
        return JSON.parse(Buffer.from(bytes).toString('utf8'));
    });
    const [direct, state, total, relayerScope] = await Promise.all([
        view('direct_studio_enabled'), view('get_governance_state'), view('get_publications_count'),
        observe(async () => check(await query({ request_type: 'view_access_key_list', block_id: block_hash,
            account_id: relayer })).keys.some(key => scoped(key, market))),
    ]);
    return {
        blockHeight: block_height, codeHash: code_hash, publications: count(total) ? total : unavailable,
        directStudio: typeof direct === 'boolean' || direct === 'method_not_found' ? direct : unavailable,
        marketOpen: typeof state?.new_purchases_paused === 'boolean' && typeof state?.bridge_frozen === 'boolean'
            ? !state.new_purchases_paused && !state.bridge_frozen : unavailable,
        relayerScope,
    };
}

// Only the two reviewed target sets are accepted. Never mix fallback addresses.
function destination(profile) {
    if (profile === 'isolated') {
        const { accounts, workers } = planDirectTestnet();
        return { ...accounts, origin: workers.relayer.vars.ALLOWED_ORIGINS,
            bridgeUrl: workers.bridge.origin, catalogUrl: workers.catalog.origin,
            relayerUrl: workers.relayer.origin, paymentsUrl: workers.payments.origin };
    }
    if (profile !== 'shared') throw new Error('Unknown testnet profile');
    return { market: MARKET_V2, relayer: COMPONENTS.relayer.vars.RELAYER_ACCOUNT_ID, origin: ACCEPTANCE_ORIGIN,
        bridgeUrl: 'https://' + bridgeHost(), catalogUrl: 'https://' + componentHost(COMPONENTS['read-model']),
        relayerUrl: 'https://' + componentHost(COMPONENTS.relayer), paymentsUrl: 'https://' + componentHost(COMPONENTS['payment-service']) };
}

export async function checkDirectTestnet(fetchImpl = fetch, profile = 'shared') {
    const target = destination(profile);
    const send = (url, init) => fetchImpl(url, { ...init, credentials: 'omit', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.timeout(10000) });
    const health = (base, matches) => observe(async () => {
        const response = await send(base + '/__health', { method: 'GET' });
        const data = await response.json();
        return response.status === 200 && data.stage === 'ENABLED' && matches(data);
    });
    const cors = (base, path) => observe(async () => {
        const r = await send(base + path, { method: 'OPTIONS', headers: {
            Origin: target.origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type',
        } });
        // Legacy relayers accept generic OPTIONS on unknown paths. Check the negative control too.
        if (path === '/v1/ckd') return r.status === 503 && (await r.json()).error === 'route_disabled';
        return r.status === 204 && r.headers.get('Access-Control-Allow-Origin') === target.origin;
    });
    const [market, bridge, readModel, cardPayoutsCors, studioStatusCors, ckdCorsDisabled] = await Promise.all([
        observe(() => chain(send, target.market, target.relayer)),
        health(target.bridgeUrl, d => d.service === 'stream-bridge' && d.marketBinding?.network === 'testnet'
            && d.marketBinding.market === target.market && d.streamConfigured === true && d.newUploadReady === true && d.playbackReady === true),
        health(target.catalogUrl, d => d.service === 'market-read-model' && d.network === 'testnet'
            && d.contractId === target.market && d.ingestionEnabled === true),
        cors(target.paymentsUrl, '/v1/creator-payouts'),
        cors(target.relayerUrl, '/v1/studio/status'), cors(target.relayerUrl, '/v1/ckd'),
    ]);
    const { blockHeight, codeHash, publications, ...flags } = market === unavailable ? { rpc: unavailable } : market;
    const checks = { ...flags, bridge, readModel, cardPayoutsCors, studioStatusCors, ckdCorsDisabled };
    const blockers = Object.keys(checks).filter(key => checks[key] !== true);
    if (publications === unavailable) blockers.push('publications');
    return { scope: 'PUBLIC_PREFLIGHT_ONLY', market: target.market, blockHeight, codeHash, publications, ...checks, blockers };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    if (process.argv.length > 3 || (process.argv.length === 3 && process.argv[2] !== '--isolated')) {
        console.error('Usage: node scripts/check-direct-testnet.mjs [--isolated]');
        process.exit(1);
    }
    const result = await checkDirectTestnet(fetch, process.argv[2] ? 'isolated' : 'shared');
    console.log(JSON.stringify(result, null, 2));
    if (result.blockers.length) process.exitCode = 1;
}
