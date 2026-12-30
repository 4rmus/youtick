// Local rehearsal and public account availability only. No signer, submission or deployment path.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import target from '../protocol/youtick-market-v2/direct-testnet.json' with { type: 'json' };
import { PARENT, CARD_OPERATOR_METHODS, workersDevHost } from './v2-testnet-release.mjs';
import { OPERATOR_METHODS } from './v2-testnet-bridge-release.mjs';
import { createLocalDatabases } from './direct-testnet-databases.mjs';

const roles = ['market', 'relayer', 'bridge', 'payments', 'tax'];
// Planning caps only. The final artifact size and actual actions still need a fee quote before signing.
function fundingPlan() {
    const hundredth = 10n ** 22n;
    const splits = { market: 1100n, relayer: 80n, bridge: 60n, payments: 50n, tax: 5n };
    const limit = 14n * 10n ** 24n;
    const fees = 105n * hundredth;
    const fundingYocto = Object.fromEntries(roles.map(role => [role, String(splits[role] * hundredth)]));
    if (Object.values(fundingYocto).reduce((total, n) => total + BigInt(n), fees) !== limit) {
        throw new Error('Unbalanced direct testnet plan');
    }
    return { parent: PARENT, limitYocto: String(limit), maxFeesYocto: String(fees), fundingYocto };
}

async function parentFunding(rpc, parent, limit) {
    try {
        const { result } = await rpc('EXPERIMENTAL_protocol_config', { block_id: parent.block_hash });
        const price = result?.runtime_config?.storage_amount_per_byte;
        if (result?.protocol_version !== 89 || price !== '10000000000000000000'
            || parent.locked !== '0' || !Number.isSafeInteger(parent.storage_usage) || parent.storage_usage <= 0
            || typeof parent.amount !== 'string' || !/^(0|[1-9][0-9]{0,38})$/.test(parent.amount)
            || BigInt(parent.amount) >= 2n ** 128n) return 'unknown';
        const free = BigInt(parent.amount) - BigInt(parent.storage_usage) * BigInt(price);
        return free >= BigInt(limit) ? 'sufficient' : 'insufficient';
    } catch { return 'unknown'; }
}
const sites = { webOrigin: '', paymentOrigin: 'pay-', relayerOrigin: 'relayer-' };
const workerName = role => 'youtick-direct-01-' + role + '-testnet';
// checkDirectKey in the relayer requires an exact method set for each recovery policy.
const phoneMethods = Object.freeze(['activate_card_upload', 'add_device', 'revoke_device']);
export const RECOVERY_RELAYER_METHODS = Object.freeze([...phoneMethods, 'enroll_studio_recovery', 'recover_studio', 'enroll_google_studio']);

export function planDirectTestnet(profile = target) {
    if (Object.keys(profile).length !== roles.length + Object.keys(sites).length
        || roles.some(role => profile[role] !== 'direct-' + role + '-01.' + PARENT)
        || Object.entries(sites).some(([field, prefix]) => profile[field] !== 'https://' + prefix + 'direct-01-testnet.youtick.net')) {
        throw new Error('Unexpected direct testnet target');
    }
    const accounts = Object.fromEntries(roles.map(role => [role, profile[role]]));
    const market = accounts.market;
    const databases = { payments: 'youtick-direct-01-payments-testnet', catalog: 'youtick-direct-01-catalog-testnet' };
    const origin = role => 'https://' + workersDevHost(workerName(role));
    const shared = { NEAR_NETWORK: 'testnet', ALLOWED_ORIGINS: profile.webOrigin };
    const scope = (role, methods) => ({ account: accounts[role], receiver: market, methods,
        deposit: '0', allowance: 'finite-positive-required' });
    return {
        scope: 'LOCAL_PREPARATION_ONLY', network: 'testnet', accounts, databases, budget: fundingPlan(),
        signing: {
            relayer: scope('relayer', phoneMethods),
            bridge: scope('bridge', OPERATOR_METHODS),
            payments: scope('payments', [...CARD_OPERATOR_METHODS, 'issue_card_upload', 'void_card_upload']),
        },
        web: {
            NEXT_PUBLIC_NEAR_NETWORK: 'testnet', NEXT_PUBLIC_MARKET_CONTRACT_ID: market,
            NEXT_PUBLIC_MARKET_V2_CONTRACT_ID: market, NEXT_PUBLIC_RELAYER_URL: profile.relayerOrigin,
            NEXT_PUBLIC_PAYMENT_SERVICE_URL: profile.paymentOrigin, NEXT_PUBLIC_MEDIA_BRIDGE_URL: origin('bridge'),
            NEXT_PUBLIC_MARKET_READ_MODEL_URL: origin('catalog'), NEXT_PUBLIC_V2_DIRECT_LOGIN: 'false',
            NEXT_PUBLIC_V2_CARD_PAYOUTS: 'false', NEXT_PUBLIC_V2_CARD_RAIL: 'off', NEXT_PUBLIC_V2_CRYPTO_RAIL: 'off',
        },
        workers: {
            recovery: { name: workerName('recovery'), public: false, objects: ['DIRECT_IDENTITY'],
                vars: { ...shared, MARKET_V2_CONTRACT_ID: market, PASSKEY_RP_ID: new URL(profile.webOrigin).hostname,
                    PRIVATE_LOGIN_ENABLED: 'false', DIRECT_LOGIN_ENABLED: 'false', GOOGLE_STUDIO_RECOVERY_ENABLED: 'false' } },
            relayer: { name: workerName('relayer'), origin: profile.relayerOrigin, objects: ['RELAYER_CONTROL', 'SCREENINGS'],
                services: { PRIVATE_TICKET_RECOVERY: workerName('recovery') },
                vars: { ...shared, MARKET_V2_CONTRACT_ID: market, RELAYER_ACCOUNT_ID: accounts.relayer,
                    DIRECT_LOGIN_ENABLED: 'true', RELAYER_ENABLED: 'false', RELAYER_MUTATIONS_ENABLED: 'false',
                    STUDIO_RECOVERY_ENABLED: 'false', GOOGLE_STUDIO_RECOVERY_ENABLED: 'false' } },
            payments: { name: workerName('payments'), origin: profile.paymentOrigin, objects: ['CARD_OPERATOR'],
                database: databases.payments, binding: 'REFUNDS',
                vars: { ...shared, MARKET_V2_CONTRACT_ID: market, PAYMENT_OPERATOR_ID: accounts.payments,
                    CLEENG_ENVIRONMENT: 'sandbox', PAYMENT_SERVICE_ENABLED: 'false', CARD_PATH_ENABLED: 'false',
                    CARD_PAYOUTS_ENABLED: 'false' } },
            bridge: { name: workerName('bridge'), origin: origin('bridge'), objects: ['STREAM_CONTROL'],
                database: databases.catalog, binding: 'MARKET_READ_MODEL',
                vars: { ...shared, MARKET_CONTRACT_ID: market, ACCESS_CONTRACT_ID: market,
                    NEAR_OPERATOR_ACCOUNT_ID: accounts.bridge, MARKET_PROTOCOL: 'v2', VIDEO_ENVIRONMENT: 'v2-testnet',
                    DIRECT_LOGIN_ENABLED: 'true', MEDIA_BRIDGE_ENABLED: 'false', MEDIA_NEW_UPLOADS_ENABLED: 'false',
                    MEDIA_PLAYBACK_ISSUANCE_ENABLED: 'false', MEDIA_OPERATOR_MUTATIONS_ENABLED: 'false',
                    MEDIA_PROVIDER_MUTATIONS_ENABLED: 'false', MEDIA_PROVIDER_STREAM_ENABLED: 'false', MARKET_V2_RELEASE_ENABLED: 'false' } },
            catalog: { name: workerName('catalog'), origin: origin('catalog'), database: databases.catalog, binding: 'MARKET_READ_MODEL',
                vars: { READ_MODEL_NETWORK: 'testnet', MARKET_CONTRACT_ID: market, READ_MODEL_CONTRACT_ID: market,
                    VIDEO_ENVIRONMENT: 'v2-testnet', READ_MODEL_WEB_ORIGIN: profile.webOrigin, READ_MODEL_ENABLED: 'false',
                    READ_MODEL_INGESTION_ENABLED: 'false', READ_MODEL_BACKFILL_ENABLED: 'false' } },
        },
    };
}

export function prepareLocal(directory) {
    const plan = planDirectTestnet();
    const databases = createLocalDatabases(directory);
    writeFileSync(join(directory, 'plan.json'), JSON.stringify(plan, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return { scope: plan.scope, market: plan.accounts.market, databases };
}

export async function checkAccounts(fetchImpl = fetch, { funding = false } = {}) {
    const plan = planDirectTestnet();
    const scope = funding ? 'PUBLIC_NAMES_AND_FUNDING_ONLY' : 'PUBLIC_NAMES_ONLY';
    const rpc = async (method, params) => {
        const id = 'direct-account-check';
        const res = await fetchImpl('https://test.rpc.fastnear.com/', { method: 'POST', redirect: 'error',
            credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(8000),
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
        if (!res.ok) throw new Error();
        const body = await res.json();
        if (body.id !== id || body.jsonrpc !== '2.0' || Boolean(body.result) === Boolean(body.error)) throw new Error();
        return body;
    };
    try {
        if ((await rpc('status', [])).result.chain_id !== 'testnet') throw new Error();
        const request_type = 'view_account';
        const parent = (await rpc('query', { request_type, account_id: PARENT, finality: 'final' })).result;
        const { block_hash, block_height } = parent;
        if (typeof block_hash !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(block_hash)
            || !Number.isSafeInteger(block_height) || block_height < 1) throw new Error();
        const observed = {};
        for (const [role, account_id] of Object.entries(plan.accounts)) {
            observed[role] = 'unknown';
            try {
                const { result, error } = await rpc('query', { request_type, account_id, block_id: block_hash });
                if (result?.block_hash === block_hash && result.block_height === block_height) observed[role] = 'occupied';
                const cause = error?.cause;
                if (cause?.name === 'UNKNOWN_ACCOUNT' && cause.info?.block_hash === block_hash
                    && cause.info.requested_account_id === account_id) observed[role] = 'absent';
            } catch { /* Never treat an unavailable account lookup as proof of absence. */ }
        }
        const blockers = roles.filter(role => observed[role] !== 'absent');
        const report = { scope, blockHeight: block_height, blockHash: block_hash, roles: observed, blockers };
        if (funding) {
            report.parentFunding = await parentFunding(rpc, parent, plan.budget.limitYocto);
            if (report.parentFunding !== 'sufficient') blockers.push('parent_funding');
        }
        return report;
    } catch { return { scope, blockers: ['network_or_parent'] }; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [mode, directory, ...extra] = process.argv.slice(2);
    try {
        if (['--check-accounts', '--check-funding'].includes(mode) && directory === undefined) {
            const report = await checkAccounts(fetch, { funding: mode === '--check-funding' });
            console.log(JSON.stringify(report, null, 2));
            if (report.blockers.length) process.exitCode = 1;
        } else if (mode === '--local' && directory && !extra.length) {
            console.log(JSON.stringify(prepareLocal(directory), null, 2));
        } else {
            console.error('Usage: node scripts/prepare-direct-testnet.mjs --local <new-directory> | --check-accounts | --check-funding');
            process.exitCode = 1;
        }
    } catch {
        console.error('Preparation stopped. Check the target, migrations and unused local directory.');
        process.exitCode = 1;
    }
}
