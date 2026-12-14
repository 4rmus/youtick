import type { ScreeningStats } from '../protocol/youtick-market-v2/creator-report';

type Group = {
    publication_id: string; generation: number; availability: string; rail: 'crypto' | 'card' | null;
    status: string | null; settled: number; share: string | null; tickets: number; starts: number;
};

// Only called after the Bridge verifies the creator. Match watch events separately:
// release, refund or void can overwrite a ticket's watched status.
export async function readCreatorReport(db: D1Database, network: string, market: string, creator: string) {
    const [watermark, groups] = await db.batch([
        db.prepare('SELECT block_height, block_hash FROM finality_watermarks WHERE network=? AND contract_id=?').bind(network, market),
        db.prepare(`
            WITH starts AS (
                SELECT DISTINCT json_extract(payload_json, '$.data[0].ticket_id') AS ticket_id
                FROM chain_events
                WHERE network=? AND contract_id=? AND event_name='ticket_watched' AND event_version='2.0.0'
            )
            SELECT p.publication_id, p.generation, p.availability, t.rail, t.status, t.settled_at_ms IS NOT NULL AS settled,
                   t.creator_usdc_micro AS share, COUNT(t.ticket_id) AS tickets, COUNT(s.ticket_id) AS starts
            FROM publications p
            LEFT JOIN market_v2_tickets t ON t.network=p.network AND t.contract_id=p.contract_id
                AND t.creator_id=p.creator_id AND t.publication_id=p.publication_id
            LEFT JOIN starts s ON s.ticket_id=t.ticket_id
            WHERE p.network=? AND p.contract_id=? AND p.creator_id=?
            GROUP BY p.publication_id, p.generation, p.availability, t.rail, t.status, settled, share
            LIMIT 1001
        `).bind(network, market, network, market, creator),
    ]);
    const tip = watermark.results?.[0] as { block_height: number; block_hash: string } | undefined;
    if (!watermark.success || !groups.success || !tip || !Number.isSafeInteger(tip.block_height)
        || typeof tip.block_hash !== 'string' || !tip.block_hash || !groups.results || groups.results.length > 1000) {
        throw new Error('report_unavailable');
    }
    const items = new Map<string, ScreeningStats>();
    for (const group of groups.results as Group[]) {
        const id = group.publication_id;
        const row = items.get(id) ?? { publication: id, generation: group.generation, tickets: 0, cards: 0,
            starts: 0, reversed: 0, pending: '0', settled: '0' };
        row.tickets += group.tickets;
        row.starts += group.starts;
        if (group.rail === 'card') row.cards += group.tickets;
        if (group.status === 'refunded' || group.status === 'voided') row.reversed += group.tickets;
        // Market skips taken-down works at release. Already settled shares remain historical.
        else if (group.rail === 'crypto' && (group.settled || group.availability !== 'TAKEDOWN')) {
            // The card rail has no on-chain creator amount. Never SUM decimal text as floating point.
            const key = group.settled ? 'settled' : 'pending';
            row[key] = String(BigInt(row[key]) + BigInt(group.share!) * BigInt(group.tickets));
        }
        items.set(id, row);
    }
    return { height: tip.block_height, hash: tip.block_hash, items: [...items.values()] };
}
