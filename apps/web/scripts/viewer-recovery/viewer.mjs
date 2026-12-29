// Only the local sandbox driver loads this page. The device stays on the viewer origin.
import { loadDeviceKey } from '../../lib/v2/device-key';
import { buildPlaybackV3Body, playbackDeviceNonce } from '../../lib/ticket-keys/messages';
const contractId = 'paid-media-v1.testnet';
const scope = { network: 'testnet', contractId, origin: location.origin };
const device = loadDeviceKey(scope);
window.describeDevice = async () => {
    const { sessionPublicKey, certificate, certificateSha256 } = await device;
    return { sessionPublicKey, certificate, certificateSha256 };
};
window.proveDevice = async text => {
    const data = JSON.parse(text);
    if (!Array.isArray(data) || !['yt.recovery.device.v1', 'youtick.viewer-recovery.v1'].includes(data[0])) {
        throw new Error('unexpected_device_message');
    }
    return (await device).sign(new TextEncoder().encode(text));
};
window.playbackRequest = async ticketId => {
    const active = await device;
    const now = Date.now();
    return buildPlaybackV3Body({
        network: 'testnet', contract_id: contractId, session_public_key: active.sessionPublicKey,
        ticket_id: ticketId, origin: location.origin, device_nonce: playbackDeviceNonce(), expires_at_ms: String(now + 120000),
    }, active.sign, now);
};
