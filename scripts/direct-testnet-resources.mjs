// Shared by protected direct-01 setup and read-only inventory. No credentials or provider operations at import time.
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { MEDIA_ACCOUNT, PAYMENTS_D1_NAME, READ_MODEL_D1_NAME, paymentsD1Id } from './v2-testnet-release.mjs';

export const DIRECT_QUEUE = 'youtick-direct-01-stream-events-testnet';
export const DIRECT_DLQ = 'youtick-direct-01-stream-events-dlq-testnet';
const subscriptionName = 'youtick-direct-01-stream-state';
const events = ['video_state.ready', 'video_state.errored'];
const subscriptions = 'event_subscriptions/subscriptions';
const queueSettings = { delivery_delay: 0, delivery_paused: false, message_retention_period: 86400 };
const tag = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) && !/^0+$/.test(value);

// Only locally constructed facts can reach a receipt. Never copy an exception or a provider message.
class CheckError extends Error {
    constructor(reason, status, code) {
        super('direct_resource_' + reason);
        this.facts = { reason };
        if (Number.isInteger(status) && status >= 100 && status <= 599) this.facts.status = status;
        if (Number.isSafeInteger(code) && code > 0 && code <= 99999999) this.facts.code = code;
    }
}

function requireState(ok, reason = 'mismatch') {
    if (!ok) throw new CheckError(reason);
}

function describe(error, check, page) {
    return { check, ...(error instanceof CheckError ? error.facts : { reason: 'unexpected' }),
        ...(page > 1 && { page }) };
}

class ResourceFailure extends Error {
    constructor(stage, check, page, error, created) {
        super('direct_resources_' + stage + '_failed');
        this.failure = { stage, ...describe(error, check, page) };
        this.created = created;
    }
}

export function safeResourceFailure(error) {
    return error instanceof ResourceFailure ? { failure: error.failure, created: error.created }
        : { failure: { stage: 'unknown', check: 'resources', reason: 'unexpected' }, created: {} };
}

// Cloudflare Queues may omit success and errors. Only a complete list or an
// identifiable creation result can provide evidence for the next setup step.
const optionalQueueFields = ['success', 'errors'];
function checkQueueResponse(body, status, listing) {
    const missing = [...optionalQueueFields, 'result'].filter(key => !Object.hasOwn(body ?? {}, key));
    const pageFields = { page: 'page_number', per_page: 'page_size', count: 'page_count', total_count: 'missing_total' };
    if (listing && !Object.hasOwn(body ?? {}, 'result_info')) missing.push('result_info');
    else if (listing) {
        for (const key of Object.keys(pageFields)) {
            if (!Object.hasOwn(body.result_info ?? {}, key)) missing.push('result_info.' + key);
        }
    }
    function fail(reason) {
        const error = new CheckError(reason, status);
        if (missing.length) error.facts.missing = missing;
        if (reason === 'invalid_errors') error.facts.errorsType = body.errors === null ? 'null' : typeof body.errors;
        throw error;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail('invalid_body');
    if (Object.hasOwn(body, 'success') && body.success !== true) fail('invalid_success');
    // A null error list needs an explicit success signal. All result checks still apply.
    const nullErrors = body.errors === null && Object.hasOwn(body, 'success') && body.success === true;
    if (Object.hasOwn(body, 'errors') && !Array.isArray(body.errors) && !nullErrors) fail('invalid_errors');
    if (!Object.hasOwn(body, 'result')) fail('missing_result');
    if (body.result === null) fail('null_result');
    if (listing) {
        if (!Array.isArray(body.result)) fail('not_a_list');
        if (missing.includes('result_info')) fail('missing_total');
        for (const [field, reason] of Object.entries(pageFields)) {
            if (missing.includes('result_info.' + field)) fail(reason);
        }
    } else if (typeof body.result !== 'object' || Array.isArray(body.result)) fail('invalid_result');
    for (const row of listing ? body.result : [body.result]) {
        const absentId = !Object.hasOwn(row ?? {}, 'queue_id');
        const absentName = !Object.hasOwn(row ?? {}, 'queue_name');
        if (absentId) missing.push('queue_id');
        if (absentName) missing.push('queue_name');
        if (absentId || absentName) fail(absentId ? 'missing_queue_id' : 'missing_queue_name');
    }
}

export function accountApi({ accountId, apiToken }, fetchImpl, { allowMissingWorker = false } = {}) {
    requireState(tag(accountId) && typeof apiToken === 'string' && /^[!-~]{1,4096}$/.test(apiToken), 'configuration');
    return async (path, method = 'GET', data) => {
        let response;
        try {
            response = await fetchImpl('https://api.cloudflare.com/client/v4/accounts/' + accountId + '/' + path, {
                method, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000),
                headers: { Authorization: 'Bearer ' + apiToken, 'Content-Type': 'application/json' },
                ...(data && { body: JSON.stringify(data) }),
            });
        } catch (error) {
            throw new CheckError(error instanceof DOMException && error.name === 'TimeoutError' ? 'timeout' : 'transport');
        }
        const { status } = response;
        const ok = status === 200 || (method === 'POST' && status === 201);
        let body;
        try { body = await response.json(); }
        catch { throw new CheckError(ok ? 'invalid_json' : 'http', status); }
        const errors = Array.isArray(body?.errors) ? body.errors : undefined;
        const code = errors?.[0]?.code;
        if (allowMissingWorker && method === 'GET' && status === 404
            && /^workers\/scripts\/[a-z0-9-]+\/deployments$/.test(path)
            && body?.success === false && body.result == null && errors?.length === 1 && code === 10007) return null;
        if (!ok) throw new CheckError('http', status, code);
        if (body?.success === false || errors?.length) throw new CheckError('provider', status, code);
        const queueList = method === 'GET' && /^queues\?page=[1-9][0-9]*&per_page=100$/.test(path);
        if (queueList || (method === 'POST' && path === 'queues')) checkQueueResponse(body, status, queueList);
        else if (body?.success !== true || !errors || !body.result) throw new CheckError('envelope', status);
        return body;
    };
}

// Never infer absence from a partial or changing inventory. The page counter is local.
async function list(api, path, id, name, cursor, report) {
    const items = new Map();
    let total;
    for (let page = 1; page <= 100; page++) {
        cursor.page = page;
        const body = await api(path + '?page=' + page + '&per_page=100');
        const { result, result_info: info } = body;
        if (report && path === 'queues') {
            if (body.errors === null) report.queueErrorsNull = true;
            report.queueOmissions = optionalQueueFields.filter(key => !Object.hasOwn(body, key) || report.queueOmissions?.includes(key));
        }
        requireState(Array.isArray(result), 'not_a_list');
        requireState(Number.isSafeInteger(info?.total_count) && info.total_count >= 0, 'missing_total');
        total ??= info.total_count;
        requireState(info.total_count === total, 'changing_total');
        requireState(info.page === page, 'page_number');
        requireState(info.per_page === 100, 'page_size');
        requireState(info.count === result.length, 'page_count');
        requireState(info.total_pages === undefined || info.total_pages === Math.ceil(total / 100)
            || (total === 0 && info.total_pages === 1), 'page_total');
        requireState(result.length === Math.min(total - items.size, 100), 'incomplete_page');
        for (const row of result) {
            requireState(typeof row?.[id] === 'string' && row[id] && typeof row[name] === 'string' && row[name], 'item_shape');
            requireState(!items.has(row[id]), 'duplicate_id');
            items.set(row[id], row);
        }
        if (items.size === total) return [...items.values()];
    }
    throw new CheckError('page_limit');
}

function match(rows, name, id, nameField = 'name', idField = 'uuid') {
    const matches = rows.filter(row => row[nameField] === name || row[idField] === id);
    if (id === undefined) return requireState(!matches.length, 'name_in_use');
    requireState(matches.length === 1 && matches[0][nameField] === name && matches[0][idField] === id, 'identity');
    return matches[0];
}

function connections(primary, media, previous, fetchImpl) {
    requireState(media.accountId === MEDIA_ACCOUNT.accountId && primary.accountId !== media.accountId, 'account_binding');
    requireState([primary.apiToken, media.apiToken].every(token => typeof token === 'string' && token.length >= 16), 'configuration');
    requireState(primary.apiToken !== media.apiToken, 'credentials_not_separate');
    for (const role of ['payments', 'catalog']) {
        const id = previous[role];
        try { requireState(typeof id === 'string' && paymentsD1Id(id)); }
        catch { throw new CheckError('invalid_legacy_' + role); }
    }
    requireState(previous.payments !== previous.catalog, 'legacy_ids');
    return { pay: accountApi(primary, fetchImpl), stream: accountApi(media, fetchImpl) };
}

// Share the exact lookups with the write preflight. A diagnostic can only observe presence.
// A partially read list or a mismatched legacy anchor always leaves its resources unknown.
async function inventoryLists({ pay, stream }, previous, cursor, ids, report) {
    const { databases } = planDirectTestnet();
    const sources = [
        { label: 'primary_d1', api: pay, path: 'd1/database', targets: { payments: databases.payments },
            legacy: 'payments', legacyName: PAYMENTS_D1_NAME },
        { label: 'media_d1', api: stream, path: 'd1/database', targets: { catalog: databases.catalog },
            legacy: 'catalog', legacyName: READ_MODEL_D1_NAME },
        { label: 'media_queues', api: stream, path: 'queues', targets: { queue: DIRECT_QUEUE, dlq: DIRECT_DLQ },
            id: 'queue_id', name: 'queue_name' },
        { label: 'media_subscriptions', api: stream, path: subscriptions, targets: { subscription: subscriptionName }, id: 'id' },
    ];
    const found = {};
    for (const source of sources) {
        const { label, api, path, targets, id = 'uuid', name = 'name', legacy, legacyName } = source;
        cursor.check = label;
        try {
            const rows = await list(api, path, id, name, cursor, report);
            cursor.page = 0;
            if (legacy) {
                cursor.check = 'legacy_' + legacy;
                match(rows, legacyName, previous[legacy], name, id);
            }
            for (const [role, target] of Object.entries(targets)) {
                cursor.check = role;
                if (report) report.resources[role] = rows.some(row => row[name] === target) ? 'present' : 'absent';
                else found[role] = match(rows, target, ids[role], name, id);
            }
            if (path === subscriptions) found.routes = rows;
        } catch (error) {
            if (!report) throw error;
            report.failures.push(describe(error, cursor.check, cursor.page));
        }
    }
    return found;
}

export async function inspectDirectInventory({ primary, media, previous, fetchImpl = fetch }) {
    const report = { clear: false, resources: {
        payments: 'unknown', catalog: 'unknown', queue: 'unknown', dlq: 'unknown', subscription: 'unknown',
    }, failures: [] };
    const cursor = { check: 'configuration', page: 0 };
    try {
        const read = (url, init) => {
            const root = 'https://api.cloudflare.com/client/v4/accounts/';
            const endpoint = url.split('?')[0];
            requireState(init.method === 'GET' && init.body === undefined && [
                root + primary.accountId + '/d1/database', root + media.accountId + '/d1/database',
                root + media.accountId + '/queues', root + media.accountId + '/' + subscriptions,
            ].includes(endpoint) && /\?page=[1-9][0-9]*&per_page=100$/.test(url), 'read_only');
            return fetchImpl(url, init);
        };
        const clients = connections(primary, media, previous, read);
        await inventoryLists(clients, previous, cursor, undefined, report);
        report.clear = !report.failures.length && Object.values(report.resources).every(value => value === 'absent');
    } catch (error) {
        report.failures.push(describe(error, cursor.check, cursor.page));
    }
    return report;
}

function checkQueue(queue, consumer, required) {
    requireState(queue.settings?.delivery_paused === false && queue.settings.message_retention_period === queueSettings.message_retention_period
        && queue.settings.delivery_delay === 0 && Array.isArray(queue.producers) && !queue.producers.length
        && queue.producers_total_count === 0 && Array.isArray(queue.consumers) && queue.consumers_total_count === queue.consumers.length);
    if (!queue.consumers.length) return requireState(!required);
    const [entry] = queue.consumers;
    const names = [entry.script_name, entry.service, entry.script].filter(name => name !== undefined);
    requireState(required && consumer && queue.consumers.length === 1 && entry.type === 'worker' && names.length
        && names.every(name => name === consumer) && (entry.environment === undefined || entry.environment === 'production')
        && entry.dead_letter_queue === DIRECT_DLQ && entry.settings?.batch_size === 10
        && entry.settings.max_concurrency === 1 && entry.settings.max_retries === 3 && entry.settings.max_wait_time_ms === 5000);
}

function checkSubscription(row, queue, active) {
    requireState(tag(row.id) && row.name === subscriptionName && row.source?.type === 'stream'
        && row.destination?.type === 'queues.queue' && row.destination.queue_id === queue
        && Array.isArray(row.events) && row.events.length === events.length && events.every(event => row.events.includes(event))
        && typeof row.enabled === 'boolean' && (active === 'either' || row.enabled === active));
}

function checkIds(ids, previous) {
    requireState(ids && Object.keys(ids).length === 5 && [ids.queue, ids.dlq, ids.subscription].every(tag)
        && new Set([ids.queue, ids.dlq, ids.subscription]).size === 3);
    for (const id of [ids.payments, ids.catalog]) requireState(typeof id === 'string' && paymentsD1Id(id));
    requireState(new Set([previous.payments, previous.catalog, ids.payments, ids.catalog]).size === 4);
}

// Provision creates only. A partial run requires owner reconciliation, never automatic adoption or cleanup.
// Verify is read-only. Enable and disable can only patch the enabled bit of the pinned subscription.
export async function directResources({ mode, primary, media, previous, expected, active = false, fetchImpl = fetch }) {
    const created = {};
    let step = 'input';
    const cursor = { check: 'configuration', page: 0 };
    try {
        const { databases, workers } = planDirectTestnet();
        const provision = mode === 'provision';
        requireState(['provision', 'verify', 'enable', 'disable'].includes(mode)
            && (mode === 'verify' ? [true, false, 'either'].includes(active) : active === false), 'mode');
        const { pay, stream } = connections(primary, media, previous, fetchImpl);
        if (provision) requireState(expected === undefined, 'unexpected_pins');
        else checkIds(expected, previous);
        const ids = provision ? created : { ...expected };

        async function inventory(allowMissing, enabled) {
            const { queue, dlq, subscription: route, routes } = await inventoryLists({ pay, stream }, previous, cursor, ids);
            if (allowMissing) return;
            cursor.check = 'subscription_policy';
            checkSubscription(route, ids.queue, enabled);
            if (mode !== 'disable' && active !== 'either') {
                requireState(routes.every(row => row.id === route.id || (tag(row.destination?.queue_id)
                    && row.destination.queue_id !== ids.queue && row.destination.queue_id !== ids.dlq)));
                cursor.check = 'queue_policy';
                checkQueue(queue, workers.bridge.name, mode === 'enable' || active === true);
                cursor.check = 'dlq_policy';
                checkQueue(dlq, null, false);
            }
            return route;
        }

        step = 'preflight';
        const before = await inventory(provision, mode === 'verify' ? active : 'either');
        if (provision) {
            for (const [role, api] of [['payments', pay], ['catalog', stream]]) {
                step = role;
                cursor.check = 'create_' + role;
                const { result } = await api('d1/database', 'POST', { name: databases[role] });
                requireState(result.name === databases[role] && typeof result.uuid === 'string' && paymentsD1Id(result.uuid)
                    && ![previous.payments, previous.catalog, created.payments].includes(result.uuid));
                created[role] = result.uuid;
            }
            for (const [role, name] of [['queue', DIRECT_QUEUE], ['dlq', DIRECT_DLQ]]) {
                step = role;
                cursor.check = 'create_' + role;
                const { result } = await stream('queues', 'POST', { queue_name: name, settings: queueSettings });
                requireState(result.queue_name === name && tag(result.queue_id) && result.queue_id !== created.queue);
                created[role] = result.queue_id;
            }
            step = 'subscription';
            cursor.check = 'create_subscription';
            const { result } = await stream(subscriptions, 'POST', {
                name: subscriptionName, enabled: false, source: { type: 'stream' },
                destination: { type: 'queues.queue', queue_id: created.queue }, events,
            });
            checkSubscription(result, created.queue, false);
            requireState(![created.queue, created.dlq].includes(result.id));
            created.subscription = result.id;
        } else if (mode === 'verify' || before.enabled === (mode === 'enable')) return ids;
        else {
            step = mode;
            cursor.check = mode;
            const enabled = mode === 'enable';
            const { result } = await stream(subscriptions + '/' + ids.subscription, 'PATCH', { enabled });
            checkSubscription(result, ids.queue, enabled);
            requireState(result.id === ids.subscription);
        }
        step = 'postcheck';
        await inventory(false, mode === 'enable');
        return ids;
    } catch (error) {
        throw new ResourceFailure(step, cursor.check, cursor.page, error, created);
    }
}
