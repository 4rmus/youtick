// Ship only source-reviewed testnet bindings. No query parameter, RPC
// response or public environment variable may activate an origin or MPC root.
export interface ViewerSite {
    market: string;
    viewerOrigin: string;
    portalOrigin: string;
    clientId: string;
    mpcPublicKey: string;
}

export function reviewedViewerSite(): Readonly<ViewerSite> | null {
    return null;
}
