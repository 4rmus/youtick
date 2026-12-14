import { v2Config } from '@/lib/v2/config';
import { screeningEndpoint } from '@/lib/v2/public-screening';
import { fetchPublicDetails, readPublicScreening } from '@/lib/v2/screening-card';

const missing = () => new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: Request) {
    const config = v2Config();
    const params = new URL(request.url).searchParams;
    const revision = params.get('revision');
    if (!config || !revision || !/^[1-9]\d{0,15}$/.test(revision)) return missing();
    const work = await readPublicScreening(config, params.get('publication'), request.headers);
    if (!work || String(work.generation) !== params.get('generation')) return missing();
    const endpoint = screeningEndpoint(config, work);
    if (!endpoint) return missing();
    try {
        const image = await fetchPublicDetails(`${endpoint}&asset=cover&revision=${revision}`);
        if (!image.ok || image.headers.get('content-type') !== 'image/jpeg') return missing();
        return new Response(image.body, { headers: {
            'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
        } });
    } catch {
        return missing();
    }
}
