import type { CardBalance, CardEarnings, CardTotals } from './card-earnings';

export type ScreeningStats = {
    publication: string;
    generation: number;
    tickets: number;
    cards: number;
    cardVoids: number;
    cardEarnings?: CardEarnings;
    verifiedCardEarnings?: CardTotals[];
    starts: number;
    reversed: number;
    // All amounts are micro-USDC. Gross includes refunds and excluded (unsettled takedown) sales.
    gross: string;
    refunded: string;
    excluded: string;
    vat: string;
    commission: string;
    pending: string;
    settled: string;
};

export type CreatorReport = {
    market: string;
    creator: string;
    asOfMs: number;
    withdrawn: string;
    cardBalances?: CardBalance[];
    items: ScreeningStats[];
};

// A fresh approval for a single read, separate from login, CKD and publishing.
export async function reportNonce(bridge: string, market: string, creator: string, issued: number, salt: string) {
    const payload = JSON.stringify(['youtick-creator-report-v1', bridge, market, creator, issued, salt]);
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
    return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
