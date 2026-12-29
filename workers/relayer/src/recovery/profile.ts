import type { GoogleProfile } from './google';

export interface ViewerProfile extends GoogleProfile {
    readonly gate: string;
}

// Populate only after independent verification of the Google client, gate,
// public parameters and corresponding issuer layout. Never accept RPC, env
// or browser-supplied roots. The retired two-call lab gate is ineligible.
export function reviewedTestnetProfile(): ViewerProfile | null {
    return null;
}

export function enabled(mode?: string) {
    return mode === 'LOCAL_TEST' || (mode === 'TESTNET' && reviewedTestnetProfile() !== null);
}
