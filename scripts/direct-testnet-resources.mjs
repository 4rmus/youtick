// Only imported by the protected direct-01 setup. No credentials or provider operations at import time.
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { MEDIA_ACCOUNT, PAYMENTS_D1_NAME, READ_MODEL_D1_NAME, paymentsD1Id } from './v2-testnet-release.mjs';

export const DIRECT_QUEUE = 'youtick-direct-01-stream-events-testnet';
export const DIRECT_DLQ = 'youtick-direct-01-stream-events-dlq-testnet';
const subscriptionName = 'youtick-direct-01-stream-state';
const events = ['video_state.ready', 'video_state.errored'];
const subscriptions = 'event_subscriptions/subscriptions';
const queueSettings = { delivery_delay: 0, delivery_paused: false, message_retention_period: 86400 };
const tag = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) && !/^0+$/.test(value);

function requireState(ok) {
    if (!ok) throw new Error('direct_resource_mismatch');
}

export function accountApi({ accountId, apiToken }, fetchImpl, { allowMissingWorker = false } = {}) {
    requireState(tag(accountId) && typeof apiToken === 'string' && /^[!-~]{1,4096}$/.test(apiToken));
    return async (path, method = 'GET', data) => {
        const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${accountId}/${path}`, {
            method, cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000),
            headers: { Authorization: 'Bearer ' + apiToken, 'Content-Type': 'application/json' },
            ...(data && { body: JSON.stringify(data) }),
        });
        const body = await response.json();
        if (allowMissingWorker && method === 'GET' && response.status === 404
            && /^workers\/scripts\/[a-z0-9-]+\/deployments$/.test(path)
            && body?.success === false && body.result == null && Array.isArray(body.errors)
            && body.errors.length === 1 && body.errors[0]?.code === 10007) return null;
        requireState(response.status === 200 || (method === 'POST' && response.status === 201));
        requireState(body?.success === true && Array.isArray(body.errors) && !body.errors.length && body.result);
        return body;
    };
}

// Never infer that a resource is absent from a partial or changing list.
async function list(api, path, id, name) {
    const items = new Map();
    let total;
    for (let page = 1; page <= 100; page++) {
        const { result, result_info: info } = await api(path + '?page=' + page + '&per_page=100');
        total ??= info?.total_count;
        const pages = Math.ceil(total / 100);
        requireState(Array.isArray(result) && Number.isSafeInteger(total) && total >= 0 && info.total_count === total
            && info.page === page && info.per_page === 100 && info.count === result.length
            && (info.total_pages === undefined || info.total_pages === pages || (total === 0 && info.total_pages === 1))
            && result.length === Math.min(total - items.size, 100));
        for (const row of result) {
            requireState(typeof row[id] === 'string' && row[id] && !items.has(row[id])
                && typeof row[name] === 'string' && row[name]);
            items.set(row[id], row);
        }
        if (items.size === total) return [...items.values()];
    }
    throw new Error('direct_resource_limit');
}

function match(rows, name, id, nameField = 'name', idField = 'uuid') {
    const matches = rows.filter(row => row[nameField] === name || row[idField] === id);
    if (id === undefined) return requireState(!matches.length);
    requireState(matches.length === 1 && matches[0][nameField] === name && matches[0][idField] === id);
    return matches[0];
}

function checkQueue(queue, consumer, required) {
    requireState(queue.settings?.delivery_paused === false && queue.settings.message_retention_period === queueSettings.message_retention_period
        && queue.settings.delivery_delay === 0 && Array.isArray(queue.producers) && !queue.producers.length
        && queue.producers_total_count === 0 && Array.isArray(queue.consumers) && queue.consumers_total_count === queue.consumers.length);
    if (!queue.consumers.length) return requireState(!required);
    const [entry] = queue.consumers;
    const names = [entry.script_name, entry.service, entry.script].filter(name => name !== undefined);
    requireState(consumer && queue.consumers.length === 1 && entry.type === 'worker' && names.length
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
    try {
        const { databases, workers } = planDirectTestnet();
        const provision = mode === 'provision';
        requireState(['provision', 'verify', 'enable', 'disable'].includes(mode)
            && (mode === 'verify' ? [true, false, 'either'].includes(active) : active === false)
            && media.accountId === MEDIA_ACCOUNT.accountId && primary.accountId !== media.accountId
            && primary.apiToken !== media.apiToken);
        requireState(previous.payments !== previous.catalog);
        for (const id of [previous.payments, previous.catalog]) requireState(typeof id === 'string' && paymentsD1Id(id));
        if (provision) requireState(expected === undefined);
        else checkIds(expected, previous);
        const ids = provision ? created : { ...expected };
        const pay = accountApi(primary, fetchImpl);
        const stream = accountApi(media, fetchImpl);

        async function inventory(allowMissing, enabled) {
            const paymentDbs = await list(pay, 'd1/database', 'uuid', 'name');
            const catalogDbs = await list(stream, 'd1/database', 'uuid', 'name');
            // Anchor each account to its own existing database. Never query or migrate its contents.
            match(paymentDbs, PAYMENTS_D1_NAME, previous.payments);
            match(catalogDbs, READ_MODEL_D1_NAME, previous.catalog);
            match(paymentDbs, databases.payments, ids.payments);
            match(catalogDbs, databases.catalog, ids.catalog);
            const queues = await list(stream, 'queues', 'queue_id', 'queue_name');
            const queue = match(queues, DIRECT_QUEUE, ids.queue, 'queue_name', 'queue_id');
            const dlq = match(queues, DIRECT_DLQ, ids.dlq, 'queue_name', 'queue_id');
            const routes = await list(stream, subscriptions, 'id', 'name');
            const route = match(routes, subscriptionName, ids.subscription, 'name', 'id');
            if (allowMissing) return;
            checkSubscription(route, ids.queue, enabled);
            if (mode !== 'disable' && active !== 'either') {
                requireState(routes.every(row => row.id === route.id || (tag(row.destination?.queue_id)
                    && row.destination.queue_id !== ids.queue && row.destination.queue_id !== ids.dlq)));
                checkQueue(queue, workers.bridge.name, mode === 'enable' || active === true);
                checkQueue(dlq, null, false);
            }
            return route;
        }

        step = 'preflight';
        const before = await inventory(provision, mode === 'verify' ? active : 'either');
        if (provision) {
            for (const [role, api] of [['payments', pay], ['catalog', stream]]) {
                step = role;
                const { result } = await api('d1/database', 'POST', { name: databases[role] });
                requireState(result.name === databases[role] && typeof result.uuid === 'string' && paymentsD1Id(result.uuid)
                    && ![previous.payments, previous.catalog, created.payments].includes(result.uuid));
                created[role] = result.uuid;
            }
            for (const [role, name] of [['queue', DIRECT_QUEUE], ['dlq', DIRECT_DLQ]]) {
                step = role;
                const { result } = await stream('queues', 'POST', { queue_name: name, settings: queueSettings });
                requireState(result.queue_name === name && tag(result.queue_id) && result.queue_id !== created.queue);
                created[role] = result.queue_id;
            }
            step = 'subscription';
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
            const enabled = mode === 'enable';
            const { result } = await stream(subscriptions + '/' + ids.subscription, 'PATCH', { enabled });
            checkSubscription(result, ids.queue, enabled);
            requireState(result.id === ids.subscription);
        }
        step = 'postcheck';
        await inventory(false, mode === 'enable');
        return ids;
    } catch {
        // Provider responses and transport errors can contain request headers and credentials.
        throw Object.assign(new Error('direct_resources_' + step + '_failed'), { created });
    }
}
