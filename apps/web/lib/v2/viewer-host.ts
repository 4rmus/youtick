// Entry point for the separately hosted client, never mounted on the shop
// origin. A new popup serves either one purchase or a recovery session.
import type { createViewerClient, ViewerOrderKey } from './viewer-client';
import type { prepareViewerRecovery } from './viewer-recovery';

export function serveViewer(input: {
    client: ReturnType<typeof createViewerClient>; viewerOrigin: string; contractId: string;
    onReturn?: () => void;
    confirmDevice: Parameters<typeof prepareViewerRecovery>[0]['confirm'];
}) {
    const { client, viewerOrigin, contractId, confirmDevice } = input;
    const opener = window.opener;
    if (!opener || !viewerOrigin.startsWith('https://') || new URL(viewerOrigin).origin !== viewerOrigin
        || viewerOrigin === window.location.origin) throw new Error('invalid_viewer');
    const controller = new AbortController();
    const { signal } = controller;
    const connect = (event: MessageEvent) => {
        const { data, ports } = event;
        if (event.origin !== viewerOrigin || event.source !== opener || data?.protocol !== 'youtick.viewer.v1'
            || data.market !== contractId || typeof data.id !== 'string' || ports.length !== 1) return;
        window.removeEventListener('message',connect);
        const [port] = ports;
        const { id } = data;
        let seq=0, busy=false;
        let key: ViewerOrderKey | undefined;
        let entries: Awaited<ReturnType<typeof client.recover>> | undefined;
        let signature: ((s:string)=>void) | undefined;
        const fail = () => {
            port.postMessage({ id, seq, op:'failed' });
            controller.abort();
            port.close();
        };
        port.onmessageerror = fail;
        port.onmessage = async ({data: msg}) => {
            if (signal.aborted || msg?.id !== id) return fail();
            if (msg.op === 'signature' && signature && msg.seq === seq && typeof msg.signature === 'string') {
                signature(msg.signature);
                signature = undefined;
                return;
            }
            if (busy || msg.seq !== ++seq) return fail();
            busy = true;
            try {
                const payload = msg.payload;
                let value;
                if (msg.op === 'checkout' && seq === 1) {
                    const checkout = await client.checkout(signal)(payload);
                    key = await checkout.candidate(checkout.nextIndex);
                    const { ticketId, publicKey, index } = key;
                    value = {ticketId,publicKey,index};
                } else if (msg.op === 'authorize' && key) {
                    value = await key.authorize(payload);
                } else if (msg.op === 'recover' && seq === 1) {
                    entries = await client.recover({ ...payload, sign: text => new Promise<string>((resolve,reject)=>{
                        signal.addEventListener('abort',()=>reject(new Error('closed')),{once:true});
                        signature=resolve;
                        port.postMessage({id,seq,op:'device',text:new TextDecoder().decode(text)});
                    }) }, signal);
                    value = entries.map(({ticketId,publicationId})=>({ticketId,publicationId}));
                } else if (msg.op === 'link' && entries) {
                    const entry=entries.find(e=>e.ticketId===payload.ticketId);
                    if (!entry) return fail();
                    value=await entry.link(confirmDevice);
                } else return fail();
                port.postMessage({ id, seq, op:'result', value });
                input.onReturn?.();
            } catch { fail(); }
            finally { busy=false; }
        };
    };
    window.addEventListener('message',connect,{signal});
    window.addEventListener('pagehide',()=>controller.abort(),{once:true});
    opener.postMessage('youtick.viewer.ready.v1',viewerOrigin);
}

// The independent site's Google Identity callback must request a fresh
// ID token for the supplied nonce. Never post it to the opener or store it.
export function googleExchange(credential: (nonce: string, signal: AbortSignal) => Promise<string>) {
    return async ({ action, nonce, pk1, pk2 }: import('./viewer-client').ViewerRequest, signal: AbortSignal) => {
        signal.throwIfAborted();
        const token = await credential(nonce, signal);
        signal.throwIfAborted();
        const response = await fetch('/v1/viewer/exchange', {
            method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, pk1, pk2, token }),
        });
        if (!response.ok) throw new Error('viewer_unavailable');
        return response.json() as Promise<import('./viewer-client').EncryptedViewerKey>;
    };
}
