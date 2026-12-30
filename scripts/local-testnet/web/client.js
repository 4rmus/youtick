// Installed before hydration in the disposable app only. CSP also covers subresources,
// redirects, WebSockets, workers, and requests outside fetch/XMLHttpRequest.
(() => {
    if (!['localhost', '127.0.0.1'].includes(location.hostname)) throw new Error('Local testnet only');
    const services = new Map(['relay', 'pay', 'bridge', 'catalog'].map(name => ['https://' + name + '.invalid', name]));
    services.set('https://upload.cloudflarestream.com', 'stream-upload');

    function localUrl(input) {
        const url = new URL(input, location.href);
        if (url.origin === location.origin && !url.username && !url.password) return url.href;
        const service = /^https:\/\/customer-[a-z0-9]{8,64}\.cloudflarestream\.com$/.test(url.origin)
            ? 'stream-delivery' : services.get(url.origin);
        if (!service || url.protocol !== 'https:' || url.username || url.password) throw new TypeError('External requests disabled');
        return location.origin + '/__local/' + service + url.pathname + url.search;
    }

    const send = window.fetch.bind(window);
    window.fetch = async (input, init) => {
        if (!(input instanceof Request)) return send(localUrl(input), init);
        const target = localUrl(input.url);
        return send(input.url === target ? input : new Request(target, input), init);
    };

    const open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...args) {
        const target = localUrl(url);
        // hls.js resolves subsequent relative playlists against the original customer URL
        // before applying its Stream host and path allowlist.
        if (target.startsWith(location.origin + '/__local/stream-delivery/')) {
            Object.defineProperty(this, 'responseURL', { configurable: true, value: String(url) });
        }
        return open.call(this, method, target, ...args);
    };

    // CSP's form-action does not apply to ordinary anchor navigations.
    for (const event of ['click', 'auxclick']) document.addEventListener(event, e => {
        const link = e.target.closest?.('a[href]');
        if (link && link.origin !== location.origin) e.preventDefault();
    }, true);
})();
