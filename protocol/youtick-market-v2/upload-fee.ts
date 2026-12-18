/** Decimal GB. $5 through 10 GB, then $0.50 per started GB. */
export function uploadFeeMicro(bytes: bigint): bigint {
    if (bytes < 1n || bytes > 20_000_000_000n) throw new Error('source_limit_exceeded');
    const gb = (bytes + 999_999_999n) / 1_000_000_000n;
    return (gb > 10n ? gb : 10n) * 500_000n;
}
