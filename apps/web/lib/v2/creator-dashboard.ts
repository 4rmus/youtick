import { studioMessage } from '../../../../protocol/youtick-market-v2/direct-studio';
import type { StudioKey } from './direct-studio';
import { reportNonce, type CreatorReport, type ScreeningStats } from '../../../../protocol/youtick-market-v2/creator-report';
import { combineCardEarnings, validCardBalances, validCardEarnings, type CardEarnings } from '../../../../protocol/youtick-market-v2/card-earnings';
import { readMediaPublications, readMediaPublicationsCount, type MediaPublication } from '../media-publication';
import { checkIdToken } from '../near-auth/id-token';
import { loginWithNonce, type PopupLike } from '../near-auth/oidc';
import type { V2Config } from './config';

export type { CreatorReport, ScreeningStats };

const amounts = ['gross', 'refunded', 'excluded', 'vat', 'commission', 'pending', 'settled'] as const;
const validAmount = (value: unknown) => typeof value === 'string' && /^\d{1,56}$/.test(value);

// Discover drops suspended and removed works. Page backwards through Market's final publication index instead.
export async function creatorPage(creator: string, cursor: number | null) {
    const end = cursor ?? await readMediaPublicationsCount();
    const start = Math.max(0, end - 24);
    const entries = end ? await readMediaPublications(start, end - start) : [];
    if (entries.length !== end - start || new Set(entries.map(item => item.publication_id)).size !== entries.length) {
        throw new Error('invalid_creator_page');
    }
    return { items: entries.filter(item => item.creator_id === creator).reverse(), next: start || null };
}

export function parseReport(value: unknown, market: string, creator: string): CreatorReport {
    const report = value as CreatorReport;
    if (report?.market !== market || report.creator !== creator || !Number.isSafeInteger(report.asOfMs)
        || report.asOfMs <= 0 || report.asOfMs > Date.now() + 30_000 || !Array.isArray(report.items)
        || report.items.length > 1000 || !validAmount(report.withdrawn)) throw new Error('invalid_report');
    const ids = new Set<string>();
    let tickets = 0;
    for (const row of report.items) {
        if (!row || typeof row.publication !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(row.publication)
            || ids.has(row.publication) || !Number.isSafeInteger(row.generation) || row.generation < 1
            || ![row.tickets, row.cards, row.starts, row.reversed, row.cardVoids].every(n => Number.isSafeInteger(n) && n >= 0 && n <= row.tickets)
            || !amounts.every(key => validAmount(row[key]))) throw new Error('invalid_report');
        const sales = row.tickets - row.cards;
        const refunds = row.reversed - row.cardVoids;
        const gross = BigInt(row.gross);
        const refunded = BigInt(row.refunded);
        if (row.cardVoids > row.cards || refunds < 0 || refunds > sales
            || (row.cardEarnings !== undefined && (!row.cards || !validCardEarnings(row.cardEarnings)))
            || (refunds > 0) !== (refunded > 0n) || (sales > refunds) !== (gross > refunded)
            || gross - refunded !== BigInt(row.excluded) + BigInt(row.vat) + BigInt(row.commission)
                + BigInt(row.pending) + BigInt(row.settled)) throw new Error('invalid_report');
        tickets += row.tickets;
        if (!Number.isSafeInteger(tickets)) throw new Error('invalid_report');
        ids.add(row.publication);
    }
    if (report.cardBalances !== undefined && !validCardBalances(report.cardBalances, report.items)) throw new Error('invalid_report');
    return report;
}

export function statsFor(report: CreatorReport, work: MediaPublication) {
    if (report.creator !== work.creator_id) return undefined;
    return report.items.find(row => row.publication === work.publication_id && row.generation === work.generation);
}

export function reportTotals(items: ScreeningStats[]) {
    const total = { tickets: 0, cards: 0, cardVoids: 0, cardEarnings: undefined as CardEarnings | undefined, starts: 0, reversed: 0,
        gross: '0', refunded: '0', excluded: '0', vat: '0', commission: '0', pending: '0', settled: '0' };
    for (const row of items) {
        total.tickets += row.tickets;
        total.cards += row.cards;
        total.cardVoids += row.cardVoids;
        if (row.cards) total.cardEarnings = combineCardEarnings(total.cardEarnings ?? [], row.cardEarnings ?? 'pending');
        total.starts += row.starts;
        total.reversed += row.reversed;
        for (const key of amounts) total[key] = String(BigInt(total[key]) + BigInt(row[key]));
    }
    return total;
}

export async function loadCreatorReport(config: V2Config, creator: string, popup: PopupLike | null, studio?: StudioKey) {
    const issued = Date.now();
    const salt = crypto.randomUUID().replaceAll('-', '');
    const nonce = await reportNonce(config.bridgeUrl, config.marketContractId, creator, issued, salt);
    let proof;
    if (config.direct) {
        if (!studio || studio.creatorId !== creator) throw new Error('report_403');
        proof = { creator_public_key: studio.publicKey,
            signature: await studio.sign(studioMessage(config.auth.network, config.marketContractId, 'report', creator, nonce)) };
    } else {
        if (!popup || !config.auth.provider) throw new Error('report_403');
        const auth = { issuer: config.auth.provider.issuer, clientId: config.auth.clientId, nonce };
        const token = await loginWithNonce(popup, { ...auth, redirectUri: location.origin });
        checkIdToken(token, { ...auth, nowS: Math.floor(Date.now() / 1000) });
        proof = { id_token: token };
    }
    const response = await fetch(`${config.bridgeUrl}/v2/creator-report`, {
        method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ creator, issued, salt, ...proof }),
    });
    if (!response.ok) throw new Error(`report_${response.status}`);
    return parseReport(await response.json(), config.marketContractId, creator);
}
