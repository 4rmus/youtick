import { observe } from './jwks';

// Deploy independently per operator. Only the public, signed observation
// is returned; the signer is never shared with the relay or other voters.
interface Env { OBSERVER_PKCS8?: string }
export default {
    async fetch(request: Request, env: Env) {
        if (request.method !== 'GET' || new URL(request.url).pathname !== '/v1/google-keyset'
            || !env.OBSERVER_PKCS8) return new Response(null, { status: 404 });
        try {
            const secret = Uint8Array.from(atob(env.OBSERVER_PKCS8), c => c.charCodeAt(0));
            const key = await crypto.subtle.importKey('pkcs8', secret, 'Ed25519', false, ['sign']);
            secret.fill(0);
            return Response.json(await observe(key, Math.floor(Date.now() / 1000)), { headers: { 'Cache-Control': 'no-store' } });
        } catch {
            return new Response(null, { status: 503 });
        }
    },
};
