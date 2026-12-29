// Independent origin only. No application bundle, analytics or remote scripts.
import { createViewerClient } from '../../lib/v2/viewer-client';
import { serveViewer, googleExchange } from '../../lib/v2/viewer-host';
import { reviewedViewerSite } from '../../lib/v2/viewer-site';
import { viewBody, parseViewResponse } from '../../lib/near-view';

const site = reviewedViewerSite();
const tr = navigator.language.toLowerCase().startsWith('tr');
document.documentElement.lang = tr ? 'tr' : 'en';
const message = document.querySelector('p');
const actions = document.querySelector('section');
const unavailable = tr ? 'Bu işlem şu anda kullanılamıyor.' : 'This action is currently unavailable.';
const wait = tr ? 'Biletler kontrol ediliyor…' : 'Checking tickets…';

function ask(text, continueText, allow) {
    message.textContent = text;
    actions.replaceChildren();
    for (const [label, answer] of [[continueText, true], [tr ? 'İptal' : 'Cancel', false]]) {
        const button = document.createElement('button');
        button.textContent = label;
        button.onclick = () => {
            actions.replaceChildren();
            message.textContent = answer ? wait : unavailable;
            allow(answer);
        };
        actions.append(button);
    }
    actions.firstChild.focus();
}

function credential(nonce, signal) {
    return new Promise((resolve, reject) => {
        const state = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
            .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
        const channel = new BroadcastChannel('yt-viewer-' + state);
        const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        url.search = new URLSearchParams({ client_id: site.clientId, redirect_uri: location.origin + '/google/callback',
            response_type: 'id_token', response_mode: 'fragment', scope: 'openid', prompt: 'select_account', nonce, state });
        const stop = () => finish(null);
        const timer = setTimeout(stop, 270_000);
        let popup;
        function finish(value) {
            clearTimeout(timer);
            signal.removeEventListener('abort', stop);
            channel.close();
            popup?.close();
            actions.replaceChildren();
            if (typeof value === 'string' && value.length > 0 && value.length <= 7168) resolve(value);
            else { message.textContent = unavailable; reject(new Error('google_cancelled')); }
        }
        signal.addEventListener('abort', stop, { once: true });
        channel.onmessage = event => {
            if (event.origin === location.origin && event.data?.state === state) finish(event.data.token);
        };
        ask(tr ? 'Biletler için kullandığın Google hesabını seç.' : 'Choose the Google account you use for tickets.',
            tr ? 'Google ile devam et' : 'Continue with Google', ok => {
                if (!ok || signal.aborted) return stop();
                popup = window.open('about:blank', '_blank', 'popup,width=480,height=720');
                if (!popup) return stop();
                popup.opener = null;
                popup.location.replace(url.href);
            });
    });
}

async function view(contract, method, args) {
    if (contract !== site.market || !['get_ticket','get_tickets','get_publication'].includes(method)) throw new Error();
    const response = await fetch('https://test.rpc.fastnear.com', {
        method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json' }, body: viewBody(contract, method, args),
    });
    return parseViewResponse(response);
}

function confirm(intent) {
    const text = 'price' in intent
        ? (tr ? 'Bu bilet için ödemeye geçilsin mi?' : 'Continue to payment for this ticket?') + ' ' + intent.price
        : (tr ? 'Bu cihaz bilete bağlansın mı?' : 'Link this device to the ticket?');
    return new Promise(resolve => ask([text, intent.publicationId, site.viewerOrigin].join(' · '),
        tr ? 'Onayla' : 'Confirm', resolve));
}

if (!site || location.origin !== site.portalOrigin || window.top !== window || !window.opener) {
    message.textContent = unavailable;
} else {
    message.textContent = wait;
    const common = { contractId: site.market, viewerOrigin: site.viewerOrigin };
    const client = createViewerClient({ ...common, mpcPublicKey: site.mpcPublicKey, view,
        exchange: googleExchange(credential), confirmPurchase: confirm });
    serveViewer({ ...common, client, confirmDevice: confirm, onReturn: () => {
        message.textContent = tr ? 'YouTick sekmesine dönebilirsin.' : 'You can return to the YouTick tab.';
    } });
}
