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

// The old Bridge retained a broadcast watch after the ticket was refunded. Market V2
// rejects mark_watched on a refunded ticket. Preserve that record and all four confirmations.
export function verifyRetirement(report, admission) {
    if (report.totalRecords !== 5 || report.confirmedRecords !== 4 || report.invalidRecords !== 1
        || report.scanActive !== false || report.kind !== 'mark_watched'
        || report.state !== 'BROADCAST' || report.ticket !== 'refunded') throw Error('operator_state_changed');
    if (admission?.schema !== 'youtick.livepeer-admission-status.v1'
        || !['OPEN', 'AUTO_CLOSED', 'UNINITIALIZED'].includes(admission.status)
        || !admission.reservations || typeof admission.reservations !== 'object'
        || Array.isArray(admission.reservations) || Object.keys(admission.reservations).length) {
        throw Error('uploads_not_clear');
    }
}

// The preflight wakes the operator object. Let it idle between reads and allow
// for Cloudflare's default five-minute code deferral after the edge is ready.
// https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/
export async function matchingInspection(candidate, read, pause) {
    for (let attempt = 0; ; attempt++) {
        const status = await read();
        if (status?.schema !== 'youtick.livepeer-operator-outbox-status.v1'
            || status.totalRecords !== 5 || status.confirmedRecords !== 4
            || status.invalidRecords !== 1 || status.scanActive !== false) throw Error('inspection_snapshot_changed');
        if (status.inspection?.version === candidate) return status;
        if (attempt === 7) {
            throw Error(status.inspection?.version ? 'inspection_version_mismatch' : 'inspection_version_missing');
        }
        await pause(60_000);
    }
}
