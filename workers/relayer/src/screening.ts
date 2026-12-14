import { mediaLimits, screeningNonce, screeningScope, validCopy, type PublishedScreening } from '../../../protocol/youtick-market-v2/screening';
import type { Env, RelayerConfig } from './env';
import type { VerifiedIdentity } from './jwt';
import { fastAuthAccount, type NearClient } from './near';

const failure = (status: number) => Response.json({ error: 'screening_unavailable' }, { status });
const CHUNK = 1024 * 1024;
const assets = ['cover', 'trailer'] as const;

async function validMedia(key: typeof assets[number], file: File | string | null) {
    if (file === 'keep' || file === 'remove') return true;
    if (!(file instanceof Blob) || file.size > mediaLimits[key]) return false;
    const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    if (key === 'cover') return file.type === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    return file.type === 'video/mp4' && bytes.length === 12 && String.fromCharCode(...bytes.slice(4, 8)) === 'ftyp';
}

export async function handleScreening(request: Request, env: Env, config: RelayerConfig, near: NearClient,
    verify: (token: unknown) => Promise<VerifiedIdentity>) {
    if (!env.SCREENINGS) return failure(503);
    const url = new URL(request.url);
    const scope = screeningScope(url);
    const [market, creator, publication, generation] = scope;
    if (market !== config.marketContractId || !creator || !/^[0-9a-f]{64}$/.test(creator)
        || !publication || !/^[A-Za-z0-9._:-]{1,128}$/.test(publication) || !generation || !/^[1-9]\d{0,9}$/.test(generation)) return failure(400);
    const store = env.SCREENINGS.get(env.SCREENINGS.idFromName(JSON.stringify(scope)));
    const read = request.method === 'GET';
    let form: FormData | undefined;
    if (!read) {
        if (request.method !== 'POST') return failure(405);
        if (!config.mutationsEnabled) return failure(503);
        const size = Number(request.headers.get('content-length'));
        if (!Number.isSafeInteger(size) || size < 1 || size > mediaLimits.cover + mediaLimits.trailer + 32768) return failure(413);
        try {
            form = await request.formData();
            const copy = form.get('copy');
            if (typeof copy !== 'string' || !validCopy(JSON.parse(copy)) || !/^\d{1,10}$/.test(String(form.get('revision')))
                || !/^[0-9a-f]{32}$/.test(String(form.get('salt'))) || !await validMedia('cover', form.get('cover'))
                || !await validMedia('trailer', form.get('trailer'))) return failure(400);
        } catch {
            return failure(400);
        }
        const identity = await verify(form.get('id_token'));
        if (identity.nonce !== await screeningNonce(url, form)) return failure(401);
        if (await fastAuthAccount(near, config.provider, identity.sub) !== creator) return failure(403);
        const clean = new FormData();
        clean.set('copy', String(form.get('copy')));
        clean.set('revision', String(form.get('revision')));
        for (const key of assets) {
            const file = form.get(key)!;
            if (typeof file === 'string') clean.set(key, file);
            else clean.set(key, file, key);
        }
        form = clean;
    }
    const asset = url.searchParams.get('asset');
    if (asset !== null && (!read || (asset !== 'cover' && asset !== 'trailer'))) return failure(400);
    const meta = read && !asset ? await store.fetch(new Request('https://screening/')) : null;
    // Empty entries never require another Market read on Discover.
    if (meta?.status === 204) return Response.json(null);
    const item = await near.view<{ publication_id: string; creator_id: string; generation: number; availability: string } | null>(
        market, 'get_publication', { publication_id: publication });
    if (!item || item.publication_id !== publication || item.creator_id !== creator || item.generation !== Number(generation)
        || !['ACTIVE', 'SALES_SUSPENDED'].includes(item.availability)) return failure(404);
    if (meta) return meta;
    return store.fetch(new Request(url, { method: request.method, body: form,
        headers: request.headers.has('range') ? { Range: request.headers.get('range')! } : {} }));
}

// Separate from RelayerControl. One object per work and generation, with a single atomic revision.
export class ScreeningDetails {
    constructor(private readonly state: DurableObjectState) {}

    async fetch(request: Request) {
        const url = new URL(request.url);
        const form = request.method === 'POST' ? await request.formData() : null;
        const files = new Map<string, ArrayBuffer>();
        for (const key of assets) {
            const file = form?.get(key);
            if (file instanceof Blob) files.set(key, await file.arrayBuffer());
        }
        return this.state.storage.transaction(async tx => {
            const current = await tx.get<PublishedScreening>('details');
            if (!form) {
                if (!current) return new Response(null, { status: 204 });
                const asset = url.searchParams.get('asset');
                if (!asset) return Response.json(current);
                if ((asset !== 'cover' && asset !== 'trailer') || !current[asset]
                    || String(current.revision) !== url.searchParams.get('revision')) return failure(404);
                const size = (await tx.get<number>(asset))!;
                const range = request.headers.get('range')?.match(/^bytes=(\d+)-(\d*)$/);
                const start = range ? Number(range[1]) : 0;
                const end = range?.[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
                if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
                const chunks = [];
                for (let i = Math.floor(start / CHUNK); i <= Math.floor(end / CHUNK); i++) {
                    chunks.push((await tx.get<ArrayBuffer>(`${asset}:${i}`))!);
                }
                const body = new Blob(chunks).slice(start % CHUNK, start % CHUNK + end - start + 1);
                return new Response(body, { status: range ? 206 : 200, headers: {
                    'Content-Type': asset === 'cover' ? 'image/jpeg' : 'video/mp4',
                    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
                    'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
                } });
            }
            const revision = current?.revision ?? 0;
            if (String(revision) !== form.get('revision')) return failure(409);
            const next: PublishedScreening = { ...JSON.parse(String(form.get('copy'))), revision: revision + 1,
                cover: current?.cover ?? false, trailer: current?.trailer ?? false };
            for (const key of assets) {
                if (form.get(key) === 'keep') continue;
                const previous = await tx.get<number>(key) ?? 0;
                const bytes = files.get(key);
                const size = bytes?.byteLength ?? 0;
                for (let i = 0; i * CHUNK < Math.max(size, previous); i++) {
                    if (bytes && i * CHUNK < size) await tx.put(`${key}:${i}`, bytes.slice(i * CHUNK, (i + 1) * CHUNK));
                    else await tx.delete(`${key}:${i}`);
                }
                await tx.put(key, size);
                next[key] = size > 0;
            }
            await tx.put('details', next);
            return Response.json(next);
        });
    }
}
