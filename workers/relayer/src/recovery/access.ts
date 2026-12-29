// Deploy only on the independent viewer origin. No ambient app cookies,
// caller-provided issuer URLs or raw signing API cross the boundary.
import { checkRecipient } from './recipient';
import { reviewedTestnetProfile, VIEWER_GATE } from './profile';
import type ViewerSaltService from './salt';
import { hex, utf8 } from './salt-store';

interface Env {
    ACCESS_MODE?: string;
    INTENT_SIGNER_PKCS8?: string;
    SALT: Pick<ViewerSaltService, 'prove'>;
}

export default {
    async fetch(req: Request, env: Env) {
        const profile = reviewedTestnetProfile();
        const url = new URL(req.url);
        const refuse = () => new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
        if (!profile || env.ACCESS_MODE !== 'TESTNET' || !env.INTENT_SIGNER_PKCS8
            || url.origin !== profile.portalOrigin || url.protocol !== 'https:' || url.pathname !== '/v1/viewer/exchange'
            || url.search || req.method !== 'POST' || req.headers.get('Origin') !== url.origin
            || req.headers.get('Content-Type') !== 'application/json'
            || !/^[1-9][0-9]{0,3}$/.test(req.headers.get('Content-Length') ?? '')) return refuse();
        try {
            const input = await req.json<{action:'enroll'|'recover'; pk1:string; pk2:string; token:string}>();
            const { action, pk1, pk2, token } = input;
            if (Object.keys(input).sort().join() !== 'action,pk1,pk2,token' || !['enroll','recover'].includes(action)
                || typeof token !== 'string' || token.length > 7168 || typeof pk1 !== 'string'
                || typeof pk2 !== 'string' || pk1.length > 81 || pk2.length > 146) return refuse();
            checkRecipient(pk1,pk2);
            const secret = Uint8Array.from(atob(env.INTENT_SIGNER_PKCS8), c => c.charCodeAt(0));
            const key = await crypto.subtle.importKey('pkcs8', secret, 'Ed25519', false, ['sign']);
            secret.fill(0);
            const intent = ['youtick.viewer-salt.intent.v1', 'testnet', VIEWER_GATE, action, pk1, pk2, token];
            const approval = hex(new Uint8Array(await crypto.subtle.sign('Ed25519', key, utf8(JSON.stringify(intent)))));
            const result = await env.SALT.prove({ action, pk1, pk2, token, approval });
            if (!result || !('gate' in result) || result.gate !== VIEWER_GATE) return refuse();
            return Response.json({ gate: VIEWER_GATE, p: result.p, big_y: result.big_y, big_c: result.big_c },
                { headers: { 'Cache-Control': 'no-store' } });
        } catch { return refuse(); }
    },
};
