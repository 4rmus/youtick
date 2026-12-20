// Only currencies with two decimal places. No conversion or mixing of different currencies.
export const cardCurrencies = ['USD', 'EUR', 'GBP', 'TRY'];
const fields = ['gross', 'refunded', 'vat', 'fee', 'commission', 'share'] as const;
export type CardTotals = { currency: string } & Record<typeof fields[number], number>;
export type CardEarnings = 'pending' | 'review' | CardTotals[];
export type CardScreening = { publication: string; cards: number; cardVoids: number; earnings: CardEarnings };
export type CardBalance = {
    currency: string; pending: number; payable: number; paid: number; offset: number; review: boolean;
};

/** Payments span screenings. Reconcile complete ticket shares by currency, never by individual work. */
export function validCardBalances(value: unknown, items: { cards: number; cardEarnings?: CardEarnings }[]): value is CardBalance[] {
    if (!Array.isArray(value) || value.length > cardCurrencies.length) return false;
    const shares = new Map<string, bigint>();
    let incomplete = false;
    for (const item of items) {
        if (!item.cards) continue;
        if (!Array.isArray(item.cardEarnings)) {
            incomplete = true;
            continue;
        }
        for (const line of item.cardEarnings) {
            shares.set(line.currency, (shares.get(line.currency) ?? 0n) + BigInt(line.share));
        }
    }
    const seen = new Set<string>();
    for (const row of value as CardBalance[]) {
        if (!row || Object.keys(row).length !== 6 || !cardCurrencies.includes(row.currency) || seen.has(row.currency)
            || typeof row.review !== 'boolean' || (row.offset > 0 && (!row.review || row.payable > 0 || row.offset > row.paid))
            || ![row.pending, row.payable, row.paid, row.offset].every(n => Number.isSafeInteger(n) && n >= 0)) return false;
        const net = BigInt(row.pending) + BigInt(row.payable) + BigInt(row.paid) - BigInt(row.offset);
        const known = shares.get(row.currency);
        if (incomplete && row.review) {
            // Held or unpriced sales may explain additional pending amounts, never payable ones.
            if (BigInt(row.payable) > (known ?? 0n) || net < (known ?? 0n)) return false;
        } else if (net !== known) return false;
        seen.add(row.currency);
    }
    return [...shares.keys()].every(currency => seen.has(currency));
}

export function validCardEarnings(value: unknown): value is CardEarnings {
    if (value === 'pending' || value === 'review') return true;
    if (!Array.isArray(value) || !value.length || value.length > cardCurrencies.length) return false;
    const seen = new Set<string>();
    for (const row of value as CardTotals[]) {
        if (!row || !cardCurrencies.includes(row.currency) || seen.has(row.currency)
            || Object.keys(row).length !== fields.length + 1
            || !fields.every(key => Number.isSafeInteger(row[key]) && row[key] >= 0)
            || !row.gross || row.gross !== row.refunded + row.vat + row.fee + row.commission + row.share) return false;
        seen.add(row.currency);
    }
    return true;
}

// Never present a partial sum as the total for a screening or a creator.
export function combineCardEarnings(a: CardEarnings, b: CardEarnings): CardEarnings {
    if (a === 'review' || b === 'review') return 'review';
    if (a === 'pending' || b === 'pending') return 'pending';
    const totals = a.map(row => ({ ...row }));
    for (const row of b) {
        const current = totals.find(item => item.currency === row.currency);
        if (!current) totals.push({ ...row });
        else for (const key of fields) current[key] += row[key];
    }
    return validCardEarnings(totals) ? totals : 'review';
}
