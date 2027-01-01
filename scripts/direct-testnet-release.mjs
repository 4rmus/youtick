// Protected direct-01 orchestration. The CLI has no local deployment or transaction signing mode.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { directWorkerConfigs } from './direct-testnet-workers.mjs';
import { safeResourceFailure } from './direct-testnet-resources.mjs';
import { directWebConfig } from './direct-testnet-bundle.mjs';
import { MEDIA_ACCOUNT, nearPublicKey, validateRpcUrl } from './v2-testnet-release.mjs';
import { rsaKeyMatches } from './v2-testnet-bridge-release.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const opaque = value => typeof value === 'string' && /^[!-~]{16,4096}$/.test(value);
const hex = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value);
const failedProvision = '53049366078';
const acceptedRun = '53137053375';
const acceptedSha = '79b8a8019909932b795989895b4280f15482c3bc';
const updating = env => env.DIRECT_STAGE === 'acceptance' && env.PREVIOUS_RUN === acceptedRun;
function need(ok) {
    if (!ok) throw new Error('direct_release_refused');
}

export function verifyDispatch(env) {
    need(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REPOSITORY === '4rmus/youtick'
        && env.GITHUB_REF === 'refs/heads/main' && env.GITHUB_RUN_ATTEMPT === '1'
        && env.GITHUB_EVENT_NAME === 'workflow_dispatch' && /^[a-f0-9]{40}$/.test(env.SOURCE_SHA)
        && env.SOURCE_SHA === env.GITHUB_SHA && /^[1-9][0-9]*$/.test(env.CI_RUN_ID)
        && /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID)
        && ['plan', 'provision', 'reconcile', 'closed', 'login', 'acceptance', 'close'].includes(env.DIRECT_STAGE)
        && env.CONFIRMATION === (updating(env) ? 'DIRECT_01_ACCEPTANCE_UPDATE' : 'DIRECT_01_' + env.DIRECT_STAGE.toUpperCase()));
}

// The approval covers exactly these non-secret inputs. No GitHub variable may drift between jobs.
export function metadata(env) {
    verifyDispatch(env);
    const fields = ['DIRECT_PINS', 'DIRECT_RESOURCES', 'DIRECT_SETTINGS', 'DIRECT_VERSIONS',
        'PREVIOUS_PAYMENTS', 'PREVIOUS_CATALOG', 'PREVIOUS_RUN'];
    return { schema: 'youtick.direct-01.packet.v1', sha: env.SOURCE_SHA, mode: env.DIRECT_STAGE,
        run: env.GITHUB_RUN_ID, ci: env.CI_RUN_ID,
        ...(updating(env) && { sourceRun: acceptedRun, update: ['bridge', 'web'] }),
        inputs: hash(JSON.stringify(fields.map(key => [key, env[key] ?? '']))) };
}

function bindings(env, pins, settings, mode) {
    if (mode === 'closed' || mode === 'close') return {};
    const update = updating(env);
    validateRpcUrl(env.NEAR_RPC_URL);
    const values = { NEAR_RPC_URL: env.NEAR_RPC_URL };
    if (!update) {
        const root = env.PRIVATE_TICKET_KEY_V1;
        need(hex(root) && hash(Buffer.from(root, 'hex')) === settings.ticketFingerprint);
        need(nearPublicKey(env.RELAYER_PRIVATE_KEY) === pins.relayer);
        values.RELAYER_PRIVATE_KEY = env.RELAYER_PRIVATE_KEY;
        values.PRIVATE_TICKET_KEY_V1 = root;
    }
    if (mode === 'acceptance') {
        if (!update) {
            need(nearPublicKey(env.PAYMENT_OPERATOR_PRIVATE_KEY) === pins.payments
                && nearPublicKey(env.VAT_SIGNER_PRIVATE_KEY) === pins.vat
                && hex(env.CARD_REFERENCE_SECRET) && opaque(env.CLEENG_PUBLISHER_TOKEN)
                && opaque(env.CLEENG_WEBHOOK_SECRET) && env.CLEENG_WEBHOOK_SECRET.length <= 512);
            for (const key of ['PAYMENT_OPERATOR_PRIVATE_KEY', 'VAT_SIGNER_PRIVATE_KEY', 'CARD_REFERENCE_SECRET',
                'CLEENG_PUBLISHER_TOKEN', 'CLEENG_WEBHOOK_SECRET']) values[key] = env[key];
        }
        need(nearPublicKey(env.NEAR_OPERATOR_PRIVATE_KEY) === pins.bridge
            && opaque(env.MEDIA_OPERATOR_TOKEN) && env.MEDIA_OPERATOR_TOKEN.length >= 32
            && opaque(env.CARD_EARNINGS_TOKEN) && env.CARD_EARNINGS_TOKEN.length >= 32
            && opaque(env.STREAM_API_TOKEN) && rsaKeyMatches(env.STREAM_SIGNING_KEY_PEM, settings.streamSigningPublicKey));
        for (const key of ['NEAR_OPERATOR_PRIVATE_KEY', 'CARD_EARNINGS_TOKEN', 'MEDIA_OPERATOR_TOKEN',
            'STREAM_API_TOKEN', 'STREAM_SIGNING_KEY_PEM']) values[key] = env[key];
    }
    const independent = [...Object.values(values), env.PRIMARY_TOKEN, env.MEDIA_TOKEN];
    need(new Set(independent).size === independent.length);
    return { ...values, READ_MODEL_NEAR_RPC_URL: values.NEAR_RPC_URL, DIRECT_CARD_EARNINGS_TOKEN: values.CARD_EARNINGS_TOKEN };
}

export async function releaseDirect(env, packet, runner) {
    need(isDeepStrictEqual(metadata(env), packet));
    const { mode, sha } = packet;
    need(mode !== 'plan');
    const primary = { accountId: env.PRIMARY_ID, apiToken: env.PRIMARY_TOKEN };
    const media = { accountId: env.MEDIA_ID, apiToken: env.MEDIA_TOKEN };
    need(/^[a-f0-9]{32}$/.test(primary.accountId) && !/^0+$/.test(primary.accountId)
        && media.accountId === MEDIA_ACCOUNT.accountId && primary.accountId !== media.accountId
        && opaque(primary.apiToken) && opaque(media.apiToken) && primary.apiToken !== media.apiToken);
    const previous = { payments: env.PREVIOUS_PAYMENTS, catalog: env.PREVIOUS_CATALOG };
    const expected = env.DIRECT_RESOURCES ? JSON.parse(env.DIRECT_RESOURCES) : undefined;
    const receipt = { schema: 'youtick.direct-01.receipt.v1', sha, mode, run: packet.run, versions: {}, stage: 'preflight' };
    receipt.pins = hash(env.DIRECT_PINS || '');
    const record = stage => { receipt.stage = stage; runner.save(receipt); };
    async function resources(operation, active = false) {
        try {
            return await runner.resources({ primary, media, previous, expected, mode: operation, active });
        } catch (error) {
            const { failure, created } = safeResourceFailure(error);
            receipt.failure = failure;
            runner.reportFailure?.(failure);
            if (operation === 'provision') receipt.created = created;
            record(operation === 'provision' ? 'reconcile_provisioning' : 'reconcile_resources');
            throw new Error(operation === 'provision' ? 'direct_provisioning_incomplete' : 'direct_resources_incomplete');
        }
    }
    if (mode === 'provision') {
        need(!expected);
        record('creating');
        receipt.resources = await resources('provision');
        record('provisioned_disabled');
        return;
    }

    const update = updating(env);
    const closing = mode === 'close';
    const reconciling = mode === 'reconcile';
    const fresh = mode === 'closed' || reconciling;
    const settings = closing || fresh ? {} : JSON.parse(env.DIRECT_SETTINGS);
    const configMode = closing || fresh ? 'closed' : mode;
    const configs = directWorkerConfigs({ mode: configMode, resources: expected, settings });
    configs.web = { config: directWebConfig(configMode), secretNames: [] };
    const account = role => ['bridge', 'catalog'].includes(role) ? media : primary;
    const versions = JSON.parse(env.DIRECT_VERSIONS || '{}');
    const roles = Object.keys(configs);
    need(versions && typeof versions === 'object' && !Array.isArray(versions)
        && Object.keys(versions).length === (fresh ? 0 : roles.length));
    receipt.resources = expected;
    if (settings.ticketFingerprint) receipt.identity = settings.ticketFingerprint;
    if (reconciling) {
        // Only the exact failed postcheck whose receipt digest was verified before packet attestation.
        const prior = runner.prior();
        need(env.PREVIOUS_RUN === failedProvision && prior.run === failedProvision
            && prior.sha === '5826dfb0ae62aee5be16146f4bb7bb37b456bbf8' && prior.schema === receipt.schema
            && prior.mode === 'provision' && prior.stage === 'reconcile_provisioning' && prior.pins === receipt.pins
            && isDeepStrictEqual(prior.failure, { stage: 'postcheck', check: 'queue', reason: 'identity' })
            && isDeepStrictEqual(prior.created, expected) && isDeepStrictEqual(prior.versions, {}));
        receipt.sourceRun = prior.run;
    } else if (!closing) {
        const prior = runner.prior();
        const reconciled = fresh && prior.mode === 'reconcile' && prior.sourceRun === failedProvision;
        const predecessor = update ? 'acceptance' : { closed: 'provision', login: 'closed', acceptance: 'login' }[mode];
        need(/^[1-9][0-9]*$/.test(env.PREVIOUS_RUN) && prior.run === env.PREVIOUS_RUN
            && prior.sha === (update ? acceptedSha : sha) && prior.schema === receipt.schema
            && (reconciled ? prior.stage === 'reconciled_disabled'
                : prior.mode === predecessor && prior.stage === (fresh ? 'provisioned_disabled' : 'verified'))
            && isDeepStrictEqual(prior.resources, expected) && isDeepStrictEqual(prior.versions, versions)
            && prior.pins === receipt.pins && (mode !== 'acceptance' || prior.identity === receipt.identity));
        if (update) {
            need(sha !== acceptedSha);
            receipt.sourceRun = prior.run;
        }
    }
    const secrets = bindings(env, JSON.parse(env.DIRECT_PINS || '{}'), settings, configMode);
    const selected = {};
    if (!reconciling) for (const role of roles) {
        const { config, secretNames } = configs[role];
        need(isDeepStrictEqual(runner.read(role), config) && (fresh || uuid(versions[role])));
        if (update && role !== 'bridge' && role !== 'web') continue;
        selected[role] = Object.fromEntries(secretNames.map(key => {
            need(typeof secrets[key] === 'string' && secrets[key]);
            return [key, secrets[key]];
        }));
    }
    record('verifying_resources');
    await resources('verify', closing ? 'either' : update);
    if (!closing) for (const role of roles) {
        if (fresh) record('checking_absent_' + role);
        await runner.checkVersion(role, fresh ? null : versions[role], account(role), configs[role].config.name);
    }
    if (fresh) {
        // Never run a migration on an existing environment or repeat a partial run.
        for (const role of ['payments', 'catalog']) {
            record('checking_empty_' + role);
            await runner.empty(role, account(role), expected[role]);
        }
        if (reconciling) {
            record('reconciled_disabled');
            return;
        }
        for (const role of ['payments', 'catalog']) {
            record('migrating_' + role);
            await runner.migrate(role, account(role), configs[role].config.d1_databases[0].database_name);
        }
    }

    async function deploy(role) {
        // Check again close to the actual write. Closing never replaces a drifted role.
        await runner.checkVersion(role, fresh ? null : versions[role], account(role), configs[role].config.name);
        if (update) delete receipt.versions[role];
        record('deploying_' + role);
        const version = await runner.deploy(role, selected[role], account(role), configs[role].config.name);
        need(uuid(version) && (!update || version !== versions[role]));
        receipt.versions[role] = version;
        record('checking_' + role);
        await runner.checkVersion(role, version, account(role), configs[role].config.name);
    }
    if (update) {
        // Preserve the four running services and never toggle an active subscription.
        receipt.versions = { ...versions };
        await deploy('bridge');
        await resources('verify', true);
        await deploy('web');
        for (const role of roles) {
            await runner.checkVersion(role, receipt.versions[role], account(role), configs[role].config.name);
        }
    } else if (closing) {
        // Even a failed close must leave an explicit record of every unresolved component.
        const pending = [];
        for (const role of ['web', 'payments', 'bridge', 'relayer', 'recovery', 'catalog']) {
            try { await deploy(role); } catch { pending.push(role); }
        }
        try { await resources('disable'); } catch { pending.push('subscription'); }
        if (pending.length) {
            receipt.unresolved = pending;
            record('reconcile_close');
            throw new Error('direct_close_incomplete');
        }
    } else {
        for (const role of ['recovery', 'relayer', 'catalog', 'bridge']) await deploy(role);
        if (mode === 'acceptance') {
            record('enabling_subscription');
            await resources('enable');
            await resources('verify', true);
        }
        await deploy('payments');
        await deploy('web');
    }
    record('checking_public_routes');
    await runner.smoke(mode);
    record('verified');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const env = process.env;
        verifyDispatch(env);
        const [command, ...extra] = process.argv.slice(2);
        need(!extra.length);
        const path = resolve(env.RUNNER_TEMP, 'packet', 'metadata.json');
        if (command === 'metadata') {
            writeFileSync(path, JSON.stringify(metadata(env)), { flag: 'wx' });
        } else {
            need(command === 'apply' && env.DIRECT_PROTECTED === 'v2-testnet');
            const { runner } = await import('./direct-testnet-runner.mjs');
            await releaseDirect(env, JSON.parse(readFileSync(path, 'utf8')), runner(env));
        }
    } catch {
        console.error('Direct setup stopped. Check the receipt and reconcile before any new dispatch.');
        process.exitCode = 1;
    }
}
