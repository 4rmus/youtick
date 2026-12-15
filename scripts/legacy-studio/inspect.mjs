// This runs inside the old operator object. Return only fixed labels, never keys or payloads.
export async function inspectException(stored, valid, parseWatch, readTicket) {
    const unknown = [...stored].filter(([key, value]) => !valid(key, value));
    if (unknown.length !== 1) return { kind: unknown.length ? 'multiple' : 'none' };
    const [key, record] = unknown[0];
    if (record?.schema !== 'youtick.livepeer-operator-outbox.v1'
        || key !== 'outbox:' + record.idempotencyKey
        || !Number.isSafeInteger(record.createdAtMs) || record.createdAtMs <= 0
        || !['PENDING', 'RESERVED', 'SIGNED', 'BROADCAST', 'CONFIRMED'].includes(record.state)) {
        return { kind: 'malformed' };
    }
    const { method, state, idempotencyKey, payloadSha256 } = record;
    if (method !== 'mark_watched') {
        const kind = ['release_expired', 'finalize_livepeer_publication', 'suspend_livepeer_sales'].includes(method)
            ? method : 'unknown';
        return { kind, state };
    }
    const ticketId = /^([a-f0-9]{64}):mark-watched$/.exec(idempotencyKey)?.[1];
    if (!ticketId) return { kind: 'malformed' };
    try {
        await parseWatch({ ticketId, idempotencyKey, payloadSha256 });
    } catch {
        return { kind: 'malformed' };
    }
    const status = await readTicket(ticketId);
    const ticket = ['purchased', 'watched', 'watched_in_escrow', 'released', 'voided', 'refunded'].includes(status)
        ? status : 'unverified';
    return { kind: method, state, ticket };
}
