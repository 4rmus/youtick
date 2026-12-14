// Store a shareable URL. Build iframe sources only from validated provider IDs.
export type Trailer = { provider: 'YouTube' | 'Vimeo' | 'MP4'; url: string; src: string };

export function parseTrailer(value: unknown): Trailer | null {
    if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\//i.test(value) || /[\s\\\p{Cc}]/u.test(value)) return null;
    let url: URL;
    try { url = new URL(value); } catch { return null; }
    if (url.username || url.password || url.port || url.href.length > 2048) return null;
    const { hostname: host, pathname: path, searchParams: params } = url;

    if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtube-nocookie.com'].includes(host)) {
        const id = host === 'youtu.be' ? path.match(/^\/([^/]+)\/?$/)?.[1]
            : path === '/watch' ? params.get('v') : path.match(/^\/(?:embed|shorts|live)\/([^/]+)\/?$/)?.[1];
        if (!id || !/^[\w-]{11}$/.test(id)) return null;
        return { provider: 'YouTube', url: `https://www.youtube.com/watch?v=${id}`,
            src: `https://www.youtube-nocookie.com/embed/${id}?playsinline=1` };
    }
    if (['vimeo.com', 'www.vimeo.com', 'player.vimeo.com'].includes(host)) {
        const match = host === 'player.vimeo.com' ? path.match(/^\/video\/([1-9]\d{0,14})\/?$/)
            : path.match(/^\/([1-9]\d{0,14})(?:\/([a-zA-Z0-9]{10}))?\/?$/);
        if (!match) return null;
        const hash = match[2] ?? params.get('h');
        if (hash !== null && !/^[a-zA-Z0-9]{10}$/.test(hash)) return null;
        return { provider: 'Vimeo', url: `https://vimeo.com/${match[1]}${hash ? '/' + hash : ''}`,
            src: `https://player.vimeo.com/video/${match[1]}?${hash ? 'h=' + hash + '&' : ''}dnt=1` };
    }

    // Direct files play in the browser only. Do not publish credentials or temporary playback links.
    if (!/\/[^/]+\.mp4$/i.test(path) || !host.includes('.') || host.endsWith('.') || /(?:^|\.)(?:localhost|local|internal|\d+)$/.test(host)
        || [...params].some(([key, part]) => !/^(v|version|dl|download|raw)$/i.test(key) || !/^[\w.-]{1,40}$/.test(part))) return null;
    url.hash = '';
    return { provider: 'MP4', url: url.href, src: url.href };
}
