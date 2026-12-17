import bridge from './index';
import type { Env } from './env';

export { StreamControl } from './stream-control';

// Build the new namespace without forwarding traffic, credentials or the predecessor's alarms.
// A later, reviewed cutover must account for existing objects before enabling any other handler.
export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        if (request.method !== 'GET' || new URL(request.url).pathname !== '/__health') {
            return Response.json({ error: 'not_found' }, { status: 404 });
        }
        return bridge.fetch(request, {
            CF_VERSION_METADATA: env.CF_VERSION_METADATA,
            NEAR_NETWORK: env.NEAR_NETWORK,
            MARKET_CONTRACT_ID: env.MARKET_CONTRACT_ID,
            MARKET_PROTOCOL: 'v2',
            MEDIA_BRIDGE_ENABLED: 'false',
            MEDIA_PROVIDER_STREAM_ENABLED: 'false',
        });
    },
};
