// Recovery scan (protocol/youtick-market-v2 "Ticket keys", step 4): derive n = 0, 1, 2, …
// and stop after 20 consecutive missing tickets. The contract never deletes a ticket, so
// refunded, voided and released tickets still mark their index as used.
import { deriveRootKey, ticketKey, type TicketKey } from './keys';

export const RECOVERY_GAP = 20;

// Reuse only the first window's public IDs while the browser holds this login.
// Never cache ticket state, signing closures or seeds. A new login gets a fresh key object.
const firstWindow = new WeakMap<Uint8Array, string[]>();

export interface RecoveredTicket<T> {
    key: TicketKey;
    ticket: T;
}

export interface RecoveryResult<T> {
    tickets: RecoveredTicket<T>[];
    /**
     * The first index after the last ticket found. It ignores purchases still in flight, so the
     * caller must reserve an index locally and retry with `n + 1` after a collision.
     */
    nextIndex: number;
}

/**
 * Read only indices already reachable under the gap rule. Require one explicit
 * result per candidate so a partial reply cannot look like an empty library.
 */
export async function scanTickets<T>(
    ckdKey: Uint8Array,
    getTickets: (ticketIds: string[]) => Promise<(T | null)[]>,
    options: { gap?: number; maxIndex?: number } = {},
): Promise<RecoveryResult<T>> {
    const gap = options.gap ?? RECOVERY_GAP;
    const maxIndex = options.maxIndex ?? 10_000;
    if (!Number.isSafeInteger(gap) || gap < 1) throw new Error('invalid_recovery_gap');
    if (!Number.isSafeInteger(maxIndex) || maxIndex < 0) throw new Error('recovery_scan_limit');
    const root = deriveRootKey(ckdKey);
    // Check index zero even on a cache hit in case the input buffer was overwritten.
    const first = ticketKey(root, 0);
    let cached = firstWindow.get(ckdKey);
    if (cached?.[0] !== first.ticketId) {
        cached = [first.ticketId];
        firstWindow.set(ckdKey, cached);
    }
    const tickets: RecoveredTicket<T>[] = [];
    let nextIndex = 0;
    let cursor = 0;
    while (cursor < nextIndex + gap) {
        if (cursor > maxIndex) throw new Error('recovery_scan_limit');
        const end = Math.min(cursor + RECOVERY_GAP, nextIndex + gap, maxIndex + 1);
        const ids: string[] = [];
        for (let i = cursor; i < end; i++) {
            const id = cached[i] ?? ticketKey(root, i).ticketId;
            if (i < RECOVERY_GAP) cached[i] = id;
            ids.push(id);
        }
        const values = await getTickets(ids);
        if (!Array.isArray(values) || values.length !== ids.length) throw new Error('invalid_ticket_lookup');
        for (let offset = 0; offset < values.length; offset++) {
            const ticket = values[offset];
            if (ticket === undefined) throw new Error('invalid_ticket_lookup');
            if (ticket === null) continue;
            const index = cursor + offset;
            const key = index === 0 ? first : ticketKey(root, index);
            tickets.push({ key, ticket });
            nextIndex = index + 1;
        }
        cursor = end;
    }
    return { tickets, nextIndex };
}
