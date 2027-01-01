// Public observations only. A clean report cannot establish login, payment or playback.
import { pathToFileURL } from 'node:url';
import { ACCEPTANCE_ORIGIN, COMPONENTS, MARKET_V2, componentHost } from './v2-testnet-release.mjs';
import { RECOVERY_RELAYER_METHODS, planDirectTestnet } from './prepare-direct-testnet.mjs';
import { bridgeHost } from './v2-testnet-bridge-release.mjs';

const rpc = 'https://test.rpc.fastnear.com/';
const unavailable = 'unavailable';
const hash = value => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const observe = async read => {
    try { return await read(); } catch { return unavailable; }
};

function scoped({ access_key }, market, methods) {
    const rule = access_key?.permission?.FunctionCall;
    return rule?.receiver_id === market && typeof rule.allowance === 'string' && /^[1-9][0-9]{0,38}$/.test(rule.allowance)
        && Array.isArray(rule.method_names) && rule.method_names.length === methods.length
        && methods.every(name => rule.method_names.includes(name));
}

async function chain(send, { market, relayer, signing, bridge, payments, tax }) {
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
    const scope = (account_id, methods) => observe(async () => {
        const result = check(await query({ request_type: 'view_access_key_list', block_id: block_hash, account_id }));
        return result.keys.some(key => scoped(key, market, methods));
    });
    const [direct, state, total, relayerScope, bridgeScope, paymentsScope, paymentOperator, taxAccount] = await Promise.all([
        view('direct_studio_enabled'), view('get_governance_state'), view('get_publications_count'),
        scope(relayer, signing?.relayer.methods ?? RECOVERY_RELAYER_METHODS),
        ...(signing ? [scope(bridge, signing.bridge.methods), scope(payments, signing.payments.methods),
            view('get_payment_operator_id'), view('get_tax_account_id')] : []),
    ]);
    return {
        blockHeight: block_height, codeHash: code_hash, publications: count(total) ? total : unavailable,
        directStudio: typeof direct === 'boolean' || direct === 'method_not_found' ? direct : unavailable,
        marketOpen: typeof state?.new_purchases_paused === 'boolean' && typeof state?.bridge_frozen === 'boolean'
            ? !state.new_purchases_paused && !state.bridge_frozen : unavailable,
        relayerScope,
        ...(signing && { bridgeScope, paymentsScope, operatorBindings: state?.active_bridge_account_id === bridge
            && paymentOperator === payments && taxAccount === tax }),
    };
}

// Only the two reviewed target sets are accepted. Never mix fallback addresses.
function destination(profile) {
    if (profile === 'isolated') {
        const { accounts, workers, signing } = planDirectTestnet();
        return { ...accounts, signing, origin: workers.relayer.vars.ALLOWED_ORIGINS,
            bridgeUrl: workers.bridge.origin, catalogUrl: workers.catalog.origin,
            relayerUrl: workers.relayer.origin, paymentsUrl: workers.payments.origin };
    }
    if (profile !== 'shared') throw new Error('Unknown testnet profile');
    return { market: MARKET_V2, relayer: COMPONENTS.relayer.vars.RELAYER_ACCOUNT_ID, origin: ACCEPTANCE_ORIGIN,
        bridgeUrl: 'https://' + bridgeHost(), catalogUrl: 'https://' + componentHost(COMPONENTS['read-model']),
        relayerUrl: 'https://' + componentHost(COMPONENTS.relayer), paymentsUrl: 'https://' + componentHost(COMPONENTS['payment-service']) };
}

// Match the provider directives from apps/web/lib/csp.ts. Never retain the page or log its headers.
async function ticketsWeb(send, origin) {
    const response = await send(origin + '/tickets', { method: 'GET' });
    await response.body?.cancel();
    const headers = response.headers;
    if (response.status !== 200 || !/^text\/html(?:;|$)/i.test(headers.get('content-type'))
        || headers.get('cross-origin-opener-policy') !== 'same-origin-allow-popups') return false;
    const policy = headers.get('content-security-policy');
    if (!policy || policy.includes(',')) return false;
    const directives = new Map();
    for (const part of policy.split(';')) {
        const [name, ...sources] = part.trim().split(/\s+/);
        if (!name) continue;
        const key = name.toLowerCase();
        if (directives.has(key)) return false;
        directives.set(key, sources);
    }
    const scripts = directives.get('script-src-elem') ?? directives.get('script-src') ?? [];
    const frames = directives.get('frame-src') ?? [];
    const styles = directives.get('style-src-elem') ?? directives.get('style-src') ?? [];
    return directives.get('connect-src')?.includes('https:') === true && directives.get('media-src')?.includes('https:') === true
        && directives.get('media-src').includes('blob:') && scripts.includes("'self'") && !scripts.includes("'strict-dynamic'")
        && scripts.includes('https://accounts.google.com/gsi/client') && frames.includes('https://accounts.google.com/gsi/')
        && styles.includes('https://accounts.google.com/gsi/style') && scripts.includes('https://widgets.sandbox.cleeng.com')
        && frames.includes('https://*.sandbox.cleeng.com');
}

export async function checkDirectTestnet(fetchImpl = fetch, profile = 'shared') {
    const target = destination(profile);
    const isolated = profile === 'isolated';
    const send = (url, init) => fetchImpl(url, { ...init, credentials: 'omit', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.timeout(10000) });
    const health = (base, matches) => observe(async () => {
        const checkOrigin = isolated && base === target.bridgeUrl;
        const response = await send(base + '/__health', { method: 'GET', ...(checkOrigin && { headers: { Origin: target.origin } }) });
        const data = await response.json();
        return response.status === 200 && data.stage === 'ENABLED' && matches(data)
            && (!checkOrigin || response.headers.get('Access-Control-Allow-Origin') === target.origin);
    });
    const cors = (base, path, requested = 'content-type') => observe(async () => {
        const r = await send(base + path, { method: 'OPTIONS', headers: {
            Origin: target.origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': requested,
        } });
        // Legacy relayers accept generic OPTIONS on unknown paths. Check the negative control too.
        if (path === '/v1/ckd') return r.status === 503 && (await r.json()).error === 'route_disabled';
        if (r.status !== 204 || r.headers.get('Access-Control-Allow-Origin') !== target.origin) return false;
        if (!isolated) return true;
        const verbs = r.headers.get('Access-Control-Allow-Methods')?.split(',').map(item => item.trim()) ?? [];
        const headers = r.headers.get('Access-Control-Allow-Headers')?.toLowerCase().split(',').map(item => item.trim()) ?? [];
        return verbs.includes('POST') && requested.split(',').every(name => headers.includes(name));
    });
    // The placeholder only selects the CORS route. No order is read, created or submitted.
    const order = '/v1/card-orders/' + '0'.repeat(32);
    const { bridgeUrl, relayerUrl, paymentsUrl } = target;
    const probes = {
        bridge: health(bridgeUrl, d => d.service === 'stream-bridge' && d.marketBinding?.network === 'testnet'
            && d.marketBinding.market === target.market && d.streamConfigured === true && d.newUploadReady === true && d.playbackReady === true
            && (!isolated || (d.directStreamEventsReady === true && d.publicControlImplemented === true && d.controlPlaneReady === true && d.operatorMutationEnabled === true
                && d.providerMutationEnabled === true && d.mediaProvider?.kind === 'stream'))),
        readModel: health(target.catalogUrl, d => d.service === 'market-read-model' && d.network === 'testnet'
            && d.contractId === target.market && d.ingestionEnabled === true),
        ...(isolated ? {
            ticketsWeb: observe(() => ticketsWeb(send, target.origin)),
            loginChallengeCors: cors(relayerUrl, '/v1/identity/challenge'),
            loginFinishCors: cors(relayerUrl, '/v1/identity/finish'),
            studioRegisterCors: cors(relayerUrl, '/v1/studio/register'),
            studioActivateCors: cors(relayerUrl, '/v1/studio/activate'),
            deviceLinkCors: cors(relayerUrl, '/v1/devices'),
            deviceStatusCors: cors(relayerUrl, '/v1/devices/status'),
            deviceSessionCors: cors(relayerUrl, '/v1/devices/session'),
            deviceRevokeCors: cors(relayerUrl, '/v1/devices/revoke'),
            cardUploadCors: cors(paymentsUrl, '/v1/card-uploads'),
            cardOrderCors: cors(paymentsUrl, '/v1/card-orders'),
            cardDeviceCors: cors(paymentsUrl, order + '/device'),
            cardCheckoutCors: cors(paymentsUrl, order + '/checkout'),
            uploadPreflightCors: cors(bridgeUrl, '/v1/upload-preflight'),
            uploadIntentCors: cors(bridgeUrl, '/v1/upload-intents', 'content-type,x-youtick-signature'),
            playbackCors: cors(bridgeUrl, '/v3/playback-tokens'),
            studioPlaybackCors: cors(bridgeUrl, '/v3/studio-playback-tokens'),
        } : {
            cardPayoutsCors: cors(paymentsUrl, '/v1/creator-payouts'),
            studioStatusCors: cors(relayerUrl, '/v1/studio/status'),
        }),
        ckdCorsDisabled: cors(relayerUrl, '/v1/ckd'),
    };
    const [market, results] = await Promise.all([
        observe(() => chain(send, target)),
        Promise.all(Object.entries(probes).map(async ([name, result]) => [name, await result])),
    ]);
    const { blockHeight, codeHash, publications, ...flags } = market === unavailable ? { rpc: unavailable } : market;
    const checks = { ...flags, ...Object.fromEntries(results) };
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
