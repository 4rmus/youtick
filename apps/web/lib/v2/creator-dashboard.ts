import { reportNonce, type CreatorReport, type ScreeningStats } from '../../../../protocol/youtick-market-v2/creator-report';
import { readLivepeerPublications, readLivepeerPublicationsCount, type LivepeerPublication } from '../livepeer-publication';
import { checkIdToken } from '../near-auth/id-token';
import { loginWithNonce, type PopupLike } from '../near-auth/oidc';
import type { V2Config } from './config';

export type { CreatorReport, ScreeningStats };

// Discover drops suspended and removed works. Page backwards through Market's final publication index instead.
export async function creatorPage(creator: string, cursor: number | null) {
    const end = cursor ?? await readLivepeerPublicationsCount();
    const start = Math.max(0, end - 24);
    const entries = end ? await readLivepeerPublications(start, end - start) : [];
    if (entries.length !== end - start || new Set(entries.map(item => item.publication_id)).size !== entries.length) {
        throw new Error('invalid_creator_page');
    }
    return { items: entries.filter(item => item.creator_id === creator).reverse(), next: start || null };
}

export function parseReport(value: unknown, market: string, creator: string): CreatorReport {
    const report = value as CreatorReport;
    if (report?.market !== market || report.creator !== creator || !Number.isSafeInteger(report.asOfMs)
        || report.asOfMs <= 0 || report.asOfMs > Date.now() + 30_000 || !Array.isArray(report.items)
        || report.items.length > 1000) throw new Error('invalid_report');
    const ids = new Set<string>();
    let tickets = 0;
    for (const row of report.items) {
        if (!row || typeof row.publication !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(row.publication)
            || ids.has(row.publication) || !Number.isSafeInteger(row.generation) || row.generation < 1
            || ![row.tickets, row.cards, row.starts, row.reversed].every(n => Number.isSafeInteger(n) && n >= 0 && n <= row.tickets)
            || ![row.pending, row.settled].every(n => typeof n === 'string' && /^\d{1,56}$/.test(n))) throw new Error('invalid_report');
        tickets += row.tickets;
        if (!Number.isSafeInteger(tickets)) throw new Error('invalid_report');
        ids.add(row.publication);
    }
    return report;
}

export function statsFor(report: CreatorReport, work: LivepeerPublication) {
    if (report.creator !== work.creator_id) return undefined;
    return report.items.find(row => row.publication === work.publication_id && row.generation === work.generation);
}

export function reportTotals(items: ScreeningStats[]) {
    const total = { tickets: 0, cards: 0, starts: 0, reversed: 0, pending: 0n, settled: 0n };
    for (const row of items) {
        total.tickets += row.tickets;
        total.cards += row.cards;
        total.starts += row.starts;
        total.reversed += row.reversed;
        total.pending += BigInt(row.pending);
        total.settled += BigInt(row.settled);
    }
    return { ...total, pending: String(total.pending), settled: String(total.settled) };
}

export async function loadCreatorReport(config: V2Config, creator: string, popup: PopupLike) {
    const issued = Date.now();
    const salt = crypto.randomUUID().replaceAll('-', '');
    const nonce = await reportNonce(config.bridgeUrl, config.marketContractId, creator, issued, salt);
    const auth = { issuer: config.auth.provider.issuer, clientId: config.auth.clientId, nonce };
    const token = await loginWithNonce(popup, { ...auth, redirectUri: location.origin });
    checkIdToken(token, { ...auth, nowS: Math.floor(Date.now() / 1000) });
    const response = await fetch(`${config.bridgeUrl}/v2/creator-report`, {
        method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ creator, issued, salt, id_token: token }),
    });
    if (!response.ok) throw new Error(`report_${response.status}`);
    return parseReport(await response.json(), config.marketContractId, creator);
}
