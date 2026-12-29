// The application side of the independent recovery origin. Only public
// ticket locators and purpose-bound signatures may cross this boundary.
import { reviewedViewerSite } from './viewer-site';
import type { CardIntent, ViewerCheckout } from './viewer-client';
import type { DeviceKey } from './device-key';
import type { prepareViewerRecovery } from './viewer-recovery';
import type { CardOrder } from './card-checkout';

type Link = Awaited<ReturnType<typeof prepareViewerRecovery>>;
export interface ViewerEntry {
    ticketId: string;
    publicationId: string;
    link(): Promise<Link>;
}
export interface ViewerPortal {
    checkout(signal: AbortSignal): ViewerCheckout;
    recover(device: DeviceKey, signal: AbortSignal): Promise<ViewerEntry[]>;
}

const denied = () => new Error('viewer_unavailable');
function need(ok: unknown): asserts ok { if (!ok) throw denied(); }

export function reviewedViewer(network: string, market: string): ViewerPortal | undefined {
    const site = reviewedViewerSite();
    if (!site || network !== 'testnet' || site.market !== market) return;
    return viewerPortal(site.portalOrigin, market, site.viewerOrigin);
}

export function viewerPortal(origin: string, market: string, expectedOrigin: string): ViewerPortal {
    need(origin.startsWith('https://') && new URL(origin).origin === origin && market.endsWith('.testnet'));
    function open(signal: AbortSignal) {
        signal.throwIfAborted();
        need(origin !== window.location.origin && expectedOrigin === window.location.origin);
        const popup = window.open(origin + '/viewer', '_blank', 'popup,width=520,height=720');
        if (!popup) throw denied();
        const id = crypto.randomUUID();
        const { port1, port2 } = new MessageChannel();
        let seq = 0, closed = false;
        let pending: { resolve(value: unknown): void; reject(error: Error): void } | undefined;
        let sign: ((text: string) => Promise<string>) | undefined;
        const close = () => {
            if (closed) return;
            closed = true;
            clearInterval(watch);
            clearTimeout(limit);
            signal.removeEventListener('abort', close);
            window.removeEventListener('message', ready);
            port1.close();
            port2.close();
            popup.close();
            pending?.reject(denied());
            pending = undefined;
            sign = undefined;
        };
        const ready = (event: MessageEvent) => {
            if (event.source !== popup || event.origin !== origin || event.data !== 'youtick.viewer.ready.v1') return;
            window.removeEventListener('message', ready);
            popup.postMessage({ protocol: 'youtick.viewer.v1', id, market }, origin, [port2]);
        };
        const watch = setInterval(() => { if (popup.closed) close(); }, 500);
        const limit = setTimeout(close, 30 * 60_000);
        window.addEventListener('message', ready);
        signal.addEventListener('abort', close, { once: true });
        port1.onmessageerror = close;
        port1.onmessage = async ({ data }) => {
            if (closed || !pending || data?.id !== id || data.seq !== seq) return close();
            if (data.op === 'device') {
                const prove = sign;
                sign = undefined;
                try {
                    need(prove && typeof data.text === 'string' && data.text.length <= 2048);
                    const signature = await prove(data.text);
                    if (!closed) port1.postMessage({ id, seq, op:'signature', signature });
                } catch { close(); }
                return;
            }
            if (data.op !== 'result' || !data.value || sign) return close();
            pending.resolve(data.value);
            pending = undefined;
        };
        function request<T>(op: string, payload: unknown, prove?: typeof sign): Promise<T> {
            need(!closed && !pending && !signal.aborted);
            if (op === 'link') popup?.focus();
            sign = prove;
            return new Promise((resolve, reject) => {
                pending = { resolve: value => resolve(value as T), reject };
                port1.postMessage({ id, seq: ++seq, op, payload });
            });
        }
        return request;
    }

    return {
        checkout(signal) {
            const request = open(signal);
            return async (intent: Readonly<CardIntent>) => {
                need(intent.contractId === market);
                const key = await request<{ publicKey:string; ticketId:string; index:number }>('checkout', intent);
                return { nextIndex:key.index, async candidate(index) {
                    need(index === key.index);
                    return { publicKey:key.publicKey, ticketId:key.ticketId, index,
                        authorize: (order: CardOrder) => request('authorize', order) };
                } };
            };
        },
        async recover(device, signal) {
            const request = open(signal);
            const { sessionPublicKey, certificate, certificateSha256 } = device;
            const entries = await request<{ticketId:string; publicationId:string}[]>('recover',
                { sessionPublicKey, certificate, certificateSha256 });
            need(Array.isArray(entries) && entries.length <= 10001);
            return entries.map(({ ticketId, publicationId }) => {
                need(/^[0-9a-f]{64}$/.test(ticketId) && /^[A-Za-z0-9._:-]{1,128}$/.test(publicationId));
                return { ticketId, publicationId, link: () => request<Link>('link', { ticketId }, async text => {
                    // The popup cannot obtain a device signature on any other message.
                    const { index, deviceEpoch, expiresAtMs } = JSON.parse(text)[3];
                    const expected = { contractId:market, origin:window.location.origin, publicationId, ticketId,
                        index, sessionPublicKey, certificateSha256, deviceEpoch, expiresAtMs };
                    need(Number.isSafeInteger(index) && index >= 0 && index <= 10_000 && Number.isSafeInteger(deviceEpoch)
                        && Number.isSafeInteger(expiresAtMs) && expiresAtMs > Date.now() && expiresAtMs <= Date.now()+300_000
                        && text === JSON.stringify(['youtick.viewer-recovery.v1','testnet','add_device',expected]));
                    signal.throwIfAborted();
                    return device.sign(new TextEncoder().encode(text));
                }) };
            });
        },
    };
}

// Only public locators are cached for an existing in-memory login. A new
// browser must prove ownership. Never persist this cache across logouts.
const recent = new WeakMap<object, string[]>();
const empty: readonly string[] = [];
export const knownViewerCards = (session: object) => recent.get(session) ?? empty;
export function rememberViewerCard(session: object, id: string) {
    if (!/^[0-9a-f]{64}$/.test(id)) throw denied();
    const ids = recent.get(session) ?? [];
    if (!ids.includes(id)) ids.push(id);
    recent.set(session, ids);
}
