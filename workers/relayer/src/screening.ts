import { baseDecode, baseEncode } from 'near-api-js';
import { studioMessage, studioProof } from '../../../protocol/youtick-market-v2/direct-studio';
import { parseTrailer } from '../../../protocol/youtick-market-v2/trailer';
import { maxCoverBytes, screeningNonce, screeningScope, validCopy, type PublishedScreening } from '../../../protocol/youtick-market-v2/screening';
import type { Env, RelayerConfig } from './env';
import type { VerifiedIdentity } from './jwt';
import { fastAuthAccount, type NearClient } from './near';

const failure = (status: number) => Response.json({ error: 'screening_unavailable' }, { status });
const CHUNK = 1024 * 1024;

async function validCover(file: File | string | null) {
    if (file === 'keep' || file === 'remove') return true;
    if (!(file instanceof Blob) || file.type !== 'image/jpeg' || file.size > maxCoverBytes) return false;
    const bytes = new Uint8Array(await file.slice(0, 3).arrayBuffer());
    return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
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
    let studioKey: string | undefined;
    if (!read) {
        if (request.method !== 'POST') return failure(405);
        if (!config.mutationsEnabled) return failure(503);
        const size = Number(request.headers.get('content-length'));
        if (!Number.isSafeInteger(size) || size < 1 || size > maxCoverBytes + 32768) return failure(413);
        let trailer: string | null;
        try {
            form = await request.formData();
            const link = form.get('trailer');
            trailer = parseTrailer(link)?.url ?? null;
            if (form.getAll('trailer').length !== 1 || (link !== '' && !trailer)) return failure(400);
            const copy = form.get('copy');
            if (typeof copy !== 'string' || !validCopy(JSON.parse(copy)) || !/^\d{1,10}$/.test(String(form.get('revision')))
                || !/^[0-9a-f]{32}$/.test(String(form.get('salt'))) || !await validCover(form.get('cover'))) return failure(400);
        } catch {
            return failure(400);
        }
        const nonce = await screeningNonce(url, form);
        if (!config.provider) {
            const message = studioMessage(config.network, market, 'screening', creator, nonce);
            const key = form.get('creator_public_key');
            if (typeof key !== 'string' || form.has('id_token') || !await studioProof({ publicKey: key,
                signature: form.get('signature'), creator, message, encode: baseEncode, decode: baseDecode,
                resolve: publicKey => near.view<string | null>(market, 'resolve_studio_creator', { creator_public_key: publicKey }),
            })) return failure(401);
            studioKey = key;
        } else {
            const identity = await verify(form.get('id_token'));
            if (identity.nonce !== nonce) return failure(401);
            if (await fastAuthAccount(near, config.provider, identity.sub) !== creator) return failure(403);
        }
        const clean = new FormData();
        clean.set('copy', String(form.get('copy')));
        clean.set('revision', String(form.get('revision')));
        clean.set('trailer', trailer ?? '');
        const cover = form.get('cover')!;
        if (typeof cover === 'string') clean.set('cover', cover);
        else clean.set('cover', cover, 'cover');
        form = clean;
    }
    const asset = url.searchParams.get('asset');
    if (asset !== null && (!read || asset !== 'cover')) return failure(400);
    const meta = read && !asset ? await store.fetch(new Request('https://screening/')) : null;
    // Empty entries never require another Market read on Discover.
    if (meta?.status === 204) return Response.json(null);
    const item = await near.view<{ publication_id: string; creator_id: string; generation: number; availability: string } | null>(
        market, 'get_publication', { publication_id: publication });
    if (!item || item.publication_id !== publication || item.creator_id !== creator || item.generation !== Number(generation)
        || !['ACTIVE', 'SALES_SUSPENDED'].includes(item.availability)) return failure(404);
    if (meta) return meta;
    // The artist can move Studio during the publication read.
    if (studioKey && await near.view(market, 'resolve_studio_creator', { creator_public_key: studioKey }) !== creator) {
        return failure(401);
    }
    return store.fetch(new Request(url, { method: request.method, body: form }));
}

// Separate from RelayerControl. One object per work and generation, with a single atomic revision.
export class ScreeningDetails {
    constructor(private readonly state: DurableObjectState) {}

    async fetch(request: Request) {
        const url = new URL(request.url);
        const form = request.method === 'POST' ? await request.formData() : null;
        const cover = form?.get('cover');
        const bytes = cover instanceof Blob ? await cover.arrayBuffer() : null;
        return this.state.storage.transaction(async tx => {
            const current = await tx.get<PublishedScreening>('details');
            if (!form) {
                if (!current) return new Response(null, { status: 204 });
                const asset = url.searchParams.get('asset');
                if (!asset) return Response.json(current);
                if (asset !== 'cover' || !current.cover || String(current.revision) !== url.searchParams.get('revision')) return failure(404);
                const size = (await tx.get<number>('cover'))!;
                const chunks = [];
                for (let i = 0; i * CHUNK < size; i++) chunks.push((await tx.get<ArrayBuffer>(`cover:${i}`))!);
                return new Response(new Blob(chunks), { headers: {
                    'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
                } });
            }
            const revision = current?.revision ?? 0;
            if (String(revision) !== form.get('revision')) return failure(409);
            const next: PublishedScreening = { ...JSON.parse(String(form.get('copy'))), revision: revision + 1,
                cover: current?.cover ?? false, trailer: form.get('trailer') || null };
            if (cover !== 'keep') {
                const previous = await tx.get<number>('cover') ?? 0;
                const size = bytes?.byteLength ?? 0;
                for (let i = 0; i * CHUNK < Math.max(size, previous); i++) {
                    if (bytes && i * CHUNK < size) await tx.put(`cover:${i}`, bytes.slice(i * CHUNK, (i + 1) * CHUNK));
                    else await tx.delete(`cover:${i}`);
                }
                await tx.put('cover', size);
                next.cover = size > 0;
            }
            await tx.put('details', next);
            return Response.json(next);
        });
    }
}
