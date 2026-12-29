// Local adapters only. Reads come from the disposable Rust sandbox. The mocked
// Stream endpoint verifies the actual Bridge signature and never serves a real video.
import { checkDeviceArgs, parseDeviceArgs } from '../../../../workers/relayer/src/market';
import { issueTicketPlaybackToken } from '../../../../workers/stream-bridge/src/playback-tickets';
export { decideTicketPlayback } from '../../../../workers/stream-bridge/src/playback-v3';
import { controlNamespace, createStreamKeys, DELIVERY_HOST, rpcValue, streamBackend, streamEnv } from '../../../../workers/stream-bridge/src/stream-test-harness';

const contractId = 'paid-media-v1.testnet';
const origin = 'https://viewer.example.test';

export async function checkLink(snapshot, link, device) {
    if (device.sessionPublicKey !== link.session_public_key || device.certificateSha256 !== link.certificate_sha256) {
        throw new Error('device_mismatch');
    }
    const near = { view: async (market, name) => {
        if (market !== contractId) throw new Error('wrong_market');
        if (name === 'get_ticket') return snapshot.ticket;
        if (name === 'get_publication') return snapshot.publication;
        if (name === 'get_storage_reserve_status') return snapshot.reserve;
        throw new Error('unexpected_view');
    } };
    const result = await checkDeviceArgs(near, { marketContractId: contractId, args: parseDeviceArgs(link, false), nowMs: Date.now() });
    if (result.listed || result.renewal || result.evicts) throw new Error('unexpected_link');
}

export async function localBridge() {
    const keys = await createStreamKeys();
    const backend = await streamBackend(keys);
    const env = streamEnv(keys, { ALLOWED_ORIGINS: origin, MARKET_CONTRACT_ID: contractId });
    globalThis.fetch = backend.fetch;
    return async (snapshot, body, mark) => {
        backend.state.rpc = ({ params }) => {
            if (params.account_id !== contractId) throw new Error('wrong_market');
            const args = JSON.parse(atob(params.args_base64));
            if (params.method_name === 'get_ticket' && args.ticket_id === snapshot.ticket.ticket_id) return rpcValue(snapshot.ticket);
            if (params.method_name === 'get_publication' && args.publication_id === snapshot.publication.publication_id) return rpcValue(snapshot.publication);
            throw new Error('unexpected_view');
        };
        env.STREAM_CONTROL = controlNamespace({ operator: async request => {
            const { ticketId } = await request.json();
            if (!mark || ticketId !== snapshot.ticket.ticket_id) return Response.json({}, { status: 202 });
            snapshot = await mark();
            if (snapshot.ticket.status !== 'watched') throw new Error('watch_pending');
            return Response.json({ watched: true });
        } }).namespace;
        const response = await issueTicketPlaybackToken(new Request('https://bridge.invalid/v3/playback-tokens', {
            method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }), env);
        const data = await response.json();
        if (response.status !== 200) {
            if (data.token || data.hls_url) throw new Error('unexpected_token');
            return data.error;
        }
        if (data.hls_url !== 'https://' + DELIVERY_HOST + '/' + data.token + '/manifest/video.m3u8') throw new Error('wrong_path');
        const manifest = await backend.fetch(data.hls_url);
        if (manifest.status !== 200 || !(await manifest.text()).startsWith('#EXTM3U')) throw new Error('no_manifest');
        return 'play';
    };
}
