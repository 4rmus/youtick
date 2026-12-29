// LOCAL_TEST. Use a dedicated Node fork so the lab can resolve its local binaries.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { deviceCertificate } from '../../../apps/web/lib/v2/device-key';
import { prepareViewerRecovery } from '../../../apps/web/lib/v2/viewer-recovery';
import { proofPool } from '../../../apps/web/scripts/viewer-recovery/proof-pool.mjs';
import { pinnedLab } from '../../../apps/web/scripts/viewer-recovery/lab.mjs';
import { checkDeviceArgs, parseDeviceArgs } from '../../relayer/src/market';
import { CONTRACT_ID, ORIGIN } from '../src/stream-test-harness';
import { publication } from './orders.mjs';

const scope = { network: 'testnet', contractId: CONTRACT_ID, origin: ORIGIN };
const origin = 'https://recover.example.test';
const clientId = '123456789012-example.apps.googleusercontent.com';
const now = () => Math.floor(Date.now() / 1000);

export async function recoveryFixture(directory, shared) {
    const lab = pinnedLab(directory);
    const require = createRequire(import.meta.url);
    const load = file => require(join(lab, file));
    const { mock } = load('tests/mock.mjs');
    const { trustedLogin } = load('src/identity.mjs');
    const { independentRecovery } = load('src/independent.mjs');
    const { deviceConsent, ticketReceipt } = load('src/consent.mjs');
    const { challenge, client, gate, pathFor } = load('src/ckd.mjs');
    const issuer = mock();
    const authenticate = (token, nonce) => trustedLogin(token, nonce, now(), issuer.roots, clientId);
    const login = (nonce, sub) => issuer.token(nonce, now(), {
        iss: 'https://accounts.google.com', aud: clientId, azp: clientId, sub, nbf: now() - 15, jti: 'synthetic',
    });
    const nonce = randomBytes(32).toString('base64url');
    const sample = authenticate(login(nonce, '100000000000000000000'), nonce);
    const openQueue = shared ? (await import('../../relayer/recovery/local-pool.mjs')).openLocalQueue : undefined;
    process.chdir(lab);
    const pool = await proofPool(load, sample, 2, openQueue);

    async function purchase(sub) {
        if (!shared) return pool.purchasedFixture(sub);
        const recipient = client(pool.root);
        const nonce = challenge(recipient.keys);
        const token = login(nonce, sub);
        const reply = await pool.issue(0, authenticate(token, nonce), recipient.keys, false, token);
        const owner = recipient.open(reply.p, { gate, path: pathFor(reply.p), ...reply })(3);
        return { ticket_id: owner.id, ticket_public_key: 'ed25519:' + owner.publicKey };
    }

    async function link(slot, sub, viewer, ticket) {
        const sessionPublicKey = viewer.session;
        const certificate = deviceCertificate({ ...scope, sessionPublicKey });
        const certificateSha256 = createHash('sha256').update(certificate).digest('hex');
        const sign = bytes => Buffer.from(viewer.device.sign(bytes).signature);
        const view = async (market, method, args) => {
            assert.ok(market === CONTRACT_ID);
            if (method === 'get_ticket' && args.ticket_id === ticket.ticket_id) return ticket;
            if (method === 'get_publication' && args.publication_id === publication.publication_id) return publication;
            if (method === 'get_storage_reserve_status') return { reserve_runway_bytes: '1000000' };
            throw new Error('unexpected_view');
        };
        const link = await prepareViewerRecovery({
            ...scope, index: 3, ticketId: viewer.ticketId, publicationId: publication.publication_id,
            device: { sessionPublicKey, certificate, certificateSha256, sign: async bytes => sign(bytes).toString('base64') },
            signal: new AbortController().signal, view, confirm: async intent => intent.sessionPublicKey === sessionPublicKey,
            openTicket: async (intent, expected) => {
                const recipient = client(pool.root);
                const nonce = challenge(recipient.keys);
                let token;
                const service = independentRecovery({
                    origin, authenticate, prove: async (identity, keys) => {
                        assert.ok(identity.hidden.sub === sub);
                        return { reply: await pool.issue(slot, identity, keys, true, token), owner: expected.slice(8) };
                    },
                });
                const device = sessionPublicKey.slice(8);
                const { id } = await service('/begin', { device, ...recipient.keys });
                const consent = deviceConsent(origin, id, device, nonce);
                token = login(nonce, sub);
                const { reply } = await service('/login', { id, token,
                    deviceSig: sign(Buffer.from(consent)).toString('base64url') });
                const recovered = recipient.open(reply.p, { gate, path: pathFor(reply.p), ...reply })(3);
                const owner = recovered.publicKey;
                assert.ok('ed25519:' + owner === expected && recovered.id === intent.ticketId);
                const ticketSig = recovered.sign(ticketReceipt(consent, owner, reply));
                assert.ok((await service('/finish', { id, owner, ticketSig })).verified);
                return recovered;
            },
        });
        const result = await checkDeviceArgs({ view }, {
            marketContractId: CONTRACT_ID, args: parseDeviceArgs(link, false), nowMs: Date.now(),
        });
        assert.ok(!result.listed && !result.renewal && !result.evicts);
        assert.ok(link.session_public_key === sessionPublicKey && link.certificate_sha256 === certificateSha256);
        // Simulated Market write, only after the actual client and Relayer checks.
        const time = Date.now();
        ticket.devices.push({ session_public_key: sessionPublicKey, certificate_sha256: certificateSha256,
            authorized_at_ms: String(time), expires_at_ms: String(time + 86_400_000) });
    }

    return { pool, purchase, link };
}
