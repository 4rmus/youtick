// The 261215 testnet contract predates card uploads. Remove this exception when that Market upgrades.
export function usesTestnetByteFee(network: string, marketContractId: string): boolean {
    return network === 'testnet' && marketContractId === 'v2-market-261215.youtick-dev-v3.testnet';
}

export function uploadFeeMicro(bytes: bigint, byteFee = false): bigint {
    if (bytes < 1n || bytes > 20_000_000_000n) throw new Error('source_limit_exceeded');
    if (byteFee) {
        const fee = (bytes * 3n + 9_999n) / 10_000n;
        return fee > 500_000n ? fee : 500_000n;
    }
    // Decimal GB. $5 through 10 GB, then $0.50 per started GB.
    const gb = (bytes + 999_999_999n) / 1_000_000_000n;
    return (gb > 10n ? gb : 10n) * 500_000n;
}
