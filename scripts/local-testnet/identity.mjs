// Two disposable personas. Only issue a fixture for a nonce from this local relayer.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

export const client = '123-local.apps.googleusercontent.com';
export const hash = value => createHash('sha256').update(value).digest('hex');
export const secret = () => randomBytes(32);
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const issuer = 'https://accounts.google.com';

export function localIssuer() {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'local', use: 'sig', alg: 'RS256' };
    const pending = new Map();
    return {
        publicKeys(request) {
            if (request.method !== 'GET' || request.url !== 'https://www.googleapis.com/oauth2/v3/certs') {
                return new Response(null, { status: 403 });
            }
            return Response.json({ keys: [jwk] });
        },
        remember(challenge) {
            const now = Date.now();
            for (const [id, expires] of pending) if (expires <= now) pending.delete(id);
            if (pending.size < 256 && typeof challenge === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(challenge)) {
                pending.set(challenge, now + 150_000);
            }
        },
        issue({ nonce, actor }) {
            const expires = pending.get(nonce);
            if (!expires || expires <= Date.now() || !['artist', 'viewer'].includes(actor)) return null;
            pending.delete(nonce);
            const iat = Math.floor(Date.now() / 1000);
            const data = encode({ alg: 'RS256', kid: 'local' }) + '.' + encode({
                iss: issuer, aud: client, sub: 'local-' + actor, nonce, iat, exp: iat + 120,
            });
            return data + '.' + sign('RSA-SHA256', Buffer.from(data), pair.privateKey).toString('base64url');
        },
    };
}

export const googleJs = `(() => {
    let options;
    window.google = { accounts: { id: {
        initialize(next) { options = next; },
        renderButton(node) {
            const {nonce, client_id, callback} = options;
            if (location.origin !== 'http://localhost:3000' || client_id !== '${client}') return;
            const group = document.createElement('div');
            group.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;width:100%;';
            for (const [actor, label] of [['artist','Sanatçı'],['viewer','İzleyici']]) {
                const button = document.createElement('button');
                button.type = 'button';
                button.dataset.localActor = actor;
                button.textContent = label + ' · Test';
                button.style.cssText = 'cursor:pointer;min-height:44px;flex:auto;border-radius:24px;padding:9px 12px;color:#12121a;background:#f5f6fc;font-size:14px;font-weight:600';
                button.onclick = async () => {
                    for (const item of group.children) item.disabled = true;
                    try {
                        const response = await fetch('/__local/identity', { method:'POST', cache:'no-store', credentials:'omit',
                            headers:{'Content-Type':'application/json'}, body:JSON.stringify({nonce,actor}) });
                        if (!response.ok) throw Error();
                        callback(await response.json());
                    } catch { button.textContent = 'Süre doldu · Sayfayı yenile'; }
                };
                group.append(button);
            }
            node.replaceChildren(group);
        }
    }}};
})();`;
