// LOCAL_TEST. Disposable keys, Google-shaped signed tokens and a real NEAR
// VM. Inspect outgoing MPC promises without submitting a transaction.
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { localProver } from '../../workers/relayer/recovery/local.mjs';
import { proofEndpoint } from '../../workers/relayer/recovery/container.mjs';
import { pinnedLab } from '../../apps/web/scripts/viewer-recovery/lab.mjs';

const gate = 'yt-viewer-v3.testnet';
const clientId = '123456789012-example.apps.googleusercontent.com';
const lab = pinnedLab(process.argv[2]);
const load = file => createRequire(import.meta.url)(join(lab, file));
const { worker } = load('src/lab.mjs');
const { client, G1, G2, encode1, encode2, randomScalar, pathFor } = load('src/ckd.mjs');
const { build } = createRequire(new URL('../../workers/relayer/package.json', import.meta.url))('esbuild');
const bundle = await build({ bundle: true, write: false, format: 'esm', platform: 'node',
    stdin: { resolveDir: fileURLToPath(new URL('../../workers/relayer/src/recovery/', import.meta.url)),
        contents: "export * from './jwks';export * from './google';export * from './packet';" } });
const { observe, quorum, voterPins, fingerprint, rotatingLogin, parseSnapshot, recoveryPacket } =
    await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const hex = value => Buffer.from(value).toString('hex');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const need = ok => { if (!ok) throw new Error('invalid_viewer_rehearsal'); };
const master = randomScalar();
const root = encode2(G2.BASE.multiply(master));
await build({ bundle:true, platform:'node', format:'cjs', outfile:'out/viewer.cjs',
    stdin: { resolveDir: fileURLToPath(new URL('../../apps/web/lib/', import.meta.url)),
        contents: "export * from './v2/viewer-client';export * from './v2/device-key';export * from './ticket-keys/ckd';" } });
const web = createRequire(import.meta.url)(join(process.cwd(),'out/viewer.cjs'));
const contractId = 'market.testnet', viewerOrigin = 'https://viewer.example.test';
const device = () => web.loadDeviceKey({ contractId, origin:viewerOrigin, network:'testnet' },
    { get:async()=>undefined,put:async()=>{} });
let ticket;
const view = async (market,method,args) => {
    need(market === contractId);
    const read = id => id === ticket?.ticket_id ? ticket : null;
    if (method === 'get_tickets') return args.ticket_ids.map(read);
    if (method === 'get_ticket') return read(args.ticket_id);
    if (method === 'get_publication') return { publication_id:'film',availability:'ACTIVE' };
    throw new Error('unexpected_view');
};
const newClient = async enroll => {
    const pending = Promise.withResolvers(), answer = Promise.withResolvers();
    const signal = new AbortController().signal;
    const service = web.createViewerClient({ contractId, viewerOrigin, mpcPublicKey:root, view,
        confirmPurchase:async()=>true, exchange:async request => {
            need(request.action === (enroll ? 'enroll' : 'recover'));
            pending.resolve(request);
            return answer.promise;
        } });
    const fresh = await device();
    const operation = enroll ? service.checkout(signal)({ contractId, publicationId:'film',price:'$5.00',consentVersion:'fixture',
        sessionPublicKey:fresh.sessionPublicKey,certificateSha256:fresh.certificateSha256 }) : service.recover(fresh,signal);
    operation.catch(pending.reject);
    const {pk1,pk2,nonce} = await pending.promise;
    return { keys:{pk1,pk2}, nonce, async complete(p) {
        const y = randomScalar();
        const app = web.hashAppIdWithPk(web.decodeG2(root),web.deriveAppId(gate,pathFor(p)));
        answer.resolve({gate,p,big_y:encode1(G1.BASE.multiply(y)),
            big_c:web.encodeG1(app.multiply(master).add(web.decodeG1(pk1).multiply(y)))});
        const result = await operation;
        if (enroll) {
            const owner = await result.candidate(result.nextIndex);
            const signed = await owner.authorize({ orderId:'1'.repeat(32), ticketId:owner.ticketId,publicationId:'film',
                paymentReferenceHmac:'2'.repeat(64),grossMinor:'500',currency:'USD',status:'created',needsSignature:true });
            need(signed.session_public_key === fresh.sessionPublicKey);
            ticket = {ticket_id:owner.ticketId,ticket_public_key:owner.publicKey,rail:'card',status:'purchased',
                creator_id:'creator.testnet',publication_id:'film',device_epoch:0,gross_usdc_micro:'0',purchased_at_ms:'1',devices:[]};
        } else {
            need(result.length===1 && result[0].ticketId===ticket.ticket_id);
            const link = await result[0].link(async()=>true);
            need(link.ticket_id===ticket.ticket_id && link.session_public_key===fresh.sessionPublicKey);
        }
    } };
};
const authorities = await Promise.all([0, 1, 2].map(() => crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])));
const pins = await Promise.all(authorities.map(async k => hex(await crypto.subtle.exportKey('raw', k.publicKey))));
const issuer = digit => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    return { privateKey: pair.privateKey, jwk: { ...pair.publicKey.export({ format: 'jwk' }),
        use: 'sig', kid: digit.repeat(40), alg: 'RS256' } };
};
const a = issuer('1'), b = issuer('2');
const certs = list => async () => Response.json({ keys: list.map(k => k.jwk) });
const approve = async (list, at) => quorum(pins, await Promise.all(authorities.map((k, i) =>
    i === 1 ? null : observe(k.privateKey, at, certs(list)))), at);
const shape = { googleClient: clientId, fields: ['iss', 'sub', 'aud', 'iat', 'exp', 'sid', 'nonce', 'azp', 'nbf', 'jti']
    .map(name => ({ name, size: ({ sub: 21, iat: 10, exp: 10, sid: 22, nbf: 10, jti: 9 })[name] ?? 0 })) };
const vm = spawn('./out/meter', ['bls'], { stdio: ['pipe', 'pipe', 'ignore'] });
const output = createInterface({ input: vm.stdout })[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await output.next()).value);
async function call(method, input, time, foreign = false) {
    vm.stdin.write(JSON.stringify({ method, input, now: time, foreign }) + '\n');
    return receive();
}
const prover = worker();
let phase = 'setup', queue;
try {
    const metadata = await receive();
    need((await prover.ready).ready && metadata.protocol === 89);
    const { vk, constraints } = await prover.send({ op: 'setup', shape });
    need(vk.length === 4050);
    const config = vk + hex(voterPins(pins));
    queue = await localProver(proofEndpoint(job=>prover.send(job)));
    let now = Math.floor(Date.now() / 1000) - 20;
    if (now % 300 === 0) now--;
    const next = now - now % 300 + 300;
    need(!(await call('init', config, now, true)).valid);
    const init = await call('init', config, now);
    need(init.valid && !(await call('init', config, now)).valid);
    phase = 'quorum';
    const overlap = await approve([a,b], now);
    let active = parseSnapshot(overlap.slice(0,265),now).hashes;
    const duplicate = overlap.slice();
    duplicate.set(duplicate.slice(265,330),330);
    need(!(await call('rotate_verifier', hex(duplicate), now)).valid);
    const tampered = overlap.slice();
    tampered[329] ^= 1;
    need(!(await call('rotate_verifier', hex(tampered), now)).valid);
    const first = await call('rotate_verifier', hex(overlap), now, true);
    need(first.valid && first.storage === 0);
    need(!(await call('rotate_verifier', hex(overlap), now)).valid);
    const salts = [randomBytes(32), randomBytes(32)];
    const costs = [];
    let previous, original;
    for (let i = 0; i < 4; i++) {
        phase = 'request-' + (i + 1);
        const time = i >= 2 ? next : now;
        const user = i === 3 ? 1 : 0;
        const session = i===0 || i===2 ? await newClient(i===0) : null;
        const { keys } = session ?? client(root);
        const nonce = createHash('sha256').update(JSON.stringify(['youtick.auth.v3', 'testnet',
            'isolated-lab', gate, 'ckd-2', 'yt-auth', keys.pk1, keys.pk2])).digest('base64url');
        if (session) need(session.nonce===nonce);
        const { jwk, privateKey } = i < 2 ? a : b;
        const claims = { iss: 'https://accounts.google.com', sub: String(user+1).repeat(21), aud: clientId,
            iat: now, exp: now+3600, sid: 'simulated-oidc-session', nonce, azp: clientId, nbf: now-15, jti: 'synthetic' };
        const text = encode({ alg:'RS256', kid:jwk.kid, typ:'JWT' }) + '.' + encode(claims);
        const token = text + '.' + sign('RSA-SHA256', Buffer.from(text), privateKey).toString('base64url');
        const login = await rotatingLogin({clientId, fields:shape.fields}, token, nonce, active, certs(i < 2 ? [a,b] : [b]));
        const { p, points } = await queue.worker.prove({ op:'prove', ...login, salt:hex(salts[user]) });
        const packet = { p, points, iat: now, exp: claims.exp, ...keys, keyHash: await fingerprint(jwk.kid,jwk.n) };
        const run = (packet, at, foreign) => call('recover', hex(recoveryPacket(packet)), at, foreign);
        if (!i) {
            original = p;
            previous = packet;
            need(!(await run(packet,time,true)).valid);
            need(!(await run({...packet,pk1:client(root).keys.pk1},time)).valid);
            need(!(await run({...packet,p:'0'.repeat(64)},time)).valid);
            need(!(await run({...packet,keyHash:await fingerprint(b.jwk.kid,b.jwk.n)},time)).valid);
            need(!(await run(packet,time+300)).valid);
        }
        need((original === p) === (user === 0));
        if (i === 1) {
            // An unused proof signed by the retired issuer must stop working.
            const fresh = await approve([b],next);
            need(!(await call('rotate_verifier',hex(fresh),now)).valid);
            need((await call('rotate_verifier',hex(fresh),next)).valid);
            active = parseSnapshot(fresh.slice(0,265),next).hashes;
            need(!(await run(packet,next)).valid);
            need(!(await run(previous,next)).valid);
            continue;
        }
        const result = await run(packet,time);
        need(result.valid && !result.aborted && result.storage === 0 && isDeepStrictEqual(result.call, { request: {
            domain_id: 2, derivation_path: pathFor(p), app_public_key: { AppPublicKeyPV: keys },
        } }));
        need(!(await run(packet,time)).valid);
        if (session) await session.complete(p);
        costs.push(result.burnt);
    }
    console.log(JSON.stringify({ scope:'LOCAL_TEST', accounts:2, accepted:costs.length, retiredDenied:1,
        constraints, rotations:2, recoveredAfterRotation:true, wasmBytes:metadata.wasmBytes, initialStorage:init.storage,
        initGas:init.burnt, rotationGas:first.burnt, maxRecoveryGas:Math.max(...costs) }));
} catch {
    console.error('Viewer gate rehearsal failed during ' + phase);
    process.exitCode = 1;
} finally {
    await queue?.close();
    vm.kill();
    prover.close();
}
