import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectDirectInventory, directResources, DIRECT_QUEUE, DIRECT_DLQ } from './direct-testnet-resources.mjs';
import { planDirectTestnet } from './prepare-direct-testnet.mjs';
import { MEDIA_ACCOUNT, PAYMENTS_D1_NAME, READ_MODEL_D1_NAME } from './v2-testnet-release.mjs';

const { databases, workers } = planDirectTestnet();
const primary = { accountId: '1'.repeat(32), apiToken: 'local-primary-only' };
const media = { accountId: MEDIA_ACCOUNT.accountId, apiToken: 'local-media-only' };
const primaryRoot = 'https://api.cloudflare.com/client/v4/accounts/' + primary.accountId;
const mediaRoot = 'https://api.cloudflare.com/client/v4/accounts/' + media.accountId;
const uuid = digit => '12345678-1234-1234-1234-' + digit.repeat(12);
const previous = { payments: uuid('1'), catalog: uuid('2') };
const expected = { payments: uuid('3'), catalog: uuid('4'), queue: '5'.repeat(32), dlq: '6'.repeat(32), subscription: '7'.repeat(32) };
const streamPath = '/event_subscriptions/subscriptions';
const consumer = {
    type: 'worker', script_name: workers.bridge.name, dead_letter_queue: DIRECT_DLQ,
    settings: { batch_size: 10, max_wait_time_ms: 5000, max_retries: 3, max_concurrency: 1 },
};

function fixture(intercept) {
    const payments = [{ uuid: previous.payments, name: PAYMENTS_D1_NAME }];
    const catalog = [{ uuid: previous.catalog, name: READ_MODEL_D1_NAME }];
    const queues = [], subscriptions = [], writes = [], reads = [];
    const lists = new Map([
        [primaryRoot + '/d1/database', payments], [mediaRoot + '/d1/database', catalog],
        [mediaRoot + '/queues', queues], [mediaRoot + streamPath, subscriptions],
    ]);
    const reply = (result, extra = {}) => Response.json({ success: true, errors: [], result, ...extra });
    const fetchImpl = async (url, options) => {
        const { origin, pathname, searchParams } = new URL(url);
        const endpoint = origin + pathname;
        const headers = new Headers(options.headers);
        assert.equal(headers.get('Authorization'), 'Bearer ' + (endpoint.startsWith(primaryRoot + '/') ? primary : media).apiToken);
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'omit');
        assert.ok(options.signal);
        const list = lists.get(endpoint);
        if (options.method === 'GET') {
            reads.push(endpoint);
            if (list) {
                const page = Number(searchParams.get('page'));
                const per_page = Number(searchParams.get('per_page'));
                const items = list.slice((page - 1) * per_page, page * per_page);
                const result_info = { page, per_page, count: items.length, total_count: list.length };
                if (!endpoint.endsWith('/d1/database')) result_info.total_pages = Math.ceil(list.length / per_page);
                return intercept?.({ endpoint, result_info, items }) ?? reply(items, { result_info });
            }
            if (endpoint === mediaRoot + streamPath + '/' + expected.subscription) return reply(subscriptions[0]);
            throw new Error('Unexpected GET');
        }
        const body = JSON.parse(options.body);
        writes.push([options.method, endpoint, body]);
        if (options.method === 'PATCH') {
            assert.equal(endpoint, mediaRoot + streamPath + '/' + expected.subscription);
            assert.deepEqual(Object.keys(body), ['enabled']);
            Object.assign(subscriptions[0], body);
            return reply(subscriptions[0]);
        }
        assert.equal(options.method, 'POST');
        let result;
        if (list === queues) {
            result = { ...body, queue_id: body.queue_name === DIRECT_QUEUE ? expected.queue : expected.dlq,
                consumers: [], producers: [], consumers_total_count: 0, producers_total_count: 0 };
        } else if (list === subscriptions) result = { ...body, id: expected.subscription };
        else result = { ...body, uuid: list === payments ? expected.payments : expected.catalog };
        list.push(result);
        return intercept?.({ endpoint, result }) ?? reply(result);
    };
    const run = (mode = 'provision', extra = {}) => directResources({ mode, primary, media, previous,
        ...(mode !== 'provision' && { expected }), fetchImpl, ...extra });
    const attach = () => {
        queues[0].consumers.push(structuredClone(consumer));
        queues[0].consumers_total_count = 1;
    };
    const inspect = (extra = {}) => inspectDirectInventory({ primary, media, previous, fetchImpl, ...extra });
    return { inspect, run, attach, payments, catalog, queues, subscriptions, writes, reads };
}

test('provisions only fresh resources, defaults to inactive and verifies explicit IDs without writes', async () => {
    const { run, subscriptions, writes } = fixture();
    assert.deepEqual(await run(), expected);
    assert.deepEqual(writes.map(([method, url]) => [method, url]), [
        ['POST', primaryRoot + '/d1/database'], ['POST', mediaRoot + '/d1/database'],
        ['POST', mediaRoot + '/queues'], ['POST', mediaRoot + '/queues'], ['POST', mediaRoot + streamPath],
    ]);
    assert.deepEqual(writes.slice(0, 2).map(item => item[2]), [{ name: databases.payments }, { name: databases.catalog }]);
    assert.deepEqual(writes.slice(2, 4).map(item => item[2].queue_name), [DIRECT_QUEUE, DIRECT_DLQ]);
    assert.deepEqual(subscriptions[0], {
        id: expected.subscription, name: 'youtick-direct-01-stream-state', source: { type: 'stream' },
        destination: { type: 'queues.queue', queue_id: expected.queue }, events: ['video_state.ready', 'video_state.errored'], enabled: false,
    });
    assert.deepEqual(await run('verify'), expected);
    await assert.rejects(run());
    await assert.rejects(run('enable'));
    await assert.rejects(run('verify', { active: true }));
    assert.equal(writes.length, 5);
});

test('enables only the reviewed consumer and disables the pinned subscription without touching the existing webhook', async () => {
    const { run, attach, writes, subscriptions } = fixture();
    await run();
    attach();
    await assert.rejects(run('verify'), error => error.failure.check === 'queue_policy');
    assert.equal(writes.length, 5);
    assert.deepEqual(await run('enable'), expected);
    assert.deepEqual(await run('enable'), expected);
    assert.equal(subscriptions[0].enabled, true);
    await assert.rejects(run('verify'));
    assert.deepEqual(await run('verify', { active: true }), expected);
    assert.deepEqual(await run('verify', { active: 'either' }), expected);
    assert.deepEqual(await run('disable'), expected);
    assert.deepEqual(await run('disable'), expected);
    assert.equal(subscriptions[0].enabled, false);
    assert.deepEqual(writes.slice(5).map(([method, url, body]) => [method, url, body.enabled]), [
        ['PATCH', mediaRoot + streamPath + '/' + expected.subscription, true],
        ['PATCH', mediaRoot + streamPath + '/' + expected.subscription, false],
    ]);
});

test('rejects an occupied name on a later page, incomplete lists and legacy identity drift before any write', async () => {
    const late = fixture();
    for (let i = 0; i < 101; i++) late.catalog.push({ uuid: uuid('5').slice(0, -4) + String(i).padStart(4, '0'), name: 'other-' + i });
    late.catalog.push({ uuid: expected.catalog, name: databases.catalog });
    await assert.rejects(late.run());
    assert.ok(late.reads.filter(url => url === mediaRoot + '/d1/database').length > 1);
    assert.equal(late.writes.length, 0);
    for (const update of [
        state => state.payments[0].uuid = expected.payments,
        state => state.catalog[0].name = 'unexpected',
        state => state.queues.push({ queue_name: DIRECT_DLQ, queue_id: expected.dlq }),
        state => state.subscriptions.push({ name: 'youtick-direct-01-stream-state', id: expected.subscription }),
    ]) {
        const state = fixture();
        update(state);
        await assert.rejects(state.run());
        assert.equal(state.writes.length, 0);
    }
    for (const bad of [{ page: 2 }, { count: 0 }, { total_count: 2 }, { total_pages: 5 }]) {
        const state = fixture(({ result_info, items }) => Response.json({ success: true, errors: [],
            result: items, result_info: { ...result_info, ...bad } }));
        await assert.rejects(state.run());
        assert.equal(state.writes.length, 0);
    }
});

test('no account substitution, stale D1, aliases, unknown modes or unpinned updates', async () => {
    const { run, reads, writes } = fixture();
    for (const mismatch of [
        { primary: media }, { media: primary }, { media: { ...media, accountId: '2'.repeat(32) } },
        { primary: { ...primary, accountId: '../bad' } }, { previous: { ...previous, catalog: previous.payments } },
        { previous: { ...previous, payments: '00000000-0000-0000-0000-000000000000' } },
        { expected }, { mode: 'upsert' },
    ]) await assert.rejects(run('provision', mismatch));
    for (const pins of [undefined, { ...expected, payments: previous.catalog }, { ...expected, catalog: previous.payments },
        { ...expected, payments: expected.catalog }, { ...expected, subscription: '../bad' }, { ...expected, dlq: expected.queue }]) {
        await assert.rejects(run('enable', { expected: pins }));
    }
    assert.equal(reads.length, 0);
    assert.equal(writes.length, 0);
});

test('a partial or ambiguous create is never retried and reports only confirmed IDs', async () => {
    for (const fail of [() => { throw new Error('private-marker'); },
        () => Response.json({ success: false, errors: [{ message: 'private-marker' }] }),
        () => Response.json({ success: true, errors: [], result: { uuid: previous.payments, name: databases.catalog } })]) {
        const state = fixture(({ endpoint, result }) => {
            if (result && endpoint === mediaRoot + '/d1/database') return fail();
        });
        await assert.rejects(state.run(), error => {
            assert.deepEqual(error.created, { payments: expected.payments });
            assert.equal(error.failure.stage, 'catalog');
            assert.equal(error.failure.check, 'create_catalog');
            assert.doesNotMatch(error.message + JSON.stringify(error), /private-marker|local-primary-only|local-media-only/);
            return true;
        });
        assert.equal(state.writes.length, 2);
        await assert.rejects(state.run());
        assert.equal(state.writes.length, 2);
    }
});

test('rejects drift in queue ownership, event filters, resource names or IDs before enabling', async () => {
    for (const change of [
        s => s.payments[1].uuid = uuid('7'),
        s => s.queues[0].queue_name = 'other',
        s => s.queues[0].producers.push({ type: 'worker', script: 'foreign' }),
        s => s.queues[0].consumers[0].script_name = 'other',
        s => s.queues[0].consumers[0].dead_letter_queue = 'legacy',
        s => s.queues[0].consumers[0].settings.max_retries = 12,
        s => s.queues[1].consumers.push(consumer),
        s => s.subscriptions[0].source.type = 'kv',
        s => s.subscriptions[0].destination.queue_id = expected.dlq,
        s => s.subscriptions[0].events.push('video_state.updated'),
        s => s.subscriptions.push({ ...s.subscriptions[0], id: 'a'.repeat(32), name: 'unrelated' }),
    ]) {
        const state = fixture();
        await state.run();
        state.attach();
        change(state);
        await assert.rejects(state.run('enable'));
        assert.equal(state.writes.length, 5);
    }
});

test('a subscription cannot be enabled if provider metadata changes between the request and verification', async () => {
    let invalid = false;
    const state = fixture(({ endpoint, items }) => {
        if (invalid && endpoint === mediaRoot + streamPath && items?.[0].enabled) items[0].enabled = false;
    });
    await state.run();
    state.attach();
    invalid = true;
    await assert.rejects(state.run('enable'), /direct_resources_postcheck_failed/);
    assert.equal(state.writes.filter(([verb]) => verb === 'PATCH').length, 1);
});

test('emergency disable survives consumer drift but requires the original event destination', async () => {
    const state = fixture();
    await state.run();
    state.attach();
    await state.run('enable');
    const [route] = state.subscriptions;
    const [queue] = state.queues;
    queue.consumers[0].script_name = 'unexpected';
    await assert.rejects(state.run('verify', { active: true }));
    assert.deepEqual(await state.run('verify', { active: 'either' }), expected);
    route.destination.queue_id = 'b'.repeat(32);
    await assert.rejects(state.run('disable'));
    assert.equal(route.enabled, true);
    route.destination.queue_id = expected.queue;
    assert.deepEqual(await state.run('disable'), expected);
    assert.equal(route.enabled, false);
});

test('Wrangler service consumer is accepted only for the direct default environment', async () => {
    const state = fixture();
    await state.run();
    state.attach();
    const [entry] = state.queues[0].consumers;
    entry.service = entry.script_name;
    delete entry.script_name;
    entry.environment = 'preview';
    await assert.rejects(state.run('enable'));
    entry.environment = 'production';
    await state.run('enable');
    assert.equal(state.subscriptions[0].enabled, true);
});

test('inventory issues only four fixed GET lists and never adopts a partial setup', async () => {
    const s = fixture();
    const clean = await s.inspect();
    assert.equal(clean.clear, true);
    assert.deepEqual(clean.resources, { payments: 'absent', catalog: 'absent', queue: 'absent', dlq: 'absent', subscription: 'absent' });
    assert.deepEqual(s.reads, [primaryRoot + '/d1/database', mediaRoot + '/d1/database',
        mediaRoot + '/queues', mediaRoot + streamPath]);
    s.payments.push({ uuid: expected.payments, name: databases.payments });
    s.queues.push({ queue_name: DIRECT_DLQ, queue_id: expected.dlq });
    const partial = await s.inspect();
    assert.equal(partial.clear, false);
    assert.equal(partial.resources.payments, 'present');
    assert.equal(partial.resources.dlq, 'present');
    assert.equal(partial.resources.queue, 'absent');
    assert.deepEqual(s.writes, []);
    for (const marker of [expected.payments, expected.dlq, primary.accountId, media.apiToken, databases.payments]) {
        assert.ok(!JSON.stringify(partial).includes(marker));
    }
});

test('one failed list leaves unrelated observations available without disclosing the response', async () => {
    for (const [reply, reason] of [
        [() => Response.json({ errors: [{ code: 10000, message: 'private-marker' }] }, { status: 403 }), 'http'],
        [() => Response.json({ errors: [{ code: 'private-marker' }], success: false }), 'provider'],
        [() => new Response('private-marker', { status: 429 }), 'http'],
        [() => new Response('private-marker'), 'invalid_json'],
        [() => { throw Object.assign(new Error('private-marker'), { reason: 'private-marker' }); }, 'transport'],
        [() => Response.json({ success: true, errors: [], result: [] }), 'missing_total'],
    ]) {
        const s = fixture(({ endpoint }) => endpoint === mediaRoot + '/queues' ? reply() : undefined);
        const result = await s.inspect();
        assert.equal(result.clear, false);
        assert.equal(result.resources.queue, 'unknown');
        assert.equal(result.resources.dlq, 'unknown');
        assert.equal(result.resources.subscription, 'absent');
        assert.equal(result.resources.payments, 'absent');
        assert.equal(result.failures[0].check, 'media_queues');
        assert.equal(result.failures[0].reason, reason);
        assert.equal(s.reads.length, 4);
        assert.deepEqual(s.writes, []);
        assert.doesNotMatch(JSON.stringify(result), /private-marker|local-primary-only|local-media-only|cloudflare\.com/);
    }
});

test('wrong identities and incomplete pagination remain blockers for both paths', async () => {
    for (const [change, reason] of [[{ per_page: 20 }, 'page_size'], [{ total_count: 2 }, 'incomplete_page'],
        [{ page: 2 }, 'page_number'], [{ count: 7 }, 'page_count'], [{ total_pages: 9 }, 'page_total']]) {
        const s = fixture(({ endpoint, result_info, items }) => endpoint === primaryRoot + '/d1/database'
            ? Response.json({ success: true, errors: [], result: items, result_info: { ...result_info, ...change } }) : undefined);
        const result = await s.inspect();
        assert.equal(result.resources.payments, 'unknown');
        assert.equal(result.failures[0].reason, reason);
        await assert.rejects(s.run(), error => error.failure.reason === reason);
        assert.deepEqual(s.writes, []);
    }
    const s = fixture();
    s.catalog[0].uuid = uuid('9');
    const result = await s.inspect();
    assert.equal(result.clear, false);
    assert.equal(result.failures[0].check, 'legacy_catalog');
    assert.equal(result.resources.catalog, 'unknown');
    assert.deepEqual(s.writes, []);
    const bad = fixture();
    assert.equal((await bad.inspect({ media: primary })).clear, false);
    assert.deepEqual(bad.reads, []);
});

test('diagnostics bound to the preflight never create resources, even on second-page ambiguity', async () => {
    const s = fixture(({ endpoint, result_info }) => endpoint === mediaRoot + '/queues' && result_info.page === 2
        ? Response.json({ success: false, errors: [{ code: 12345, message: 'private-marker' }] }, { status: 403 }) : undefined);
    for (let i = 0; i < 101; i++) s.queues.push({ queue_id: String(i), queue_name: 'queue-' + i });
    const r = await s.inspect();
    assert.deepEqual(r.failures, [{ check: 'media_queues', reason: 'http', status: 403, code: 12345, page: 2 }]);
    assert.equal(r.resources.queue, 'unknown');
    assert.equal(r.resources.dlq, 'unknown');
    assert.equal(s.writes.length, 0);
});

test('an ambiguous first write is distinguished from preflight and never replayed', async () => {
    const s = fixture(({ result }) => result && Response.json({
        errors: [{ code: 999999999, message: 'private-marker' }], success: false,
    }, { status: 503 }));
    await assert.rejects(s.run(), error => {
        assert.deepEqual(error.failure, { stage: 'payments', check: 'create_payments', reason: 'http', status: 503 });
        assert.deepEqual(error.created, {});
        return true;
    });
    assert.equal(s.writes.length, 1);
    assert.equal((await s.inspect()).resources.payments, 'present');
    await assert.rejects(s.run(), error => error.failure.check === 'payments' && error.failure.reason === 'name_in_use');
    assert.equal(s.writes.length, 1);
});

test('Queues can omit success and errors on complete lists and verified creates', async () => {
    for (const [flags, omitted] of [[{ success: true }, ['errors']], [{ errors: [] }, ['success']], [{}, ['success', 'errors']]]) {
        const s = fixture(({ endpoint, result_info, items, result }) => {
            if (endpoint === mediaRoot + '/queues') return Response.json({ ...flags, result: items ?? result, result_info,
                messages: ['private-marker'], 'private-marker': 'private-marker' });
        });
        const report = await s.inspect();
        assert.equal(report.clear, true);
        assert.deepEqual(report.queueOmissions, omitted);
        assert.doesNotMatch(JSON.stringify(report), /private-marker/);
        assert.deepEqual(s.writes, []);
        assert.deepEqual(await s.run(), expected);
        assert.deepEqual(await s.run('verify'), expected);
        assert.equal(s.writes.length, 5);
        assert.equal((await s.inspect()).resources.queue, 'present');
        await assert.rejects(s.run(), error => error.failure.reason === 'name_in_use');
        assert.equal(s.writes.length, 5);
    }
});

test('Queues accept null errors with explicit success and fully verified results', async () => {
    const s = fixture(({ endpoint, result_info, items, result }) => {
        if (endpoint === mediaRoot + '/queues') return Response.json({
            success: true, errors: null, messages: null, result: items ?? result, result_info,
        });
    });
    const report = await s.inspect();
    assert.deepEqual(report.failures, []);
    assert.equal(report.clear, true);
    assert.equal(report.queueErrorsNull, true);
    assert.deepEqual(report.queueOmissions, []);
    assert.deepEqual(s.writes, []);
    assert.deepEqual(await s.run(), expected);
    assert.deepEqual(await s.run('verify'), expected);
    assert.equal((await s.inspect()).resources.queue, 'present');
    await assert.rejects(s.run(), error => error.failure.reason === 'name_in_use');
    assert.equal(s.writes.length, 5);
});

test('incomplete or malformed queue responses never certify absence or allow a write', async () => {
    for (const [change, reason] of [
        [{ result: undefined }, 'missing_result'], [{ result: null }, 'null_result'], [{ result: {} }, 'not_a_list'],
        [{ errors: null }, 'invalid_errors'], [{ errors: 'private-marker' }, 'invalid_errors'],
        [{ success: true, errors: { message: 'private-marker' } }, 'invalid_errors'],
        [{ success: true, errors: false }, 'invalid_errors'], [{ success: true, errors: 0 }, 'invalid_errors'],
        [{ success: false, errors: null }, 'provider'], [{ success: true, errors: [{ code: 10000 }] }, 'provider'],
        [{ success: true, errors: null, result: null }, 'null_result'],
        [{ success: true, errors: null, result_info: undefined }, 'missing_total'],
        [{ success: true, errors: null, result: [{ queue_name: 'private-marker' }] }, 'missing_queue_id'],
        [{ success: null }, 'invalid_success'], [{ success: 'private-marker' }, 'invalid_success'],
        [{ success: false }, 'provider'], [{ errors: [{ message: 'private-marker' }] }, 'provider'],
        [{ result_info: undefined }, 'missing_total'], [{ result_info: { total_count: 0 } }, 'page_number'],
        [{ result: [{ queue_name: 'private-marker', queue_id: '' }] }, 'item_shape'],
        [{ result: [{ queue_name: false, queue_id: 'private-marker' }] }, 'item_shape'],
        [{ result: [{ queue_name: 'private-marker' }] }, 'missing_queue_id'],
        [{ result: [{ queue_id: 'private-marker' }] }, 'missing_queue_name'],
    ]) {
        const s = fixture(({ endpoint, result_info }) => {
            if (endpoint !== mediaRoot + '/queues') return;
            if (Array.isArray(change.result)) Object.assign(result_info, { count: 1, total_count: 1, total_pages: 1 });
            return Response.json({ result: [], result_info, ...change, 'private-marker': 'private-marker' });
        });
        const report = await s.inspect();
        assert.equal(report.clear, false);
        assert.equal(report.resources.queue, 'unknown');
        assert.equal(report.resources.dlq, 'unknown');
        assert.equal(report.resources.subscription, 'absent');
        assert.equal(report.failures[0].reason, reason);
        if (reason === 'invalid_errors') {
            assert.equal(report.failures[0].errorsType, change.errors === null ? 'null' : typeof change.errors);
        }
        assert.doesNotMatch(JSON.stringify(report), /private-marker/);
        await assert.rejects(s.run(), error => {
            assert.deepEqual(error.failure, { stage: 'preflight', ...report.failures[0] });
            return true;
        });
        assert.deepEqual(s.writes, []);
    }
});

test('a successful null error list cannot mask a malformed second queue page', async () => {
    const s = fixture(({ endpoint, result_info, items }) => {
        if (endpoint !== mediaRoot + '/queues') return;
        const errors = result_info.page === 1 ? null : { message: 'private-marker' };
        return Response.json({ success: true, errors, result: items, result_info });
    });
    for (let i = 0; i < 101; i++) s.queues.push({ queue_id: String(i), queue_name: 'queue-' + i });
    const report = await s.inspect();
    assert.equal(report.queueErrorsNull, true);
    assert.equal(report.clear, false);
    assert.equal(report.resources.queue, 'unknown');
    assert.equal(report.resources.dlq, 'unknown');
    assert.deepEqual(report.failures, [{ check: 'media_queues', status: 200, reason: 'invalid_errors', errorsType: 'object', page: 2 }]);
    await assert.rejects(s.run(), error => error.failure.page === 2 && error.failure.reason === 'invalid_errors');
    assert.deepEqual(s.writes, []);
});

test('reports only fixed missing fields on a later queue page and preserves uncertainty', async () => {
    const s = fixture(({ endpoint, result_info, items }) => {
        if (endpoint !== mediaRoot + '/queues') return;
        if (result_info.page === 1) return Response.json({ result: items, result_info });
        return Response.json({ success: true, 'private-marker': true, result_info: { total_count: 101 } });
    });
    for (let i = 0; i < 101; i++) s.queues.push({ queue_id: String(i), queue_name: 'queue-' + i });
    const report = await s.inspect();
    assert.deepEqual(report.failures, [{ check: 'media_queues', status: 200, reason: 'missing_result', page: 2,
        missing: ['errors', 'result', 'result_info.page', 'result_info.per_page', 'result_info.count'] }]);
    assert.equal(report.resources.queue, 'unknown');
    await assert.rejects(s.run(), error => error.failure.page === 2 && error.failure.reason === 'missing_result');
    assert.equal(s.writes.length, 0);
});

test('ambiguous queue creation never advances to another write or reports an unverified ID', async () => {
    for (const [body, reason] of [
        [{}, 'missing_result'], [{ result: null }, 'null_result'], [{ result: [] }, 'invalid_result'],
        [{ result: { queue_name: DIRECT_QUEUE } }, 'missing_queue_id'],
        [{ result: { queue_id: expected.queue } }, 'missing_queue_name'],
        [{ result: { queue_name: DIRECT_QUEUE, queue_id: 'private-marker' } }, 'mismatch'],
        [{ result: { queue_name: DIRECT_QUEUE, queue_id: 123 } }, 'mismatch'],
        [{ result: { queue_name: 'private-marker', queue_id: expected.queue } }, 'mismatch'],
        [{ success: false, result: { queue_name: DIRECT_QUEUE, queue_id: expected.queue } }, 'provider'],
        [{ errors: null, result: { queue_name: DIRECT_QUEUE, queue_id: expected.queue } }, 'invalid_errors'],
        [{ success: true, errors: null, result: { queue_name: DIRECT_QUEUE } }, 'missing_queue_id'],
        [{ success: true, errors: null, result: { queue_name: DIRECT_DLQ, queue_id: expected.queue } }, 'mismatch'],
    ]) {
        const s = fixture(({ endpoint, result }) => {
            if (endpoint === mediaRoot + '/queues' && result) return Response.json(body, { status: 201 });
        });
        await assert.rejects(s.run(), error => {
            assert.equal(error.failure.check, 'create_queue');
            assert.equal(error.failure.reason, reason);
            assert.deepEqual(error.created, { payments: expected.payments, catalog: expected.catalog });
            assert.doesNotMatch(JSON.stringify(error), /private-marker/);
            return true;
        });
        assert.equal(s.writes.length, 3);
    }
});

test('queue exceptions never apply to D1 or subscription responses', async () => {
    for (const target of [primaryRoot + '/d1/database', mediaRoot + '/d1/database', mediaRoot + streamPath]) {
        for (const flags of [{}, { success: true, errors: null }]) {
            const s = fixture(({ endpoint, result_info, items }) => {
                if (endpoint === target) return Response.json({ ...flags, result: items, result_info });
            });
            await assert.rejects(s.run(), error => error.failure.reason === 'envelope');
            assert.equal(s.writes.length, 0);
        }
    }
});

test('a later page cannot hide a name collision behind omitted optional fields', async () => {
    const s = fixture(({ endpoint, result_info, items }) => {
        if (endpoint !== mediaRoot + '/queues') return;
        const flags = result_info.page === 1 ? { errors: [] } : { success: true };
        return Response.json({ result: items, result_info, ...flags });
    });
    for (let i = 0; i < 100; i++) s.queues.push({ queue_id: String(i), queue_name: 'queue-' + i });
    s.queues.push({ queue_id: expected.dlq, queue_name: DIRECT_DLQ });
    const report = await s.inspect();
    assert.deepEqual(report.queueOmissions, ['success', 'errors']);
    assert.equal(report.clear, false);
    assert.equal(report.resources.dlq, 'present');
    await assert.rejects(s.run(), error => error.failure.reason === 'name_in_use');
    assert.deepEqual(s.writes, []);
});
