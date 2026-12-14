// Public, off-chain copy for one publication generation. Never include ticket or source media fields.
export type ScreeningCopy = { name: string; bio: string; synopsis: string };
export type PublishedScreening = ScreeningCopy & { revision: number; cover: boolean; trailer: string | null };
export const copyLimits = { name: 80, bio: 600, synopsis: 900 };
export const maxCoverBytes = 2 * 1024 ** 2;

export function validCopy(value: unknown): value is ScreeningCopy {
    if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return false;
    return (Object.keys(copyLimits) as (keyof ScreeningCopy)[]).every(key => {
        const text = (value as ScreeningCopy)[key];
        return typeof text === 'string' && text.length <= copyLimits[key] && (key !== 'name' || !!text.trim())
            && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text.replace(/\r?\n/g, ''));
    });
}

export function screeningScope(url: URL) {
    return ['market', 'creator', 'publication', 'generation'].map(key => url.searchParams.get(key));
}

// One fresh OIDC approval covers the exact edit, including the trailer URL, cover and prior revision.
export async function screeningNonce(url: URL, form: FormData) {
    async function digest(bytes: ArrayBuffer) {
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        return btoa(String.fromCharCode(...hash)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    const cover = form.get('cover');
    const message = JSON.stringify(['youtick-screening-v2', url.origin, ...screeningScope(url),
        form.get('revision'), form.get('salt'), form.get('copy'),
        cover instanceof Blob ? await digest(await cover.arrayBuffer()) : cover, form.get('trailer')]);
    return digest(new TextEncoder().encode(message).buffer as ArrayBuffer);
}
