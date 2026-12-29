import { createServer } from 'node:http';

// Private Container port for the pinned lab prover's one-line protocol.
// A proof is untrusted until independently verified by the recovery client.
export function proofEndpoint(send) {
    let busy = false;
    return async request => {
        const path = new URL(request.url).pathname;
        if (path === '/ready' && request.method === 'GET') return new Response(null, { status: busy ? 503 : 204 });
        if (path !== '/prove' || request.method !== 'POST') return new Response(null, { status: 404 });
        if (busy) return new Response(null, { status: 409 });
        busy = true;
        try {
            if (request.headers.get('Content-Type') !== 'application/json') throw new Error();
            const decoder = new TextDecoder('utf-8', { fatal: true });
            let text = '', size = 0;
            for await (const part of request.body) {
                size += part.byteLength;
                if (size > 4096) throw new Error();
                text += decoder.decode(part, { stream: true });
            }
            const job = JSON.parse(text + decoder.decode());
            const fields = Object.keys(job).sort().join();
            if (job.op !== 'prove' || (fields !== 'hidden,nonce,op,salt,signature'
                && fields !== 'hidden,kid,modulus,nonce,op,salt,signature')) throw new Error();
            const { p, points } = await send(job);
            return Response.json({ p, points }, { headers: { 'Cache-Control': 'no-store' } });
        } catch {
            return new Response(null, { status: 422 });
        } finally {
            busy = false;
        }
    };
}

export function proofServer(handle) {
    return createServer(async (req, res) => {
        try {
            const request = new Request('http://container' + req.url, {
                method: req.method, headers: req.headers,
                ...(req.method === 'POST' ? { body: req, duplex: 'half' } : {}),
            });
            const result = await handle(request);
            res.writeHead(result.status, Object.fromEntries(result.headers));
            res.end(Buffer.from(await result.arrayBuffer()));
        } catch {
            res.writeHead(400).end();
        }
    });
}
