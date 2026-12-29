// Planning reserve, not a receipt. Includes room for the account, code, keys,
// verifier, nonce table, setup and two recoveries. Recheck before signing.
export function viewerBudget(config, gasPrice) {
    const storage = config?.runtime_config?.storage_amount_per_byte;
    const decimal = value => typeof value === 'string' && /^[1-9][0-9]{0,38}$/.test(value);
    need(config?.protocol_version === 89 && decimal(gasPrice) && decimal(storage));
    const bytes = BigInt(storage);
    const gas = BigInt(gasPrice);
    const reserve = bytes * 64_000n + gas * 350_000_000_000_000n + 2n;
    need(bytes <= 10n ** 19n && gas <= 10n ** 9n && reserve <= 10n ** 24n);
    return reserve.toString();
}

function need(ok) {
    if (!ok) throw new Error('unverified');
}
