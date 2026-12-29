import type { GoogleProfile } from './google';

export const VIEWER_GATE = 'yt-viewer-v3.testnet';

export interface ViewerProfile extends Pick<GoogleProfile, 'clientId' | 'fields'> {
    readonly gate: typeof VIEWER_GATE;
    readonly portalOrigin: string;
    readonly codeHash: string;
    readonly recoveryKey: string;
    readonly verifierSha256: string;
    readonly voters: readonly [string, string, string];
    readonly observers: readonly [string, string, string];
    readonly publisher: { account: string; publicKey: string };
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
