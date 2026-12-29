// Hold the signing lane through submission only. Each reservation survives
// response loss and eviction. Never persist a proof, transaction or user ID.
export async function nextNonce(store: Pick<DurableObjectStorage, 'get' | 'put'>, final: bigint) {
    const last = BigInt(await store.get<string>('last') ?? '0');
    const next = (last > final ? last : final) + 1n;
    await store.put('last', String(next));
    return next;
}
