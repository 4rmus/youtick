export interface FastAuthProvider {
    issuer: string;
    /** Audience of signing access tokens; it is also the fast-auth JWT guard account. */
    signingAudience: string;
    fastAuthContractId: string;
    mpcContractId: string;
    fastAuthDomainId: number;
}

// Pinned like the web client's NEAR_AUTH_PROVIDERS; mainnet waits for the NEAR Auth approval (X2).
export const FAST_AUTH_PROVIDERS: Readonly<Record<'testnet' | 'mainnet', FastAuthProvider | null>> = Object.freeze({
    testnet: Object.freeze({
        issuer: 'https://login.testnet.fast-auth.com/',
        signingAudience: 'auth0.jwt.fast-auth.testnet',
        fastAuthContractId: 'fast-auth.testnet',
        mpcContractId: 'v1.signer-prod.testnet',
        fastAuthDomainId: 1,
    }),
    mainnet: null,
});

// Both Workers verify the same provider before mapping a verified identity to its public key.
export async function derivedFastAuthKey(
    view: (account: string, method: string, args: Record<string, unknown>) => Promise<unknown>,
    provider: FastAuthProvider, sub: string,
) {
    const [paused, mpcAddress, mpcDomain] = await Promise.all([
        view(provider.fastAuthContractId, 'paused', {}),
        view(provider.fastAuthContractId, 'mpc_address', {}),
        view(provider.fastAuthContractId, 'mpc_domain_id', {}),
    ]);
    if (paused !== false || mpcAddress !== provider.mpcContractId || mpcDomain !== provider.fastAuthDomainId) {
        throw new Error('provider_configuration_changed');
    }
    return view(provider.mpcContractId, 'derived_public_key', {
        path: `jwt#${provider.issuer}#${sub}`, predecessor: provider.fastAuthContractId, domain_id: provider.fastAuthDomainId,
    });
}
