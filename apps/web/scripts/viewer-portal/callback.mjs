// Run on the independent origin before any other script. Never relay a
// fragment to the opener or follow a redirect supplied in a response.
const values = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, '', '/google/callback');
const state = values.get('state');
if (window.top === window && values.getAll('state').length === 1 && /^[A-Za-z0-9_-]{43}$/.test(state ?? '')) {
    const channel = new BroadcastChannel('yt-viewer-' + state);
    const token = !values.has('error') && values.getAll('id_token').length === 1 ? values.get('id_token') : null;
    channel.postMessage({ state, token });
    channel.close();
}
window.close();
