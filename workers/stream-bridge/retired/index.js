// Inert testnet predecessor. Never load application code, inspect storage or call a provider.
const gone = () => new Response(null, { status: 410 });

export class LivepeerControl {
    // An alarm can fire between retirement and the namespace transfer. Keep it pending.
    constructor(state) { this.state = state; }
    async alarm() { await this.state.storage.setAlarm(Date.now() + 300_000); }
    fetch() { return gone(); }
}

export default {
    async scheduled() {},
    fetch(request, env) {
        if (request.method !== 'GET' || new URL(request.url).pathname !== '/__health') return gone();
        return Response.json({
            service: 'retired-bridge', stage: 'RETIRED', versionId: env.CF_VERSION_METADATA.id,
        }, { status: 410, headers: { 'Cache-Control': 'no-store' } });
    },
};
