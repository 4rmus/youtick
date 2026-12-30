// Cloudflare publishes all videos in the account to each subscription. A native
// event is only a hint to run the job's existing, authoritative provider poll.
import { streamWebhookRoute } from './cloudflare-stream-provider';
import { directStreamEventsReady } from './config';
import { JOB_ID_PATTERN, MAX_CONTROL_BODY_BYTES } from './constants';
import type { Env } from './env';
import { requireObject } from './helpers';
import { jobObjectName } from './object-names';

export const DIRECT_STREAM_QUEUE = 'youtick-direct-01-stream-events-testnet';
export const DIRECT_STREAM_WAKE = '/internal/direct-stream-wake';
const UID = /^[0-9a-f]{32}$/;

function hint(value: unknown, env: Env) {
    // https://developers.cloudflare.com/stream/event-subscriptions/
    try {
        const body = requireObject(value, 'invalid_event');
        if (body.type !== 'cf.stream.video_state.ready' && body.type !== 'cf.stream.video_state.errored') return;
        if (new TextEncoder().encode(JSON.stringify(body)).length > MAX_CONTROL_BODY_BYTES) return;
        const source = requireObject(body.source, 'invalid_event');
        const metadata = requireObject(body.metadata, 'invalid_event');
        const payload = requireObject(body.payload, 'invalid_event');
        if (source.type !== 'stream' || metadata.eventSchemaVersion !== 1
            || metadata.accountId !== env.STREAM_ACCOUNT_ID
            || metadata.eventSubscriptionId !== env.DIRECT_STREAM_SUBSCRIPTION_ID
            || typeof metadata.eventTimestamp !== 'string'
            || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(metadata.eventTimestamp)
            || typeof payload.id !== 'string' || !UID.test(payload.id)) return;
        const age = Date.now() - Date.parse(metadata.eventTimestamp);
        if (!Number.isFinite(age) || age < -60_000 || age > 24 * 60 * 60_000) return;
        const route = streamWebhookRoute(requireObject(payload.meta, 'invalid_event'), id => JOB_ID_PATTERN.test(id), true);
        if (route?.generation === 1) return { ...route, assetId: payload.id };
    } catch {
        // Malformed or unrelated account events are discarded without logging their contents.
    }
}

export async function consumeDirectStreamEvents(batch: MessageBatch, env: Env): Promise<void> {
    const namespace = env.STREAM_CONTROL;
    if (!namespace || batch.queue !== DIRECT_STREAM_QUEUE || !directStreamEventsReady(env)) {
        for (const message of batch.messages) message.retry();
        return;
    }
    for (const message of batch.messages) {
        const input = hint(message.body, env);
        if (!input) {
            message.ack();
            continue;
        }
        try {
            const name = jobObjectName(env.NEAR_NETWORK!, env.MARKET_CONTRACT_ID!, input.jobId, input.generation);
            const response = await namespace.get(namespace.idFromName(name)).fetch(new Request('https://object' + DIRECT_STREAM_WAKE, {
                method: 'POST', body: JSON.stringify(input),
            }));
            if (response.ok) message.ack();
            else message.retry();
        } catch {
            message.retry();
        }
    }
}
